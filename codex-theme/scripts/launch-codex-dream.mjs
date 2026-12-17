#!/usr/bin/env node
/**
 * Codex Dream Studio — Single-Process Launcher & CDP Theme Injector
 *
 * Launches Microsoft Store Codex Desktop (via MSIX App Execution Alias) with an
 * isolated Chromium profile + loopback CDP port while sharing ~/.codex untouched,
 * injects Dream Studio CSS + Shadow-DOM console over native CDP Runtime.addBinding
 * (zero CSP weakening, zero HTTP port exposed), and exits cleanly the instant
 * Codex terminates (zero daemon, zero tray icon, zero scheduled task).
 */

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const THEME_ROOT = process.env.CODEX_DREAM_THEME_ROOT
  ? path.resolve(process.env.CODEX_DREAM_THEME_ROOT)
  : path.resolve(__dirname, '..');

const { safeJsonRead, writeJsonAtomic } = require('../engine/palette');
const { createCdpController, httpGetJson, ENGINE_VERSION } = require('../engine/cdp-controller');
const { DEFAULT_CONFIG } = require('../engine/presets');

export function parseArgs(argv) {
  const opts = {
    port: null,
    strictPort: false,
    profile: path.join(THEME_ROOT, 'profile'),
    hasExplicitProfile: false,
    codexExe: null,
    codexHome: null,
    attachOnly: false,
    activateExisting: false,
    replaceOfficial: false,
    relaunchGraceMs: null,
    noSingletonBridge: false,
    singletonBridgeDir: null,
    stop: false,
    check: false,
    allowTestUrls: false,
    quiet: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--port' && argv[i + 1]) {
      opts.port = Number(argv[++i]);
    } else if (a === '--strict-port') {
      opts.strictPort = true;
    } else if (a === '--profile' && argv[i + 1]) {
      opts.profile = path.resolve(argv[++i]);
      opts.hasExplicitProfile = true;
    } else if (a === '--codex-exe' && argv[i + 1]) {
      opts.codexExe = path.resolve(argv[++i]);
    } else if (a === '--codex-home' && argv[i + 1]) {
      opts.codexHome = path.resolve(argv[++i]);
    } else if (a === '--attach-only') {
      opts.attachOnly = true;
    } else if (a === '--activate-existing') {
      opts.activateExisting = true;
    } else if (a === '--replace-official') {
      opts.replaceOfficial = true;
    } else if (a === '--relaunch-grace-ms' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n >= 0 && n <= 60000) {
        opts.relaunchGraceMs = Math.round(n);
      }
    } else if (a === '--no-singleton-bridge') {
      opts.noSingletonBridge = true;
    } else if (a === '--singleton-bridge-dir' && argv[i + 1]) {
      opts.singletonBridgeDir = path.resolve(argv[++i]);
    } else if (a === '--stop') {
      opts.stop = true;
    } else if (a === '--check') {
      opts.check = true;
    } else if (a === '--allow-test-urls') {
      opts.allowTestUrls = true;
    } else if (a === '--quiet') {
      opts.quiet = true;
    }
  }
  return opts;
}

export function resolveDefaultCodexUserDataDir(explicitDir = null) {
  if (explicitDir) return path.resolve(explicitDir);
  const appData = process.env.APPDATA || '';
  if (!appData) return null;
  return path.join(appData, 'Codex', 'web', 'Codex');
}

function resolveDefaultCodexUserDataDirAsync(explicitDir = null) {
  if (explicitDir) return Promise.resolve(path.resolve(explicitDir));
  const appData = process.env.APPDATA || '';
  if (!appData) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        "$p = Get-AppxPackage -Name '*Codex*' -ErrorAction SilentlyContinue | Select-Object -First 1; if ($p) { $ini = Join-Path $p.InstallLocation 'app\\resources\\owl-app.ini'; if (Test-Path $ini) { Get-Content $ini -Raw } }",
      ],
      { encoding: 'utf8', timeout: 3000, windowsHide: true },
      (_err, stdout) => {
        let dirName = 'Codex';
        const m = String(stdout || '').match(/^\s*UserDataDirectoryName\s*=\s*([^\r\n]+)/im);
        if (m && m[1] && m[1].trim()) dirName = m[1].trim();
        resolve(path.join(appData, dirName, 'web', dirName));
      },
    );
  });
}

function startSingletonBridge({ defaultUserDataDir, dreamUserDataDir, logger }) {
  if (process.platform !== 'win32' || !defaultUserDataDir || !dreamUserDataDir) return null;
  const normDef = path.resolve(defaultUserDataDir);
  const normDream = path.resolve(dreamUserDataDir);
  if (normDef.toLowerCase() === normDream.toLowerCase()) return null;

  const bridgeScript = path.join(__dirname, 'singleton-bridge.ps1');
  if (!fs.existsSync(bridgeScript)) return null;

  let stopped = false;
  const child = spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      bridgeScript,
      '-DefaultUserDataDir',
      normDef,
      '-DreamUserDataDir',
      normDream,
      '-ParentPid',
      String(process.pid),
    ],
    {
      cwd: THEME_ROOT,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let stdoutBuf = '';
  child.stdout?.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    const lines = stdoutBuf.split(/\r?\n/);
    stdoutBuf = lines.pop() || '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed) logger.log(trimmed);
    }
  });
  child.stderr?.on('data', (chunk) => {
    const msg = chunk.toString('utf8').trim();
    if (msg && !stopped) logger.warn(`[BRIDGE stderr] ${msg.slice(0, 240)}`);
  });
  child.once('error', (err) => {
    if (!stopped) logger.warn(`[BRIDGE] Failed to start singleton relay: ${err.message}`);
  });

  const stop = () => {
    if (stopped) return;
    stopped = true;
    try {
      if (child.exitCode === null && !child.killed) {
        child.kill();
      }
    } catch {}
  };

  return { child, stop };
}

export function isPortFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => {
      srv.close(() => resolve(true));
    });
    srv.listen(port, host);
  });
}

export async function chooseFreeLoopbackPort(preferredPort = 19222, strict = false) {
  const start = Number.isInteger(preferredPort) && preferredPort >= 1024 && preferredPort <= 65535
    ? preferredPort
    : 19222;
  if (await isPortFree(start)) return start;
  if (strict) {
    throw new Error(`Requested loopback port 127.0.0.1:${start} is already in use`);
  }
  for (let offset = 1; offset <= 30; offset += 1) {
    const candidate = start + offset;
    if (candidate <= 65535 && (await isPortFree(candidate))) return candidate;
  }
  // OS ephemeral loopback port fallback
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error('Failed to allocate loopback port'))));
    });
  });
}

export function pathEntryExists(filePath) {
  if (!filePath) return false;
  try {
    fs.lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
}

export function resolveCodexExecutable(explicitPath = null) {
  if (explicitPath) {
    if (pathEntryExists(explicitPath)) return explicitPath;
    throw new Error(`Codex executable not found: ${explicitPath}`);
  }
  const localAppData = process.env.LOCALAPPDATA || '';
  const winApps = path.join(localAppData, 'Microsoft', 'WindowsApps');
  const candidates = [
    path.join(winApps, 'OpenAI.Codex_2p2nqsd0c76g0', 'chatgpt-desktop.exe'),
    path.join(winApps, 'chatgpt-desktop.exe'),
  ];
  for (const c of candidates) {
    if (pathEntryExists(c)) return c;
  }
  // Dynamic fallback: search WindowsApps for any OpenAI.Codex* alias directory
  if (pathEntryExists(winApps)) {
    try {
      for (const entry of fs.readdirSync(winApps, { withFileTypes: true })) {
        if (entry.isDirectory() && /^OpenAI\.Codex/i.test(entry.name)) {
          const p = path.join(winApps, entry.name, 'chatgpt-desktop.exe');
          if (pathEntryExists(p)) return p;
        }
      }
    } catch {}
  }
  throw new Error(
    'Could not locate Microsoft Store Codex App Execution Alias (chatgpt-desktop.exe). ' +
      'Make sure OpenAI Codex Desktop is installed and its App Execution Alias is enabled.',
  );
}

export function listRunningCodexProcesses() {
  try {
    // Only inspect ChatGPT.exe (Codex Desktop Electron app).
    // Do NOT match codex.exe — that is the internal Rust CLI/app-server subprocess.
    const ps = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
      'Get-CimInstance Win32_Process',
      "| Where-Object { $_.Name -ieq 'ChatGPT.exe' }",
      '| Select-Object Name, ProcessId, ParentProcessId, CommandLine',
      '| ConvertTo-Json -Compress',
    ].join(' ');
    const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!out) return [];
    const parsed = JSON.parse(out);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function commandLineHasProfile(cmd, profileDir) {
  if (!cmd || !profileDir) return false;
  const norm = path.resolve(profileDir).replace(/[\\/]+$/, '');
  const re = new RegExp(`${escapeRegExp(norm)}(?:[\\\\/]?)(?:$|\\s|")`, 'i');
  return re.test(String(cmd));
}

function listRunningCodexProcessesAsync() {
  return new Promise((resolve) => {
    const ps = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
      'Get-CimInstance Win32_Process',
      "| Where-Object { $_.Name -ieq 'ChatGPT.exe' }",
      '| Select-Object Name, ProcessId, ParentProcessId, CommandLine',
      '| ConvertTo-Json -Compress',
    ].join(' ');
    execFile(
      'powershell.exe',
      ['-NoProfile', '-Command', ps],
      { encoding: 'utf8', timeout: 5000, windowsHide: true },
      (err, stdout) => {
        if (err) {
          resolve([]);
          return;
        }
        const out = String(stdout || '').trim();
        if (!out) {
          resolve([]);
          return;
        }
        try {
          const parsed = JSON.parse(out);
          resolve(Array.isArray(parsed) ? parsed : [parsed]);
        } catch {
          resolve([]);
        }
      },
    );
  });
}

function listRunningLauncherProcesses() {
  try {
    const ps = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
      'Get-CimInstance Win32_Process',
      "| Where-Object { $_.Name -ieq 'node.exe' -and $_.CommandLine -like '*launch-codex-dream.mjs*' }",
      '| Select-Object Name, ProcessId, CommandLine',
      '| ConvertTo-Json -Compress',
    ].join(' ');
    const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!out) return [];
    const parsed = JSON.parse(out);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    // Exclude transient control invocations (--check / --stop / --activate-existing)
    return list.filter((lp) => {
      const cmd = String(lp.CommandLine || '');
      return !/(?:^|\s)--(check|stop|activate-existing)(?:\s|$)/i.test(cmd);
    });
  } catch {
    return [];
  }
}

function launcherBelongsToProfile(cmd, profileDir, defaultProfileDir) {
  const s = String(cmd || '');
  const hasExplicitProfile = /(?:^|\s)--profile(?:\s|=)/i.test(s);
  if (hasExplicitProfile) {
    return commandLineHasProfile(s, profileDir);
  }
  return path.resolve(profileDir).toLowerCase() === path.resolve(defaultProfileDir).toLowerCase();
}

function filterDreamMainProcesses(procs, profileDir, cdpPort = null) {
  const matches = [];
  const portRe = Number.isInteger(cdpPort)
    ? new RegExp(`--remote-debugging-port=${cdpPort}(?:$|\\s|")`, 'i')
    : null;
  for (const p of procs) {
    const cmd = String(p.CommandLine || '');
    if (/--type=(renderer|gpu-process|utility|crashpad-handler)/i.test(cmd)) continue;
    if (commandLineHasProfile(cmd, profileDir) || (portRe && portRe.test(cmd))) {
      matches.push(p);
    }
  }
  return matches;
}

function findDreamMainProcesses(profileDir, cdpPort = null) {
  return filterDreamMainProcesses(listRunningCodexProcesses(), profileDir, cdpPort);
}

async function findDreamMainProcessesAsync(profileDir, cdpPort = null) {
  const procs = await listRunningCodexProcessesAsync();
  return filterDreamMainProcesses(procs, profileDir, cdpPort);
}

async function bringTargetToFrontViaCdp(cdpPort) {
  if (!cdpPort) return false;
  try {
    const targets = await httpGetJson(`http://127.0.0.1:${cdpPort}/json/list`, 1000);
    const page = Array.isArray(targets)
      ? targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl && /^app:\/\/-/i.test(String(t.url || '')))
      : null;
    if (!page) return false;
    await new Promise((resolve) => {
      const ws = new WebSocket(page.webSocketDebuggerUrl);
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        resolve(false);
      }, 1500);
      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({ id: 1, method: 'Page.bringToFront', params: {} }));
      }, { once: true });
      ws.addEventListener('message', (ev) => {
        try {
          const m = JSON.parse(String(ev.data));
          if (m.id === 1) {
            clearTimeout(timer);
            try { ws.close(); } catch {}
            resolve(true);
          }
        } catch {}
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        resolve(false);
      }, { once: true });
    });
    return true;
  } catch {
    return false;
  }
}

function restoreWindowByPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    const ps = [
      'Add-Type @"',
      'using System; using System.Runtime.InteropServices;',
      'public class WinFocus {',
      '  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);',
      '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
      '}',
      '"@;',
      `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue;`,
      'if ($p -and $p.MainWindowHandle -ne [IntPtr]::Zero) {',
      '  [WinFocus]::ShowWindowAsync($p.MainWindowHandle, 9) | Out-Null;',
      '  [WinFocus]::SetForegroundWindow($p.MainWindowHandle) | Out-Null;',
      '}',
    ].join('\n');
    execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], {
      timeout: 3000,
      windowsHide: true,
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

async function activateExistingDreamWindow(activeDream) {
  // Never spawn a second chatgpt-desktop.exe with CODEX_ELECTRON_USER_DATA_PATH
  // (Codex disables single-instance lock when CODEX_ELECTRON_USER_DATA_PATH is set).
  // Instead, use native CDP Page.bringToFront + Win32 ShowWindowAsync/SetForegroundWindow!
  let ok = false;
  if (activeDream?.cdpPort) {
    ok = (await bringTargetToFrontViaCdp(activeDream.cdpPort)) || ok;
  }
  const pid = activeDream?.codexPid || (activeDream?.profileDir ? findDreamMainProcesses(activeDream.profileDir)[0]?.ProcessId : null);
  if (pid) {
    ok = restoreWindowByPid(pid) || ok;
  }
  return ok;
}

async function closeOfficialCodexInstances(officialMainProcs, logger) {
  for (const p of officialMainProcs) {
    if (!p?.ProcessId) continue;
    try {
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          `$pr = Get-Process -Id ${Number(p.ProcessId)} -ErrorAction SilentlyContinue; if ($pr) { $pr.CloseMainWindow() | Out-Null }`,
        ],
        { timeout: 3000, windowsHide: true, stdio: 'ignore' },
      );
    } catch {}
  }
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    const alive = officialMainProcs.filter((p) => isProcessAlive(p.ProcessId));
    if (alive.length === 0) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  for (const p of officialMainProcs) {
    if (p?.ProcessId && isProcessAlive(p.ProcessId)) {
      try {
        execFileSync('taskkill', ['/PID', String(p.ProcessId), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        logger.log(`Closed official Codex process PID=${p.ProcessId} (--replace-official).`);
      } catch {}
    }
  }
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function createSessionLogger(themeRoot, quiet = false) {
  const logPath = path.join(themeRoot, 'cache', 'launcher.log');
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  try {
    fs.writeFileSync(logPath, `=== Codex Dream Studio Launcher v${ENGINE_VERSION} (${new Date().toISOString()}) ===\n`, 'utf8');
  } catch {}
  const append = (level, args) => {
    const line = `[${new Date().toISOString()}] [${level}] ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`;
    try {
      fs.appendFileSync(logPath, line + '\n', 'utf8');
    } catch {}
    if (!quiet) {
      if (level === 'ERROR') console.error(line);
      else console.log(line);
    }
  };
  return {
    log: (...a) => append('INFO', a),
    warn: (...a) => append('WARN', a),
    error: (...a) => append('ERROR', a),
    logPath,
  };
}

async function detectExistingInstances(themeRoot, profileDir) {
  const statusPath = path.join(themeRoot, 'cache', 'runtime-status.json');
  const status = safeJsonRead(statusPath, null);
  let activeDream = null;

  if (status && status.running && status.cdpPort) {
    try {
      const ver = await httpGetJson(`http://127.0.0.1:${status.cdpPort}/json/version`, 800);
      if (ver?.webSocketDebuggerUrl) {
        activeDream = {
          cdpPort: status.cdpPort,
          codexPid: status.codexPid || null,
          launcherPid: status.launcherPid || null,
          launcherAlive: isProcessAlive(status.launcherPid),
          profileDir: status.profileDir || profileDir,
          browser: ver.Browser || 'Codex',
        };
      }
    } catch {
      // Stale runtime-status.json
    }
  }

  const procs = listRunningCodexProcesses();
  const defaultProfileDir = path.join(themeRoot, 'profile');
  const officialMainProcs = [];
  const dreamMainProcs = [];
  for (const p of procs) {
    const cmd = String(p.CommandLine || '');
    // Skip renderer/gpu/utility subprocesses
    if (/--type=(renderer|gpu-process|utility|crashpad-handler)/i.test(cmd)) continue;
    if (commandLineHasProfile(cmd, profileDir) || /--remote-debugging-port=/i.test(cmd)) {
      dreamMainProcs.push(p);
    } else {
      officialMainProcs.push(p);
    }
  }

  // Fallback discovery: if runtime-status.json was stale/missing but a Dream ChatGPT.exe
  // matching THIS exact profile is still listening on --remote-debugging-port, recover it!
  if (!activeDream && dreamMainProcs.length > 0) {
    const matchingProc = dreamMainProcs.find((p) => commandLineHasProfile(p.CommandLine, profileDir));
    const portMatch = String(matchingProc?.CommandLine || '').match(/--remote-debugging-port=(\d+)/i);
    if (matchingProc && portMatch) {
      const recoveredPort = Number(portMatch[1]);
      try {
        const ver = await httpGetJson(`http://127.0.0.1:${recoveredPort}/json/version`, 800);
        if (ver?.webSocketDebuggerUrl) {
          const launcherProcs = listRunningLauncherProcesses();
          const activeLauncher = launcherProcs.find(
            (lp) =>
              lp.ProcessId &&
              lp.ProcessId !== process.pid &&
              launcherBelongsToProfile(lp.CommandLine, profileDir, defaultProfileDir),
          );
          activeDream = {
            cdpPort: recoveredPort,
            codexPid: matchingProc.ProcessId || null,
            launcherPid: activeLauncher?.ProcessId || null,
            launcherAlive: Boolean(activeLauncher),
            profileDir,
            browser: ver.Browser || 'Codex',
          };
        }
      } catch {
        // Port not responding
      }
    }
  }

  return { activeDream, officialMainProcs, dreamMainProcs, status };
}

async function stopDreamInstance(themeRoot, profileDir, logger) {
  const { activeDream, dreamMainProcs, status } = await detectExistingInstances(themeRoot, profileDir);
  const launcherProcs = listRunningLauncherProcesses();
  const pidsToStop = new Set();
  const targetProfile = activeDream?.profileDir || profileDir;
  const defaultProfileDir = path.join(themeRoot, 'profile');

  // Only stop verified launch-codex-dream.mjs node processes belonging to THIS profile/status
  for (const lp of launcherProcs) {
    if (!lp.ProcessId || lp.ProcessId === process.pid) continue;
    const isStatusLauncher = status?.launcherPid && lp.ProcessId === status.launcherPid;
    if (isStatusLauncher || launcherBelongsToProfile(lp.CommandLine, targetProfile, defaultProfileDir)) {
      pidsToStop.add(lp.ProcessId);
    }
  }
  // Only stop verified Dream ChatGPT.exe processes whose command line belongs to THIS isolated profile
  for (const p of dreamMainProcs) {
    if (commandLineHasProfile(p.CommandLine, targetProfile) || (activeDream?.codexPid && p.ProcessId === activeDream.codexPid)) {
      pidsToStop.add(p.ProcessId);
    }
  }

  const statusPath = path.join(themeRoot, 'cache', 'runtime-status.json');
  if (pidsToStop.size === 0) {
    if (status && status.running) {
      try {
        writeJsonAtomic(statusPath, { ...status, running: false, stoppedAt: new Date().toISOString() });
      } catch {}
    }
    logger.log('No running Codex Dream Studio instance found (official Codex untouched).');
    return 0;
  }

  for (const pid of pidsToStop) {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      logger.log(`Stopped Codex Dream Studio process tree PID=${pid}`);
    } catch {}
  }
  if (status) {
    try {
      writeJsonAtomic(statusPath, { ...status, running: false, stoppedAt: new Date().toISOString() });
    } catch {}
  }
  return 0;
}

async function waitForCdpReady(port, childRef, timeoutMs = 25000, relaunchStartupGraceMs = 3500) {
  const deadline = Date.now() + timeoutMs;
  let exitedAt = null;
  while (Date.now() < deadline) {
    if (childRef && childRef.exited) {
      if (childRef.exitCode && childRef.exitCode !== 0) {
        throw new Error(`Codex exited early before CDP became ready (code=${childRef.exitCode})`);
      }
      // exitCode === 0 may be Electron's startup app.relaunch(); allow a short grace window for CDP to appear
      exitedAt ??= Date.now();
      if (Date.now() - exitedAt >= relaunchStartupGraceMs) {
        throw new Error(`Codex exited early before CDP became ready (code=${childRef.exitCode})`);
      }
    }
    try {
      const ver = await httpGetJson(`http://127.0.0.1:${port}/json/version`, 800);
      if (ver?.webSocketDebuggerUrl) return ver;
    } catch {
      // Retry
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  throw new Error(`Timed out waiting for Codex CDP on 127.0.0.1:${port}`);
}

export async function waitForRelaunchOrExit({
  cdpPort,
  profileDir,
  graceMs = 12000,
  noProcExitMs = 3200,
  watchProcessTree = true,
  probeCdp = (port) => httpGetJson(`http://127.0.0.1:${port}/json/version`, 600),
  findProcs = (prof, port) => findDreamMainProcessesAsync(prof, port),
  shouldAbort = () => false,
}) {
  const effectiveGraceMs = Math.max(0, Number(graceMs) || 0);
  if (effectiveGraceMs === 0) return { reconnected: false, reason: 'grace-disabled' };

  const deadline = Date.now() + effectiveGraceMs;
  let noProcSince = null;
  const effectiveNoProcExitMs = Math.min(effectiveGraceMs, Math.max(500, Number(noProcExitMs) || 3200));

  while (Date.now() < deadline && !shouldAbort()) {
    try {
      const ver = await probeCdp(cdpPort);
      if (shouldAbort()) return { reconnected: false, reason: 'aborted' };
      if (ver?.webSocketDebuggerUrl) {
        const procs = watchProcessTree ? await findProcs(profileDir, cdpPort) : [];
        if (shouldAbort()) return { reconnected: false, reason: 'aborted' };
        return {
          reconnected: true,
          version: ver,
          codexPid: procs[0]?.ProcessId || null,
        };
      }
    } catch {
      // CDP not listening yet
    }

    if (shouldAbort()) return { reconnected: false, reason: 'aborted' };

    if (watchProcessTree) {
      const procs = await findProcs(profileDir, cdpPort);
      if (shouldAbort()) return { reconnected: false, reason: 'aborted' };
      if (procs.length > 0) {
        noProcSince = null;
      } else {
        noProcSince ??= Date.now();
        if (Date.now() - noProcSince >= effectiveNoProcExitMs) {
          return { reconnected: false, reason: 'no-codex-process' };
        }
      }
    }

    await new Promise((r) => setTimeout(r, 300));
  }
  return { reconnected: false, reason: shouldAbort() ? 'aborted' : 'grace-expired' };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cfg = { ...DEFAULT_CONFIG, ...safeJsonRead(path.join(THEME_ROOT, 'config.json'), {}) };

  // Read-only / control commands MUST NOT truncate cache/launcher.log!
  if (opts.check) {
    const detected = await detectExistingInstances(THEME_ROOT, opts.profile);
    let exe = null;
    try {
      exe = resolveCodexExecutable(opts.codexExe);
    } catch (err) {
      exe = `NOT FOUND (${err.message})`;
    }
    console.log(
      JSON.stringify(
        {
          engineVersion: ENGINE_VERSION,
          codexExecutable: exe,
          profileDir: opts.profile,
          activeDream: detected.activeDream,
          officialCodexCount: detected.officialMainProcs.length,
          dreamCodexCount: detected.dreamMainProcs.length,
        },
        null,
        2,
      ),
    );
    process.exit(0);
  }

  if (opts.stop) {
    const consoleOnlyLogger = {
      log: (...a) => console.log('[codex-dream]', ...a),
      warn: (...a) => console.warn('[codex-dream]', ...a),
      error: (...a) => console.error('[codex-dream]', ...a),
    };
    const code = await stopDreamInstance(THEME_ROOT, opts.profile, consoleOnlyLogger);
    process.exit(code);
  }

  if (opts.activateExisting) {
    const detected = await detectExistingInstances(THEME_ROOT, opts.profile);
    if (detected.activeDream) {
      await activateExistingDreamWindow(detected.activeDream);
    }
    process.exit(0);
  }

  const detected = await detectExistingInstances(THEME_ROOT, opts.profile);

  // Case 1: Dream-themed Codex is already running with an active launcher -> focus/restore window
  if (detected.activeDream && detected.activeDream.launcherAlive && !opts.attachOnly) {
    await activateExistingDreamWindow(detected.activeDream);
    if (!opts.quiet) {
      console.log(
        `[codex-dream] Codex Dream Studio is already running on 127.0.0.1:${detected.activeDream.cdpPort} (PID=${detected.activeDream.codexPid}). Bringing window to front.`,
      );
    }
    process.exit(0);
  }

  const logger = createSessionLogger(THEME_ROOT, opts.quiet);
  const statusFilePath = path.join(THEME_ROOT, 'cache', 'runtime-status.json');
  const claimLauncherOwnership = (portVal, profileVal) => {
    try {
      writeJsonAtomic(statusFilePath, {
        engineVersion: ENGINE_VERSION,
        running: true,
        starting: true,
        launcherPid: process.pid,
        codexPid: null,
        cdpPort: portVal || null,
        profileDir: profileVal,
        themeRoot: THEME_ROOT,
        updatedAt: new Date().toISOString(),
      });
    } catch {}
  };
  const releaseStartupOwnershipOnFailure = () => {
    try {
      const prev = safeJsonRead(statusFilePath, null);
      if (prev && prev.launcherPid === process.pid) {
        writeJsonAtomic(statusFilePath, {
          ...prev,
          running: false,
          starting: false,
          stoppedAt: new Date().toISOString(),
        });
      }
    } catch {}
  };

  // Shared session runner with automatic in-app app.relaunch() reconnect grace window
  // while still exiting cleanly with 0 background processes when Codex truly quits.
  const runManagedCdpSession = async ({
    cdpPort,
    initialCodexPid,
    profileDir,
    graceMs,
    watchProcessTree,
    child = null,
  }) => {
    let controller = null;
    let singletonBridge = null;
    let currentCodexPid = initialCodexPid || null;
    let exiting = false;
    let reconnecting = false;

    const statusPath = path.join(THEME_ROOT, 'cache', 'runtime-status.json');
    const isSupersededByNewerLauncher = () => {
      const st = safeJsonRead(statusPath, null);
      return Boolean(
        st &&
          st.running === true &&
          st.launcherPid &&
          st.launcherPid !== process.pid &&
          isProcessAlive(st.launcherPid),
      );
    };

    const shutdown = (reason, code = 0) => {
      if (exiting) return;
      exiting = true;
      if (singletonBridge) {
        try {
          singletonBridge.stop();
        } catch {}
        singletonBridge = null;
      }
      logger.log(`Codex Dream Studio exiting (${reason}). Zero background processes remaining.`);
      if (controller) {
        try {
          controller.close({ keepStatus: isSupersededByNewerLauncher() });
        } catch {}
        controller = null;
      } else if (!isSupersededByNewerLauncher()) {
        try {
          const prev = safeJsonRead(statusPath, null);
          if (!prev || !prev.launcherPid || prev.launcherPid === process.pid) {
            writeJsonAtomic(statusPath, {
              ...(prev || {}),
              running: false,
              stoppedAt: new Date().toISOString(),
            });
          }
        } catch {}
      }
      process.exit(code);
    };

    const connectController = async () => {
      controller = createCdpController({
        themeRoot: THEME_ROOT,
        cdpPort,
        codexPid: currentCodexPid,
        profileDir,
        allowTestUrls: opts.allowTestUrls,
        onBrowserClosed: () => {
          void handleDisconnect('cdp-disconnected');
        },
        logger,
      });
      return controller.connect();
    };

    const handleDisconnect = async (reason) => {
      if (exiting || reconnecting) return;
      reconnecting = true;
      if (controller) {
        try {
          controller.close({ keepStatus: true });
        } catch {}
        controller = null;
      }
      if (graceMs <= 0) {
        shutdown(reason, 0);
        return;
      }
      if (isSupersededByNewerLauncher()) {
        shutdown(`${reason}; superseded-by-newer-launcher`, 0);
        return;
      }
      logger.log(
        `Codex connection lost (${reason}). Waiting up to ${graceMs}ms to detect in-app relaunch...`,
      );
      const graceDeadline = Date.now() + graceMs;
      while (!exiting && Date.now() < graceDeadline) {
        if (isSupersededByNewerLauncher()) {
          shutdown(`${reason}; superseded-by-newer-launcher`, 0);
          return;
        }
        const remaining = Math.max(0, graceDeadline - Date.now());
        const outcome = await waitForRelaunchOrExit({
          cdpPort,
          profileDir,
          graceMs: remaining,
          noProcExitMs: 3200,
          watchProcessTree,
          shouldAbort: () => exiting || isSupersededByNewerLauncher(),
        });
        if (exiting) return;
        if (isSupersededByNewerLauncher()) {
          shutdown(`${reason}; superseded-by-newer-launcher`, 0);
          return;
        }
        if (!outcome.reconnected) {
          shutdown(`${reason}; ${outcome.reason}`, 0);
          return;
        }
        if (outcome.codexPid) currentCodexPid = outcome.codexPid;
        try {
          const info = await connectController();
          if (isSupersededByNewerLauncher()) {
            shutdown(`${reason}; superseded-by-newer-launcher`, 0);
            return;
          }
          if (!controller || !controller.isConnected()) {
            throw new Error('CDP socket closed immediately after connect');
          }
          reconnecting = false;
          logger.log(
            `Reconnected after Codex relaunch (${info.browser}, PID=${currentCodexPid || 'unknown'}, port=${cdpPort}, targets=${info.attachedCount}).`,
          );
          if (!controller || !controller.isConnected()) {
            void handleDisconnect('cdp-closed-post-reconnect');
          }
          return;
        } catch (err) {
          logger.warn(`Transient reconnect attempt failed (${err.message}); retrying within grace window...`);
          if (controller) {
            try { controller.close({ keepStatus: true }); } catch {}
            controller = null;
          }
          await new Promise((r) => setTimeout(r, 300));
        }
      }
      reconnecting = false;
      shutdown(`${reason}; reconnect-grace-expired`, 0);
    };

    process.once('SIGINT', () => shutdown('SIGINT', 0));
    process.once('SIGTERM', () => shutdown('SIGTERM', 0));

    const info = await connectController();

    // Prevent Windows Toast notification clicks (WpnUserService `type=click&tag=...`),
    // `codex://` deep links, Explorer context menu, or Start Menu clicks from spawning
    // a stray unthemed official Codex instance on the default user-data-dir!
    // Automatic default-dir bridging ONLY engages on real production Codex launches using
    // the standard Dream profile (never --attach-only, --allow-test-urls, custom --profile,
    // non-Codex test executables, or CODEX_DREAM_THEME_ROOT overrides), while explicit
    // --singleton-bridge-dir opts in for isolated E2E testing.
    const autoBridgeAllowed =
      !opts.attachOnly &&
      !opts.allowTestUrls &&
      !opts.hasExplicitProfile &&
      !process.env.CODEX_DREAM_THEME_ROOT &&
      watchProcessTree;
    if (!opts.noSingletonBridge && (opts.singletonBridgeDir || autoBridgeAllowed)) {
      void resolveDefaultCodexUserDataDirAsync(opts.singletonBridgeDir).then((defaultDir) => {
        if (exiting || !defaultDir) return;
        singletonBridge = startSingletonBridge({
          defaultUserDataDir: defaultDir,
          dreamUserDataDir: profileDir,
          logger,
        });
      });
    }

    // Attach child exit hook ONLY after initial connect succeeds so startup app.relaunch()
    // cannot abort initialization with "Controller closed".
    if (child && child.exitCode === null && !child.killed) {
      child.once('exit', (code, signal) => {
        void handleDisconnect(`codex-exited code=${code} signal=${signal || 'none'}`);
      });
    }

    return { info, shutdown };
  };

  // Case 2: Attach-only mode (or re-attach to an orphaned Dream CDP instance)
  if (opts.attachOnly || (detected.activeDream && !detected.activeDream.launcherAlive)) {
    const port = opts.port || detected.activeDream?.cdpPort || cfg.cdpPort || 19222;
    const graceMs = opts.relaunchGraceMs !== null ? opts.relaunchGraceMs : 2500;
    claimLauncherOwnership(port, detected.activeDream?.profileDir || opts.profile);
    logger.log(`Attaching to existing Codex CDP on 127.0.0.1:${port} (relaunchGrace=${graceMs}ms)...`);
    const { info } = await runManagedCdpSession({
      cdpPort: port,
      initialCodexPid: detected.activeDream?.codexPid || null,
      profileDir: detected.activeDream?.profileDir || opts.profile,
      graceMs,
      watchProcessTree: !opts.attachOnly,
    });
    logger.log(`Attached to ${info.browser} (${info.attachedCount} target(s)). Waiting for browser exit...`);
    return;
  }

  // Case 3: Handle running official non-CDP Codex (NEVER kill unless --replace-official is explicitly passed!)
  if (detected.officialMainProcs.length > 0) {
    if (opts.replaceOfficial) {
      logger.log(
        `Detected ${detected.officialMainProcs.length} running official Codex instance(s). Closing cleanly (--replace-official) before launching Codex Dream Studio...`,
      );
      await closeOfficialCodexInstances(detected.officialMainProcs, logger);
    } else {
      logger.warn(
        `Detected ${detected.officialMainProcs.length} running official Codex instance(s) (non-CDP). ` +
          'Launching Codex Dream Studio with isolated CDP profile alongside it (sharing ~/.codex safely; official instance untouched). ' +
          'Tip: Close official Codex (including system tray) or pass --replace-official to avoid session-open-elsewhere notices.',
      );
    }
  }

  const codexExe = resolveCodexExecutable(opts.codexExe);
  const preferredPort = opts.port || cfg.cdpPort || 19222;
  const cdpPort = await chooseFreeLoopbackPort(preferredPort, opts.strictPort);
  fs.mkdirSync(opts.profile, { recursive: true });

  // Immediately claim launcher ownership BEFORE spawning Codex so any prior launcher still
  // inside its 3.2s relaunch grace window bows out cleanly instead of double-attaching!
  claimLauncherOwnership(cdpPort, opts.profile);

  logger.log(`Launching Codex: ${codexExe}`);
  logger.log(`CDP loopback port: 127.0.0.1:${cdpPort} | Profile: ${opts.profile}`);

  const childEnv = {
    ...process.env,
    CODEX_ELECTRON_USER_DATA_PATH: opts.profile,
  };
  if (opts.codexHome) {
    fs.mkdirSync(opts.codexHome, { recursive: true });
    childEnv.CODEX_HOME = opts.codexHome;
  }

  const child = spawn(
    codexExe,
    [`--remote-debugging-port=${cdpPort}`, `--user-data-dir=${opts.profile}`],
    {
      env: childEnv,
      stdio: 'ignore',
      windowsHide: false,
    },
  );

  const childState = { exited: false, exitCode: null };
  let startupFinished = false;

  child.once('error', (err) => {
    childState.exited = true;
    logger.error(`Failed to launch Codex: ${err.message}`);
    if (!startupFinished) {
      releaseStartupOwnershipOnFailure();
      process.exit(1);
    }
  });

  child.once('exit', (code) => {
    childState.exited = true;
    childState.exitCode = code;
  });

  try {
    await waitForCdpReady(cdpPort, childState, 30000);
    startupFinished = true;
    const isRealCodexExe = /(chatgpt-desktop|chatgpt)\.exe$/i.test(path.basename(codexExe));
    const graceMs = opts.relaunchGraceMs !== null ? opts.relaunchGraceMs : 12000;
    const detectedPid = isRealCodexExe
      ? findDreamMainProcesses(opts.profile)[0]?.ProcessId || child.pid || null
      : child.pid || null;

    const { info } = await runManagedCdpSession({
      cdpPort,
      initialCodexPid: detectedPid,
      profileDir: opts.profile,
      graceMs,
      watchProcessTree: isRealCodexExe,
      child,
    });
    logger.log(
      `Codex Dream Studio active on ${info.browser} (PID=${detectedPid}, port=${cdpPort}, targets=${info.attachedCount}, relaunchGrace=${graceMs}ms). Press Alt+T in Codex to open Dream Studio.`,
    );
  } catch (err) {
    logger.error(`Initialization failed: ${err.message}`);
    releaseStartupOwnershipOnFailure();
    process.exit(1);
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  main().catch((err) => {
    console.error('[codex-dream] Fatal error:', err?.message || err);
    process.exit(1);
  });
}

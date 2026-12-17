#!/usr/bin/env node
/**
 * End-to-End Automated & Visual Verification Suite for Codex Dream Studio.
 *
 * Part A: Real Codex webview.asar CSS + authentic AppShell/Thread/Diff/Terminal/Dialog DOM
 *         in Headless Chrome driven through our REAL CDP controller (zero mocks on CDP/RPC).
 * Part B: Real Microsoft Store Codex Desktop (chatgpt-desktop.exe) live launch, CDP attach,
 *         strict-CSP Blob wallpaper + Shadow DOM injection, live screenshot, and clean auto-exit.
 *
 * 100% isolated: uses temporary themeRoot, temporary profile, and temporary CODEX_HOME.
 * Never mutates live config.json, presets/, external gallery roots, ~/.codex/, or existing processes.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REAL_THEME_ROOT = path.resolve(__dirname, '..');
const OUT_DIR = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(REAL_THEME_ROOT, 'cache', 'verify');
fs.mkdirSync(OUT_DIR, { recursive: true });

const { createCdpController, httpGetJson } = require('../engine/cdp-controller');
const { chooseFreeLoopbackPort, resolveCodexExecutable } = await import('./launch-codex-dream.mjs');

const CHROME_EXE = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

function findCodexWebviewAsar() {
  const out = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-Command', "(Get-AppxPackage -Name '*Codex*' | Select-Object -First 1).InstallLocation"],
    { encoding: 'utf8', windowsHide: true },
  ).trim();
  if (!out) throw new Error('Codex MSIX InstallLocation not found');
  const asarPath = path.join(out, 'app', 'resources', 'webview.asar');
  if (!fs.existsSync(asarPath)) throw new Error(`webview.asar not found: ${asarPath}`);
  return asarPath;
}

function openAsarReader(asarPath) {
  const fd = fs.openSync(asarPath, 'r');
  const head = Buffer.alloc(16);
  fs.readSync(fd, head, 0, 16, 0);
  const headerSize = head.readUInt32LE(4);
  const strLen = head.readUInt32LE(12);
  const hbuf = Buffer.alloc(strLen);
  fs.readSync(fd, hbuf, 0, strLen, 16);
  const dataOffset = 8 + headerSize;
  const header = JSON.parse(hbuf.toString('utf8'));
  function readFile(rel) {
    let cur = header;
    for (const part of rel.split('/')) {
      if (!cur || !cur.files || !cur.files[part]) return null;
      cur = cur.files[part];
    }
    if (!cur || !cur.offset) return null;
    const out = Buffer.alloc(cur.size);
    fs.readSync(fd, out, 0, cur.size, dataOffset + Number(cur.offset));
    return out.toString('utf8');
  }
  function listCssFiles(node = header, prefix = '') {
    const out = [];
    if (!node || !node.files) return out;
    for (const [name, child] of Object.entries(node.files)) {
      const next = prefix ? `${prefix}/${name}` : name;
      if (child.files) out.push(...listCssFiles(child, next));
      else if (name.endsWith('.css')) out.push(next);
    }
    return out;
  }
  function close() {
    try {
      fs.closeSync(fd);
    } catch {}
  }
  return { readFile, listCssFiles, close };
}

function copyDirHardlink(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirHardlink(src, dst);
    } else {
      try {
        fs.linkSync(src, dst);
      } catch {
        fs.copyFileSync(src, dst);
      }
    }
  }
}

function createIsolatedThemeRoot() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-dream-e2e-root-'));
  fs.symlinkSync(path.join(REAL_THEME_ROOT, 'engine'), path.join(tempRoot, 'engine'), 'junction');
  fs.symlinkSync(path.join(REAL_THEME_ROOT, 'scripts'), path.join(tempRoot, 'scripts'), 'junction');
  copyDirHardlink(path.join(REAL_THEME_ROOT, 'presets'), path.join(tempRoot, 'presets'));
  const cfgPath = path.join(REAL_THEME_ROOT, 'config.json');
  const realCfg = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : { schemaVersion: 1 };
  const isoCfg = {
    ...realCfg,
    enabled: true,
    activePreset: fs.existsSync(path.join(REAL_THEME_ROOT, 'presets', 'chatgpt-nocturne-4k')) ? 'chatgpt-nocturne-4k' : 'xiaoke-nocturne-4k-v1',
    showCornerTrigger: true,
    overrides: {},
  };
  fs.writeFileSync(path.join(tempRoot, 'config.json'), JSON.stringify(isoCfg, null, 2) + '\n', 'utf8');
  return tempRoot;
}

function buildHarnessHtml() {
  // Uses the exact strict CSP shape of Codex Desktop webview/index.html
  return `<!doctype html>
<html lang="zh-CN"
  data-codex-window-type="electron"
  data-window-type="electron"
  data-codex-os="win32"
  data-codex-window-chrome="application-menu"
  data-theme="dark"
  class="electron-opaque">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' app: blob: data: https:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; font-src 'self' data:; connect-src 'self' blob:;">
  <title>Codex Desktop — Verification Harness</title>
  <link rel="stylesheet" href="/codex-main.css" />
  <link rel="stylesheet" href="/codex-shell.css" />
  <link rel="stylesheet" href="/codex-xterm.css" />
  <style>
    html, body, #root { margin: 0; width: 100%; height: 100%; overflow: hidden; font-family: "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", sans-serif; }
    .h-shell { display: flex; flex-direction: column; width: 100%; height: 100%; }
    .h-titlebar { height: 38px; display: flex; align-items: center; justify-content: space-between; padding: 0 14px; font-size: 12px; color: var(--color-token-text-secondary); border-bottom: 1px solid var(--color-token-border-light); flex-shrink: 0; }
    .h-workspace { position: relative; flex: 1; min-height: 0; display: flex; width: 100%; }
    .h-backing { pointer-events: none; position: absolute; inset: 0 0 0 260px; border-top-left-radius: 14px; }
    .h-sidebar { width: 260px; flex-shrink: 0; position: relative; z-index: 2; display: flex; flex-direction: column; padding: 12px 10px; gap: 6px; }
    .h-main { flex: 1; min-width: 0; position: relative; z-index: 2; display: flex; flex-direction: column; overflow: hidden; }
    .h-right-titlebar { height: 42px; display: flex; align-items: center; padding: 0 18px; flex-shrink: 0; }
    .h-right-toolbar { width: 100%; height: 100%; display: flex; align-items: center; justify-content: space-between; font-size: 13px; font-weight: 600; color: var(--color-token-text-primary); }
    .h-content-fade { pointer-events: none; position: absolute; left: 0; right: 0; top: 42px; height: 34px; z-index: 10; background-image: linear-gradient(to bottom, var(--color-surface), transparent); }
    .h-footer-curtain { position: relative; margin-top: auto; }
    .h-footer-curtain::before { content: ""; pointer-events: none; position: absolute; left: 0; right: 0; top: 50%; bottom: 16px; background: linear-gradient(to bottom, transparent, var(--color-surface)); }
    .h-footer-curtain::after { content: ""; pointer-events: none; position: absolute; left: 0; right: 0; bottom: 0; height: 16px; background: var(--color-surface); }
    .h-sticky-hdr { position: sticky; top: 0; z-index: 5; padding: 8px 12px; margin-bottom: 6px; font-size: 12px; color: var(--color-token-text-secondary); }
    .h-sticky-hdr[data-sticky]::before { content: ""; position: absolute; inset: 0; z-index: -1; background-color: var(--color-surface); }
    .h-alert-banner { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 16px; border-radius: 14px; border: 1px solid var(--color-token-border); font-size: 13px; color: var(--color-token-text-primary); }
    .h-nav-btn { display: flex; align-items: center; justify-content: space-between; width: 100%; padding: 8px 10px; border: 0; border-radius: 10px; background: transparent; color: var(--color-token-text-primary); font-size: 13px; text-align: left; cursor: pointer; }
    .h-home-stage { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 22px; padding: 36px; }
    .h-home-stage h1 { font-size: 32px; font-weight: 650; margin: 0; color: var(--color-token-text-primary); }
    .h-composer { width: min(740px, 90%); border-radius: 18px; padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; }
    .h-composer textarea { width: 100%; min-height: 52px; resize: none; border: 0; outline: none; background: transparent; color: var(--color-token-text-primary); font: 14px/1.5 inherit; }
    .h-composer-foot { display: flex; justify-content: space-between; align-items: center; font-size: 12px; color: var(--color-token-text-secondary); }
    .h-send-btn { padding: 6px 14px; border-radius: 999px; border: 0; background: var(--codex-theme-accent-color, #a77ae6); color: var(--color-token-on-accent, #111); font-weight: 600; cursor: pointer; }
    .h-thread-layout { flex: 1; min-height: 0; display: grid; grid-template-columns: 1fr 380px; }
    .h-thread-col { display: flex; flex-direction: column; min-height: 0; padding: 14px 28px 14px; gap: 14px; overflow-y: auto; }
    .h-user-bubble { align-self: flex-end; max-width: 72%; padding: 11px 15px; border-radius: 16px; font-size: 13.5px; color: var(--color-text-user-message); }
    .h-asst-msg { max-width: 88%; font-size: 14px; line-height: 1.65; color: var(--color-token-text-primary); }
    .h-asst-msg pre { padding: 12px 14px; border-radius: 10px; border: 1px solid var(--color-token-border); font-family: Consolas, monospace; font-size: 12.5px; overflow-x: auto; margin: 10px 0; }
    .h-asst-msg .kw { color: var(--syntax1); }
    .h-asst-msg .str { color: var(--syntax2); }
    .h-asst-msg .fn { color: var(--syntax3); }
    .h-side-tools { border-left: 1px solid var(--color-token-border); display: flex; flex-direction: column; min-height: 0; }
    .h-diff-pane { flex: 1; padding: 12px; overflow: auto; font-family: Consolas, monospace; font-size: 12px; border-bottom: 1px solid var(--color-token-border); }
    .h-diff-add { background: rgba(46, 160, 67, 0.22); padding: 2px 6px; border-radius: 4px; color: var(--color-token-text-primary); }
    .h-diff-del { background: rgba(248, 81, 73, 0.22); padding: 2px 6px; border-radius: 4px; color: var(--color-token-text-primary); }
    .h-term-pane { height: 190px; padding: 10px 12px; font-family: Consolas, monospace; font-size: 12px; color: var(--color-codex-terminal-foreground); }
    .h-dialog-backdrop { position: fixed; inset: 0; z-index: 50; background: rgba(0, 0, 0, 0.48); display: flex; align-items: center; justify-content: center; }
    .h-dialog-box { width: 520px; padding: 22px 24px; border-radius: 16px; border: 1px solid var(--color-token-border); box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55); }
    .h-dropdown-menu { position: fixed; top: 48px; left: 280px; z-index: 60; width: 230px; padding: 6px; border-radius: 12px; border: 1px solid var(--color-token-dropdown-border, var(--color-token-border)); box-shadow: 0 14px 36px rgba(0, 0, 0, 0.45); }
    .h-dropdown-item { padding: 8px 10px; border-radius: 8px; font-size: 13px; color: var(--color-token-dropdown-foreground); }
    .hidden { display: none !important; }
  </style>
</head>
<body tabindex="0">
  <div id="root">
    <div class="h-shell" data-app-shell-frame="true" data-app-shell-page-surface="true" data-app-shell-application-menu-bar="true" data-app-shell-sidebar-open="true">
      <div class="h-titlebar" data-window-titlebar="true">
        <div><strong>Codex Desktop</strong> &nbsp;·&nbsp; OpenAI.Codex 26.1212 · Win10 Balanced Immersive</div>
        <div id="test-inline-control-group" data-control-group="" data-menu-overlay-surface="true" style="display:flex;gap:8px;align-items:center;">
          <span>main &nbsp;·&nbsp; GPT-5.4 Codex</span>
        </div>
      </div>

      <div class="h-workspace" data-app-shell-workspace-row="true" data-app-shell-workspace="true">
        <div aria-hidden="true" data-app-shell-surface-backing="true" class="h-backing bg-surface"></div>

        <aside class="app-shell-left-panel h-sidebar">
          <div data-sidebar-navigation-root="true" class="sidebar-navigation">
            <div style="font-size:11px;font-weight:600;color:var(--color-token-text-tertiary);padding:4px 10px 8px;">THREADS</div>
            <div data-sidebar-nav-list="true" style="display:flex;flex-direction:column;gap:4px;">
              <!-- Mirrors real Codex 26.x nested thread row: rounded outer .sidebar-item + 0px-radius inner <button aria-current="page"> -->
              <div id="test-sel-thread-row" class="sidebar-item h-nav-btn" data-app-action-sidebar-thread-row="" data-app-action-sidebar-thread-selected="true" aria-current="page" style="border-radius:10px;">
                <button id="test-sel-thread-inner-btn" type="button" aria-current="page" style="flex:1;display:flex;justify-content:space-between;border:0;background:transparent;color:inherit;padding:0;border-radius:0;text-align:left;cursor:pointer;">
                  <span>Codex Dream Studio 架构</span>
                  <span style="font-size:11px;color:var(--color-token-text-tertiary);">2m</span>
                </button>
              </div>
              <button class="sidebar-item h-nav-btn">
                <span>Antigravity 主题评审</span>
                <span style="font-size:11px;color:var(--color-token-text-tertiary);">1h</span>
              </button>
              <button class="sidebar-item h-nav-btn">
                <span>本地画册组件修复</span>
                <span style="font-size:11px;color:var(--color-token-text-tertiary);">3h</span>
              </button>
              <button class="sidebar-item h-nav-btn">
                <span>Real-ESRGAN 4K 超分流水线</span>
                <span style="font-size:11px;color:var(--color-token-text-tertiary);">1d</span>
              </button>
            </div>
          </div>
        </aside>

        <!-- Authentic Codex 26.1212 structure: display:contents active page wrapping <main data-app-shell-main-surface="default" class="bg-surface rounded-s-xl-base"> -->
        <div class="contents" data-app-shell-active-page="true">
          <main id="test-main-surface" class="h-main bg-surface rounded-s-xl-base border-l-hairline" data-codex-history-swipe-page="true" data-app-shell-main-surface="default">
            <header id="test-right-titlebar" class="h-right-titlebar" data-app-shell-titlebar="true">
              <div id="test-right-toolbar" class="h-right-toolbar" data-app-shell-header-toolbar="true">
                <span>查看最新代码进度</span>
                <span style="font-size:12px;color:var(--color-token-text-tertiary);">Codex Dream 1.1</span>
              </div>
            </header>
            <div id="test-content-fade" class="h-content-fade" data-app-shell-fade="true"></div>
            <div data-app-shell-main-pane="true" style="flex:1;min-height:0;display:flex;flex-direction:column;">
              <!-- VIEW 1: HOME SHOWCASE -->
              <section id="view-home" class="h-home-stage bg-surface">
                <h1>今天想一起构建什么？</h1>
                <div class="h-composer composer-surface-chrome" data-composer-placement="home" data-composer-floating-surface="true" data-chatgpt-composer="true">
                  <textarea data-composer-input="true" placeholder="向 Codex 提问，或输入 /skills 调用技能..."></textarea>
                  <div class="h-composer-foot">
                    <span>Workspace: C:\\workspace\\codex-theme</span>
                    <button class="h-send-btn">发送</button>
                  </div>
                </div>
              </section>

              <!-- VIEW 2: ACTIVE THREAD + DIFF + TERMINAL -->
              <section id="view-thread" class="h-thread-layout hidden">
                <div class="h-thread-col thread-scroll-container bg-token-bg-primary" data-thread-find-target="conversation">
                  <div id="test-sticky-hdr" class="h-sticky-hdr" data-sticky="true">线程状态 · 已同步最新分支</div>
                  <div id="test-user-bubble" class="h-user-bubble bg-user-message text-user-message" data-user-message-bubble="true">沿用 Antigravity Dream Studio 方法论，为 Win10 Codex Desktop 打造极简现代 CDP 主题，零守护进程且不篡改 config.toml。</div>
                  <div class="h-asst-msg">
                    <p>已完成 <strong>Codex Dream Studio</strong> 全量架构：通过 MSIX App Execution Alias 启动独立隔离 Profile，经由浏览器级 CDP <code>Runtime.addBinding</code> 与原生 <code>blob:</code> 壁纸注入，在保留 Codex 严苛 CSP 的前提下实现 60fps 调校与零残留退出。</p>
                    <pre class="bg-token-text-code-block-background"><code><span class="kw">const</span> controller = <span class="fn">createCdpController</span>({
  cdpPort: <span class="str">19222</span>,
  themeRoot: <span class="str">'C:\\workspace\\codex-theme'</span>,
});
<span class="kw">await</span> controller.<span class="fn">connect</span>();</code></pre>
                    <div id="test-fenced-code-block" data-code-block="true" style="padding:10px 12px;border-radius:10px;border:1px solid var(--color-token-border);margin:8px 0;">
                      <div><code id="test-fenced-code-inner" data-language="text" style="display:block;font-family:Consolas,monospace;font-size:12px;">example.com -&gt; work.example.com</code></div>
                    </div>
                    <p>左右双栏中，右侧代码 Diff 与底部 <code>xterm</code> 终端均保持高不透明度护眼底色，所有弹窗与下拉菜单完整隔离。</p>
                  </div>
                  <aside id="test-alert-banner" role="alert" class="h-alert-banner bg-surface border">
                    <span>提示：已在另一个窗口打开时也会保持半透明毛玻璃融合。</span>
                    <span style="font-size:12px;color:var(--color-token-text-secondary);">重试</span>
                  </aside>
                  <div id="test-footer-curtain" class="h-footer-curtain">
                    <div data-thread-scroll-footer="true">
                      <div data-codex-composer-root="" data-composer-placement="thread">
                        <div id="test-real-composer-surface" class="h-composer" style="width:100%;" data-composer-dark="" data-composer-surface-variant="default">
                          <textarea data-composer-input="true" placeholder="和 Codex 一起工作..."></textarea>
                          <div class="h-composer-foot">
                            <span>Alt+T 调校面板 · Alt+P Peek 纯享原画</span>
                            <button class="h-send-btn">运行</button>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>

                <div class="h-side-tools" data-app-shell-tabs="true">
                  <div id="test-right-panel-wrap" class="bg-[var(--app-shell-panel-background,var(--color-surface))]" style="display:flex;flex-direction:column;flex:1;min-height:0;">
                    <div role="tabpanel" data-app-shell-tab-panel-controller="right" data-tab-id="plan" style="padding:10px 12px;border-bottom:1px solid var(--color-token-border);">
                      <div class="cm-content" style="font-size:12.5px;">二、公司内部工具平台整合方向（右侧分栏半透明验证）</div>
                    </div>
                    <div class="h-diff-pane bg-token-diff-surface" data-codex-diff-surface="true" id="test-diff-pane">
                      <div style="font-weight:600;margin-bottom:8px;color:var(--color-token-text-secondary);">DIFF · engine/theme-core.css</div>
                      <div class="h-diff-del">- body { background: #181818; }</div>
                      <div class="h-diff-add">+ body[data-codex-dream="active"] { isolation: isolate; }</div>
                      <div class="h-diff-add">+ body[data-codex-dream="active"]::before { z-index: -1; }</div>
                    </div>
                    <div class="h-term-pane" data-codex-xterm="true" id="test-xterm-pane">
                      <div class="xterm">
                        <div style="color:var(--syntax2);">$ node scripts/test-unit.mjs</div>
                        <div>[PASS] All 37 --color-token-* verified</div>
                        <div>[PASS] Zero CSP violations · Zero daemon</div>
                        <div style="color:var(--syntax3);">Unit test summary: 16 passed, 0 failed.</div>
                      </div>
                    </div>
                  </div>
                </div>
              </section>
            </div>
          </main>
        </div>

        <!-- Inactive React <Activity mode="hidden"> cached Settings route (must NEVER stick solid veil onto Home/Thread!) -->
        <div id="test-inactive-settings-activity" class="contents" data-app-shell-active-page="false">
          <div data-settings-panel="true" style="display: none !important;">Cached Inactive Settings</div>
        </div>
      </div>
    </div>

    <!-- PROTECTED DIALOG & DROPDOWN OVERLAYS -->
    <div id="test-dialog-backdrop" class="codex-dialog-overlay h-dialog-backdrop hidden">
      <div id="test-dialog" class="codex-dialog h-dialog-box" role="dialog" aria-modal="true">
        <h2 class="heading-dialog" style="margin:0 0 8px;font-size:18px;">Codex 设置与模型配置</h2>
        <p style="margin:0 0 14px;font-size:13px;color:var(--color-token-text-secondary);">弹窗必须严格保持居中与高不透明度，不被壁纸穿透或错位。</p>
        <div style="display:flex;justify-content:flex-end;gap:8px;">
          <button class="h-send-btn">确认保存</button>
        </div>
      </div>
    </div>

    <div id="test-dropdown" class="h-dropdown-menu bg-token-dropdown-background hidden" data-menu-overlay-surface="true" role="menu">
      <div class="h-dropdown-item">切换工作区</div>
      <div class="h-dropdown-item">打开终端面板</div>
      <div class="h-dropdown-item">查看 Diff 变更</div>
    </div>
  </div>

  <script>
    window.__HOST_ESC_COUNT__ = 0;
    window.__CSP_VIOLATIONS__ = [];
    window.__PAGE_ERRORS__ = [];
    window.addEventListener('error', (ev) => {
      window.__PAGE_ERRORS__.push(ev.message || String(ev.error || 'error'));
    });
    window.addEventListener('unhandledrejection', (ev) => {
      window.__PAGE_ERRORS__.push(String(ev.reason?.message || ev.reason || 'unhandledrejection'));
    });
    window.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') window.__HOST_ESC_COUNT__ += 1;
    });
    document.addEventListener('securitypolicyviolation', (ev) => {
      window.__CSP_VIOLATIONS__.push({
        violatedDirective: ev.violatedDirective,
        blockedURI: ev.blockedURI,
      });
    });
    window.__SET_HARNESS_VIEW__ = (view) => {
      document.getElementById('view-home').classList.toggle('hidden', view !== 'home');
      document.getElementById('view-thread').classList.toggle('hidden', view !== 'thread');
    };
    window.__SET_OVERLAYS__ = (open) => {
      document.getElementById('test-dialog-backdrop').classList.toggle('hidden', !open);
      document.getElementById('test-dropdown').classList.toggle('hidden', !open);
    };
  </script>
</body>
</html>`;
}

function parseRgbaAlpha(colorStr) {
  if (!colorStr || colorStr === 'transparent') return 0;
  const m = colorStr.match(/rgba?\(([^)]+)\)/i);
  if (!m) return 1;
  const parts = m[1].split(/[\s,/]+/).filter(Boolean);
  if (parts.length >= 4) return parseFloat(parts[3]);
  return 1;
}

async function waitForCondition(fn, timeoutMs = 15000, stepMs = 200) {
  const deadline = Date.now() + timeoutMs;
  let lastVal;
  while (Date.now() < deadline) {
    lastVal = await fn();
    if (lastVal) return lastVal;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return lastVal;
}

async function runPartAChromiumHarness() {
  console.log('\n=== Part A: Real webview.asar CSS + Real CDP Controller E2E in Headless Chrome ===');
  assert.ok(fs.existsSync(CHROME_EXE), `Chrome not found at ${CHROME_EXE}`);

  const asarPath = findCodexWebviewAsar();
  const reader = openAsarReader(asarPath);
  const allCss = reader.listCssFiles();
  let mainCss = '';
  let shellCss = '';
  let xtermCss = '';
  for (const rel of allCss) {
    const content = reader.readFile(rel);
    if (!content) continue;
    if (!mainCss && content.includes('--color-token-bg-primary') && content.includes('.bg-surface')) {
      mainCss = content;
    } else if (!shellCss && content.includes('.app-shell-left-panel')) {
      shellCss = content;
    } else if (!xtermCss && content.includes('.xterm-viewport')) {
      xtermCss = content;
    }
  }
  reader.close();
  assert.ok(mainCss && shellCss && xtermCss, `Failed dynamically reading real Codex CSS from webview.asar (scanned ${allCss.length} files)`);

  const isoRoot = createIsolatedThemeRoot();
  const chromeProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-e2e-chrome-'));
  const html = buildHarnessHtml();

  const srv = http.createServer((req, res) => {
    if (req.url === '/codex-main.css') {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
      res.end(mainCss);
      return;
    }
    if (req.url === '/codex-shell.css') {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
      res.end(shellCss);
      return;
    }
    if (req.url === '/codex-xterm.css') {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
      res.end(xtermCss);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const httpPort = srv.address().port;
  const cdpPort = await chooseFreeLoopbackPort(19420);

  const chrome = spawn(
    CHROME_EXE,
    [
      '--headless=new',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${chromeProfile}`,
      '--window-size=1440,900',
      '--force-device-scale-factor=1',
      '--disable-gpu-sandbox',
      '--no-first-run',
      '--no-default-browser-check',
      `http://127.0.0.1:${httpPort}/index.html`,
    ],
    { stdio: 'ignore' },
  );

  let controller = null;
  try {
    // Wait for Chrome CDP
    const ready = await waitForCondition(async () => {
      try {
        const ver = await httpGetJson(`http://127.0.0.1:${cdpPort}/json/version`, 800);
        return Boolean(ver?.webSocketDebuggerUrl);
      } catch {
        return false;
      }
    }, 15000);
    assert.ok(ready, 'Headless Chrome CDP did not become ready');

    // Connect our REAL CDP controller!
    controller = createCdpController({
      themeRoot: isoRoot,
      cdpPort,
      allowTestUrls: true,
      logger: { log: () => {}, warn: () => {}, error: (...a) => console.error(...a) },
    });
    const info = await controller.connect();
    assert.ok(info.attachedCount >= 1, 'Controller should attach to harness page');
    const target = controller.getAttachedTargets()[0];
    const sid = target.sessionId;

    const evalPage = async (expression, awaitPromise = false) => {
      const r = await controller.cdpSend(
        'Runtime.evaluate',
        { expression, returnByValue: true, awaitPromise },
        sid,
      );
      if (r.exceptionDetails) {
        throw new Error(`Page eval error: ${JSON.stringify(r.exceptionDetails)}`);
      }
      return r.result?.value;
    };

    const shot = async (name) => {
      await new Promise((r) => setTimeout(r, 260));
      const { data } = await controller.cdpSend('Page.captureScreenshot', { format: 'png' }, sid);
      const outPath = path.join(OUT_DIR, name);
      fs.writeFileSync(outPath, Buffer.from(data, 'base64'));
      console.log(`  [SHOT] ${name}`);
    };

    // Wait for wallpaper Blob URL to finish loading
    const wallReady = await waitForCondition(
      () =>
        evalPage(`(() => {
          const v = document.documentElement.style.getPropertyValue('--dream-wallpaper');
          return v && v.includes('blob:') ? v : null;
        })()`),
      10000,
    );
    assert.ok(wallReady && wallReady.includes('blob:'), `Wallpaper Blob URL did not load: ${wallReady}`);
    // Let 140ms sidebar background-color transition settle before reading computed colors
    await new Promise((r) => setTimeout(r, 220));

    // 1. Verify Home Showcase State + Layering + Zero CSP violations
    const homeMetrics = await evalPage(`(() => {
      const bodyCs = getComputedStyle(document.body);
      const beforeCs = getComputedStyle(document.body, '::before');
      const frameCs = getComputedStyle(document.querySelector('[data-app-shell-frame]'));
      const backingCs = getComputedStyle(document.querySelector('[data-app-shell-surface-backing]'));
      const sideCs = getComputedStyle(document.querySelector('.app-shell-left-panel'));
      const selRowCs = getComputedStyle(document.getElementById('test-sel-thread-row'));
      const selInnerBtnCs = getComputedStyle(document.getElementById('test-sel-thread-inner-btn'));
      return {
        dreamAttr: document.documentElement.getAttribute('data-codex-dream'),
        modeAttr: document.documentElement.getAttribute('data-codex-dream-mode'),
        isolation: bodyCs.isolation,
        beforeZ: beforeCs.zIndex,
        beforeBgImg: beforeCs.backgroundImage,
        frameBg: frameCs.backgroundColor,
        backingBgImg: backingCs.backgroundImage,
        sidebarBgImg: sideCs.backgroundImage,
        selRowBg: selRowCs.backgroundColor,
        selInnerBtnBg: selInnerBtnCs.backgroundColor,
        selInnerBtnShadow: selInnerBtnCs.boxShadow,
        cspViolations: window.__CSP_VIOLATIONS__,
        hasStudioHost: Boolean(document.getElementById('codex-dream-studio-host')),
      };
    })()`);
    assert.equal(homeMetrics.dreamAttr, 'active');
    assert.equal(homeMetrics.modeAttr, 'dark');
    assert.equal(homeMetrics.isolation, 'isolate');
    assert.equal(homeMetrics.beforeZ, '-1');
    assert.ok(homeMetrics.beforeBgImg.includes('blob:'), '::before must render Blob wallpaper');
    assert.equal(parseRgbaAlpha(homeMetrics.frameBg), 0, 'AppShell frame should be transparent');
    assert.ok(homeMetrics.backingBgImg.includes('radial-gradient'), 'Home state should apply radial+linear showcase scrim');
    assert.ok(homeMetrics.sidebarBgImg.includes('linear-gradient'), 'Sidebar should render unified gradient');
    assert.ok(parseRgbaAlpha(homeMetrics.selRowBg) > 0.08 && parseRgbaAlpha(homeMetrics.selRowBg) < 0.25, `Outer selected row should have subtle accent pill: ${homeMetrics.selRowBg}`);
    assert.equal(parseRgbaAlpha(homeMetrics.selInnerBtnBg), 0, `Nested inner <button aria-current="page"> MUST NOT double-paint square background: ${homeMetrics.selInnerBtnBg}`);
    assert.equal(homeMetrics.selInnerBtnShadow, 'none', `Nested inner <button aria-current="page"> MUST NOT double-paint square border shadow: ${homeMetrics.selInnerBtnShadow}`);
    assert.equal(homeMetrics.cspViolations.length, 0, `Unexpected CSP violations: ${JSON.stringify(homeMetrics.cspViolations)}`);
    assert.equal(homeMetrics.hasStudioHost, true);
    // Verify active Settings beats Home even when both exist, and returning to inactive <Activity> restores Home radial scrim!
    const settingsPrecedence = await evalPage(`(() => {
      const act = document.getElementById('test-inactive-settings-activity');
      const panel = act.querySelector('[data-settings-panel]');
      act.setAttribute('data-app-shell-active-page', 'true');
      panel.style.display = 'block';
      const activeSettingsImg = getComputedStyle(document.querySelector('[data-app-shell-surface-backing]')).backgroundImage;
      const activeSettingsBg = getComputedStyle(document.querySelector('[data-app-shell-surface-backing]')).backgroundColor;
      act.setAttribute('data-app-shell-active-page', 'false');
      panel.style.setProperty('display', 'none', 'important');
      const restoredHomeImg = getComputedStyle(document.querySelector('[data-app-shell-surface-backing]')).backgroundImage;
      return { activeSettingsImg, activeSettingsBg, restoredHomeImg };
    })()`);
    assert.equal(settingsPrecedence.activeSettingsImg, 'none', `Active Settings panel must override Home radial scrim: ${settingsPrecedence.activeSettingsImg}`);
    assert.ok(parseRgbaAlpha(settingsPrecedence.activeSettingsBg) >= 0.78, `Active Settings panel must apply calm high-opacity veil: ${settingsPrecedence.activeSettingsBg}`);
    assert.ok(settingsPrecedence.restoredHomeImg.includes('radial-gradient'), `Inactive <Activity> Settings panel must NOT stick solid veil onto Home: ${settingsPrecedence.restoredHomeImg}`);
    await shot('verify-1-home-dark.png');
    console.log('  [PASS] 1. Home dark showcase + <Activity> Settings non-stickiness + Blob wallpaper + isolation + zero CSP violations');

    // 2. Active Thread + Main Surface Translucent Fix + Header/Fade + Sticky + Bubble + Alert + Diff + Xterm
    await evalPage(`window.__SET_HARNESS_VIEW__('thread')`);
    const threadMetrics = await evalPage(`(() => {
      const mainCs = getComputedStyle(document.getElementById('test-main-surface'));
      const backingCs = getComputedStyle(document.querySelector('[data-app-shell-surface-backing]'));
      const toolbarCs = getComputedStyle(document.getElementById('test-right-toolbar'));
      const fadeCs = getComputedStyle(document.getElementById('test-content-fade'));
      const stickyBefore = getComputedStyle(document.getElementById('test-sticky-hdr'), '::before');
      const alertCs = getComputedStyle(document.getElementById('test-alert-banner'));
      const bubbleCs = getComputedStyle(document.getElementById('test-user-bubble'));
      const composerCs = getComputedStyle(document.getElementById('test-real-composer-surface'));
      const footerCurtainBef = getComputedStyle(document.getElementById('test-footer-curtain'), '::before');
      const footerCurtainAft = getComputedStyle(document.getElementById('test-footer-curtain'), '::after');
      const fencedInnerCodeCs = getComputedStyle(document.getElementById('test-fenced-code-inner'));
      const rightPanelCs = getComputedStyle(document.getElementById('test-right-panel-wrap'));
      const diffCs = getComputedStyle(document.getElementById('test-diff-pane'));
      const termCs = getComputedStyle(document.getElementById('test-xterm-pane'));
      const preCs = getComputedStyle(document.querySelector('#view-thread pre'));
      return {
        mainBg: mainCs.backgroundColor,
        mainBgImg: mainCs.backgroundImage,
        backingBgImg: backingCs.backgroundImage,
        toolbarBgImg: toolbarCs.backgroundImage,
        fadeBgImg: fadeCs.backgroundImage,
        stickyBeforeBg: stickyBefore.backgroundColor,
        stickyBeforeBlur: stickyBefore.backdropFilter,
        alertBackdrop: alertCs.backdropFilter,
        bubbleBg: bubbleCs.backgroundColor,
        composerBg: composerCs.backgroundColor,
        composerBackdrop: composerCs.backdropFilter,
        footerCurtainBefBg: footerCurtainBef.backgroundColor,
        footerCurtainBefImg: footerCurtainBef.backgroundImage,
        footerCurtainAftBg: footerCurtainAft.backgroundColor,
        fencedInnerCodeBg: fencedInnerCodeCs.backgroundColor,
        rightPanelBg: rightPanelCs.backgroundColor,
        diffBg: diffCs.backgroundColor,
        termBg: termCs.backgroundColor,
        preBg: preCs.backgroundColor,
      };
    })()`);
    assert.equal(parseRgbaAlpha(threadMetrics.mainBg), 0, `<main data-app-shell-main-surface> MUST be transparent to reveal scrim, got ${threadMetrics.mainBg}`);
    assert.equal(threadMetrics.mainBgImg, 'none', '<main data-app-shell-main-surface> must not paint opaque image');
    assert.equal(parseRgbaAlpha(threadMetrics.rightPanelBg), 0, `Right split panel wrapper MUST be transparent to reveal scrim, got ${threadMetrics.rightPanelBg}`);
    assert.equal(parseRgbaAlpha(threadMetrics.footerCurtainBefBg), 0, `Footer curtain ::before bg must be transparent, got ${threadMetrics.footerCurtainBefBg}`);
    assert.equal(threadMetrics.footerCurtainBefImg, 'none', `Footer curtain ::before gradient must be cleared, got ${threadMetrics.footerCurtainBefImg}`);
    assert.equal(parseRgbaAlpha(threadMetrics.footerCurtainAftBg), 0, `Footer curtain ::after solid bar must be transparent, got ${threadMetrics.footerCurtainAftBg}`);
    assert.equal(parseRgbaAlpha(threadMetrics.fencedInnerCodeBg), 0, `Multi-line [data-code-block] inner <code> must NOT get inline-code pill tint, got ${threadMetrics.fencedInnerCodeBg}`);
    assert.ok(
      threadMetrics.backingBgImg.includes('linear-gradient') && !threadMetrics.backingBgImg.includes('radial-gradient'),
      'Thread view should switch cleanly from Home radial scrim to directional reading veil',
    );
    assert.equal(threadMetrics.toolbarBgImg, 'none', 'Inner header toolbar must not double-stack gradient');
    assert.equal(threadMetrics.fadeBgImg, 'none', '[data-app-shell-fade] must not paint opaque band');
    assert.ok(threadMetrics.stickyBeforeBlur.includes('blur('), `Sticky header ::before must use frosted blur: ${threadMetrics.stickyBeforeBlur}`);
    assert.ok(parseRgbaAlpha(threadMetrics.stickyBeforeBg) < 0.96, `Sticky header ::before must stay translucent: ${threadMetrics.stickyBeforeBg}`);
    assert.ok(threadMetrics.alertBackdrop.includes('blur('), `Alert banner should harmonize with frosted blur: ${threadMetrics.alertBackdrop}`);
    assert.ok(!threadMetrics.bubbleBg.includes('23, 62, 118'), `User bubble must be harmonized to preset, not hardcoded blue: ${threadMetrics.bubbleBg}`);
    assert.ok(threadMetrics.composerBackdrop.includes('blur('), 'Composer [data-composer-surface-variant] should apply frosted blur');
    assert.ok(parseRgbaAlpha(threadMetrics.composerBg) >= 0.45 && parseRgbaAlpha(threadMetrics.composerBg) <= 0.70, `Composer should use airy frosted glass alpha (~0.58), got ${threadMetrics.composerBg}`);
    assert.ok(parseRgbaAlpha(threadMetrics.diffBg) >= 0.88, `Diff pane must stay opaque/legible: ${threadMetrics.diffBg}`);
    assert.ok(parseRgbaAlpha(threadMetrics.termBg) >= 0.88, `Terminal must stay opaque/legible: ${threadMetrics.termBg}`);
    assert.ok(parseRgbaAlpha(threadMetrics.preBg) >= 0.85, `Code block must stay opaque/legible: ${threadMetrics.preBg}`);
    await shot('verify-2-thread-diff-terminal.png');
    console.log('  [PASS] 2. Translucent <main> right pane + reading veil + sticky/alert/bubble + diff/terminal/code readability');

    // 3. Dialog centering, Dropdown menu protection & inline [data-menu-overlay-surface] non-pollution
    await evalPage(`window.__SET_OVERLAYS__(true)`);
    const themedDialog = await evalPage(`(() => {
      const dlg = document.getElementById('test-dialog');
      const dd = document.getElementById('test-dropdown');
      const inlineGrp = document.getElementById('test-inline-control-group');
      const leftPanel = document.querySelector('.app-shell-left-panel');
      const r = dlg.getBoundingClientRect();
      return {
        cx: r.left + r.width / 2,
        cy: r.top + r.height / 2,
        vw: window.innerWidth,
        vh: window.innerHeight,
        w: r.width,
        h: r.height,
        dlgBg: getComputedStyle(dlg).backgroundColor,
        ddBg: getComputedStyle(dd).backgroundColor,
        inlineGrpBg: getComputedStyle(inlineGrp).backgroundColor,
        leftPanelAfterContent: getComputedStyle(leftPanel, '::after').content,
      };
    })()`);
    assert.ok(Math.abs(themedDialog.cx - themedDialog.vw / 2) <= 2, `Dialog X off-center: ${themedDialog.cx} vs ${themedDialog.vw / 2}`);
    assert.ok(Math.abs(themedDialog.cy - themedDialog.vh / 2) <= 2, `Dialog Y off-center: ${themedDialog.cy} vs ${themedDialog.vh / 2}`);
    assert.ok(parseRgbaAlpha(themedDialog.dlgBg) >= 0.94, `Dialog must stay high-opacity: ${themedDialog.dlgBg}`);
    assert.ok(parseRgbaAlpha(themedDialog.ddBg) >= 0.94, `Dropdown must stay high-opacity: ${themedDialog.ddBg}`);
    assert.equal(parseRgbaAlpha(themedDialog.inlineGrpBg), 0, `Inline [data-control-group][data-menu-overlay-surface] MUST stay transparent, got ${themedDialog.inlineGrpBg}`);
    assert.equal(themedDialog.leftPanelAfterContent, 'none', '.app-shell-left-panel::after must be suppressed to avoid edge overlap');
    await shot('verify-3-dialog-menu-protection.png');
    await evalPage(`window.__SET_OVERLAYS__(false)`);
    console.log('  [PASS] 3. Dialog exact centering (<=2px), menu protection & inline control-group non-pollution');

    // 4. Dream Studio Shadow DOM: Alt+T open, 60fps slider + 2D focal pad, Esc non-propagation!
    await evalPage(`window.dispatchEvent(new KeyboardEvent('keydown', { altKey: true, code: 'KeyT', key: 't', bubbles: true, cancelable: true }))`);
    const drawerOpened = await evalPage(`(() => {
      const s = document.getElementById('codex-dream-studio-host').shadowRoot;
      return {
        open: s.querySelector('.drawer').classList.contains('open'),
        presetCount: s.querySelectorAll('.preset-card').length,
      };
    })()`);
    assert.equal(drawerOpened.open, true, 'Alt+T should open Dream Studio drawer');
    const expectedPresetCount = fs
      .readdirSync(path.join(isoRoot, 'presets'), { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(isoRoot, 'presets', d.name, 'theme.json'))).length;
    assert.ok(expectedPresetCount >= 1, 'At least 1 preset must exist');
    assert.equal(drawerOpened.presetCount, expectedPresetCount, `Should display all ${expectedPresetCount} installed presets`);

    // Live slider adjustment (chatScrim -> 74%) & focal pad click
    await evalPage(`(() => {
      const s = document.getElementById('codex-dream-studio-host').shadowRoot;
      const slider = s.querySelector('input[data-slider="chatScrim"]');
      slider.value = '74';
      slider.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    const liveScrim = await evalPage(`document.documentElement.style.getPropertyValue('--dream-chat-scrim')`);
    assert.equal(liveScrim, '0.74', 'Slider must update --dream-chat-scrim immediately at 60fps');
    await shot('verify-4-studio-tune.png');

    // Verify real Esc key closes drawer WITHOUT leaking to host window
    await controller.cdpSend(
      'Input.dispatchKeyEvent',
      { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 },
      sid,
    );
    await controller.cdpSend(
      'Input.dispatchKeyEvent',
      { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 },
      sid,
    );
    const afterEsc = await evalPage(`({
      open: document.getElementById('codex-dream-studio-host').shadowRoot.querySelector('.drawer').classList.contains('open'),
      hostEscCount: window.__HOST_ESC_COUNT__,
    })`);
    assert.equal(afterEsc.open, false, 'Esc should close Dream Studio drawer');
    assert.equal(afterEsc.hostEscCount, 0, 'Esc MUST NOT leak to host Codex app');
    console.log('  [PASS] 4. Alt+T drawer + 60fps live slider + Esc strict non-propagation');

    // 5. Gallery tab: Chinese dedup artworks, .thumbs/ hydration, IME-safe search, one-click auto-create & delete via RPC!
    await evalPage(`window.__CODEX_DREAM_STUDIO__.open()`);
    await evalPage(`document.getElementById('codex-dream-studio-host').shadowRoot.querySelector('[data-act="tab-gallery"]').click()`);
    const galLoaded = await waitForCondition(
      () =>
        evalPage(`(() => {
          const s = document.getElementById('codex-dream-studio-host').shadowRoot;
          const cards = s.querySelectorAll('.gallery-card');
          const loadedImgs = [...s.querySelectorAll('.gallery-card img')].filter(i => i.complete && i.naturalWidth > 0);
          return cards.length >= 20 && loadedImgs.length >= 4 ? { cards: cards.length, loadedImgs: loadedImgs.length } : null;
        })()`),
      15000,
    );
    assert.ok(galLoaded, 'Gallery cards and .thumbs/ images should hydrate');

    // Verify gallery folder toolbar & folder chips render cleanly
    const galChrome = await evalPage(`(() => {
      const s = document.getElementById('codex-dream-studio-host').shadowRoot;
      return {
        hasAddBtn: Boolean(s.querySelector('[data-act="add-gallery-root"]')),
        hasImportBtn: Boolean(s.querySelector('[data-act="import-file"]')),
        folderChips: s.querySelectorAll('[data-role="gallery-folder-chips"] .folder-chip').length,
        hasAllDirPill: [...s.querySelectorAll('.filter-pill')].some(el => el.textContent.includes('全部目录')),
      };
    })()`);
    assert.equal(galChrome.hasAddBtn, true, 'Gallery tab must expose + 添加壁纸文件夹 button');
    assert.equal(galChrome.hasImportBtn, true, 'Gallery tab must expose 导入单张图 button');
    assert.ok(galChrome.folderChips >= 1, 'Configured galleryRoots must render removable folder chips');
    assert.equal(galChrome.hasAllDirPill, true, 'Generic 全部目录 filter pill must be rendered');

    // Exercise filteredGallery.length === 0 branch (must NEVER throw or freeze drawer!)
    const noMatchRes = await evalPage(`(() => {
      const s = document.getElementById('codex-dream-studio-host').shadowRoot;
      const inp = s.querySelector('[data-role="gallery-search"]');
      inp.focus();
      inp.value = '___no_such_artwork_999___';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      const emptyText = s.querySelector('[data-role="gallery-results"]')?.textContent || '';
      return {
        stillFocused: s.activeElement === inp,
        cardCount: s.querySelectorAll('.gallery-card').length,
        hasEmptyMsg: emptyText.includes('未匹配到相关作品'),
        pageErrors: window.__PAGE_ERRORS__.slice(),
      };
    })()`);
    assert.equal(noMatchRes.stillFocused, true, 'Empty-match search must preserve input focus');
    assert.equal(noMatchRes.cardCount, 0, 'Non-matching query must yield 0 cards');
    assert.equal(noMatchRes.hasEmptyMsg, true, 'Empty-match search must render clean empty hint');
    assert.deepEqual(noMatchRes.pageErrors, [], `Zero page errors allowed on empty gallery state, got: ${JSON.stringify(noMatchRes.pageErrors)}`);

    // Search Chinese keyword '龙娘' while preserving focus on search input
    const searchRes = await evalPage(`(() => {
      const s = document.getElementById('codex-dream-studio-host').shadowRoot;
      const inp = s.querySelector('[data-role="gallery-search"]');
      inp.focus();
      inp.value = '龙娘';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      return {
        stillFocused: s.activeElement === inp,
        matchedCards: s.querySelectorAll('.gallery-card').length,
      };
    })()`);
    assert.equal(searchRes.stillFocused, true, 'Gallery search must NEVER nuke input focus');
    assert.ok(searchRes.matchedCards >= 3, `Expected >=3 龙娘 artworks, got ${searchRes.matchedCards}`);
    await shot('verify-5-studio-gallery.png');

    // Pick first matched gallery item and run one-click auto-palette preset creation via real CDP RPC!
    await evalPage(`(() => {
      const s = document.getElementById('codex-dream-studio-host').shadowRoot;
      s.querySelector('.gallery-card').click();
    })()`);
    await evalPage(`(() => {
      const s = document.getElementById('codex-dream-studio-host').shadowRoot;
      const nameInp = s.querySelector('[data-role="create-name"]');
      nameInp.value = 'E2E 自动取色验证主题';
      nameInp.dispatchEvent(new Event('input', { bubbles: true }));
      s.querySelector('[data-act="confirm-create"]').click();
    })()`);
    const createdPresetId = await waitForCondition(
      () =>
        evalPage(`(() => {
          const st = window.__CODEX_DREAM_STUDIO__.getState();
          const s = document.getElementById('codex-dream-studio-host').shadowRoot;
          const found = st.presets.find(p => p.name === 'E2E 自动取色验证主题');
          if (!found || st.activeId !== found.id || st.tab !== 'tune') return null;
          return s.querySelector('.preset-del[data-id="' + found.id + '"]') ? found.id : null;
        })()`),
      25000,
    );
    assert.ok(createdPresetId, 'One-click gallery auto-palette preset creation via RPC should succeed');
    // Cleanly delete the temporary test preset via RPC
    const clickedDel = await evalPage(`(() => {
      const s = document.getElementById('codex-dream-studio-host').shadowRoot;
      const delBtn = s.querySelector('.preset-del[data-id="${createdPresetId}"]');
      if (!delBtn) return false;
      delBtn.click();
      return true;
    })()`);
    assert.equal(clickedDel, true, 'Delete button for newly created preset must exist');
    const deletedOk = await waitForCondition(
      () => evalPage(`!window.__CODEX_DREAM_STUDIO__.getState().presets.some(p => p.id === ${JSON.stringify(createdPresetId)})`),
      10000,
    );
    assert.ok(deletedOk, 'Deleting preset via RPC should remove it cleanly');
    console.log('  [PASS] 5. Shared gallery + .thumbs/ hydration + focus-safe Chinese search + RPC create/delete preset');

    // 6. Switch to Light Mode Preset (deepseek-morning-tide-light) & verify Studio drawer contrast!
    await evalPage(`(() => {
      const s = document.getElementById('codex-dream-studio-host').shadowRoot;
      s.querySelector('.preset-card[data-id="deepseek-morning-tide-light"]').click();
    })()`);
    const lightReady = await waitForCondition(
      () =>
        evalPage(`(() => {
          const h = document.documentElement;
          const host = document.getElementById('codex-dream-studio-host');
          const s = host.shadowRoot;
          const activeTabColor = getComputedStyle(s.querySelector('.tab-btn.active')).color;
          return h.getAttribute('data-theme') === 'light' &&
            h.getAttribute('data-codex-dream-mode') === 'light' &&
            window.__CODEX_DREAM_STUDIO__.getState().activeId === 'deepseek-morning-tide-light'
            ? {
                colorScheme: getComputedStyle(h).colorScheme,
                bgTok: getComputedStyle(h).getPropertyValue('--color-token-bg-primary').trim(),
                fgTok: getComputedStyle(h).getPropertyValue('--color-token-foreground').trim(),
                accentSoftVar: host.style.getPropertyValue('--st-accent-soft').trim(),
                activeTabColor,
              }
            : null;
        })()`),
      10000,
    );
    assert.ok(lightReady && lightReady.colorScheme === 'light', 'Light preset must sync data-theme=light and color-scheme=light');
    assert.ok(lightReady.accentSoftVar.includes('color-mix('), `Light preset drawer accent-soft should be lightened for dark drawer contrast: ${lightReady.accentSoftVar}`);
    await shot('verify-6b-light-studio-drawer.png');
    await evalPage(`window.__CODEX_DREAM_STUDIO__.close()`);
    await evalPage(`window.__SET_HARNESS_VIEW__('home')`);
    await shot('verify-6-light-preset.png');
    console.log('  [PASS] 6. Light mode preset syncs data-theme=light, color-scheme=light, and readable drawer contrast');

    // 7. Alt+P Peek Pure Artwork Mode + Esc return
    await evalPage(`window.dispatchEvent(new KeyboardEvent('keydown', { altKey: true, code: 'KeyP', key: 'p', bubbles: true, cancelable: true }))`);
    await new Promise((r) => setTimeout(r, 320));
    const peekCheck = await evalPage(`({
      peekAttr: document.body.getAttribute('data-codex-dream-peek'),
      rootOpacity: getComputedStyle(document.getElementById('root')).opacity,
      beforeFilter: getComputedStyle(document.body, '::before').filter,
      pillVisible: !document.getElementById('codex-dream-studio-host').shadowRoot.querySelector('.peek-pill').classList.contains('hidden'),
    })`);
    assert.equal(peekCheck.peekAttr, 'true');
    assert.equal(peekCheck.rootOpacity, '0');
    assert.ok(peekCheck.beforeFilter.includes('brightness(1)'));
    assert.equal(peekCheck.pillVisible, true);
    await shot('verify-7-peek.png');
    await controller.cdpSend(
      'Input.dispatchKeyEvent',
      { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 },
      sid,
    );
    await controller.cdpSend(
      'Input.dispatchKeyEvent',
      { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 },
      sid,
    );
    const afterPeekEsc = await evalPage(`({
      peekAttr: document.body.getAttribute('data-codex-dream-peek'),
      hostEscCount: window.__HOST_ESC_COUNT__,
    })`);
    assert.equal(afterPeekEsc.peekAttr, null);
    assert.equal(afterPeekEsc.hostEscCount, 0, 'Esc exiting Peek must NOT leak to host');
    console.log('  [PASS] 7. Alt+P Peek mode hides UI, restores vivid artwork, Esc exits non-leaking');

    // 8. Accessibility: Reduced Transparency & Reduced Motion
    await evalPage(`window.__SET_HARNESS_VIEW__('thread')`);
    await controller.cdpSend(
      'Emulation.setEmulatedMedia',
      {
        features: [
          { name: 'prefers-reduced-transparency', value: 'reduce' },
          { name: 'prefers-reduced-motion', value: 'reduce' },
        ],
      },
      sid,
    );
    const a11yCheck = await evalPage(`({
      composerBackdrop: getComputedStyle(document.getElementById('test-real-composer-surface')).backdropFilter,
      rightPanelBg: getComputedStyle(document.getElementById('test-right-panel-wrap')).backgroundColor,
      backingBgImg: getComputedStyle(document.querySelector('[data-app-shell-surface-backing]')).backgroundImage,
      beforeTransDur: getComputedStyle(document.body, '::before').transitionDuration,
    })`);
    assert.equal(a11yCheck.composerBackdrop, 'none', 'reduced-transparency must disable backdrop-filter');
    assert.ok(parseRgbaAlpha(a11yCheck.rightPanelBg) >= 0.99, `reduced-transparency must restore opaque right panel, got ${a11yCheck.rightPanelBg}`);
    assert.equal(a11yCheck.backingBgImg, 'none', 'reduced-transparency must switch backing to solid');
    assert.equal(a11yCheck.beforeTransDur, '0s', 'reduced-motion must disable transitions');
    await controller.cdpSend('Emulation.setEmulatedMedia', { features: [] }, sid);
    console.log('  [PASS] 8. prefers-reduced-transparency & prefers-reduced-motion verified');

    // 9. Host theme mutation guard + Master Toggle OFF -> 100% clean revert (zero class leak!)
    // Simulate host Codex updating data-theme="dark" while Dream Light preset is active;
    // MutationObserver must re-enforce light now AND remember dark without leaking class="light" on revert!
    await evalPage(`document.documentElement.setAttribute('data-theme', 'dark')`);
    await new Promise((r) => setTimeout(r, 120));
    const reEnforced = await evalPage(`document.documentElement.getAttribute('data-theme')`);
    assert.equal(reEnforced, 'light', 'Observer must re-enforce active Light preset against host drift');

    await evalPage(`window.__CODEX_DREAM_STUDIO__.open()`);
    await evalPage(`document.getElementById('codex-dream-studio-host').shadowRoot.querySelector('[data-act="toggle-enabled"]').click()`);
    const reverted = await waitForCondition(
      () =>
        evalPage(`(() => {
          const h = document.documentElement;
          return !h.hasAttribute('data-codex-dream') &&
            h.getAttribute('data-theme') === 'dark' &&
            !h.classList.contains('light') &&
            h.style.getPropertyValue('--dream-wallpaper') === '' &&
            h.style.getPropertyValue('--dream-chat-scrim') === '' &&
            window.__CODEX_DREAM_STUDIO__.getState().hasWallpaperBlob === false
            ? true
            : false;
        })()`),
      8000,
    );
    assert.equal(reverted, true, 'Master toggle OFF must cleanly restore original data-theme without leaking class="light"');

    // 9b. Page.reload() + New Window Target (Tray Close -> Reopen simulation) auto re-injection!
    await evalPage(`document.getElementById('codex-dream-studio-host').shadowRoot.querySelector('[data-act="toggle-enabled"]').click()`);
    await waitForCondition(() => evalPage(`document.documentElement.getAttribute('data-codex-dream') === 'active'`), 8000);
    await controller.cdpSend('Page.reload', { ignoreCache: true }, sid);
    const afterReload = await waitForCondition(
      () =>
        evalPage(`(() => {
          const active = document.documentElement.getAttribute('data-codex-dream') === 'active';
          const wall = document.documentElement.style.getPropertyValue('--dream-wallpaper');
          const host = Boolean(document.getElementById('codex-dream-studio-host'));
          return active && wall.includes('blob:') && host ? { active, wall, host } : null;
        })()`),
      10000,
    );
    assert.ok(afterReload, 'CDP controller must auto re-inject CSS + Blob wallpaper + Studio UI after Page.reload()');

    // Simulate tray-close -> reopen by creating a brand new page target on the same browser
    const { targetId: newTid } = await controller.cdpSend('Target.createTarget', {
      url: `http://127.0.0.1:${httpPort}/index.html?reopened=1`,
    });
    const newTargetAttached = await waitForCondition(
      () => controller.getAttachedTargets().find((t) => t.targetId === newTid && t.sessionId),
      10000,
    );
    assert.ok(newTargetAttached, 'Controller must auto-attach to newly reopened window target');
    const newTargetThemed = await waitForCondition(async () => {
      try {
        const r = await controller.cdpSend(
          'Runtime.evaluate',
          {
            returnByValue: true,
            expression: `Boolean(document.documentElement.getAttribute('data-codex-dream') === 'active' && document.documentElement.style.getPropertyValue('--dream-wallpaper').includes('blob:') && document.getElementById('codex-dream-studio-host'))`,
          },
          newTargetAttached.sessionId,
        );
        return Boolean(r?.result?.value);
      } catch {
        return false;
      }
    }, 10000);
    assert.equal(newTargetThemed, true, 'Reopened window target must receive full theme + Blob wallpaper + Dream Studio');
    await controller.cdpSend('Target.closeTarget', { targetId: newTid });
    console.log('  [PASS] 9b. Page.reload() & new-window reopen (tray simulation) auto re-inject cleanly');

    const finalCspCount = await evalPage(`window.__CSP_VIOLATIONS__.length`);
    const finalPageErrors = await evalPage(`window.__PAGE_ERRORS__.slice()`);
    assert.equal(finalCspCount, 0, 'Total CSP violations across entire Part A session must be 0');
    assert.deepEqual(finalPageErrors, [], `Total uncaught JS errors across Part A must be 0, got: ${JSON.stringify(finalPageErrors)}`);
    console.log('  [PASS] 9. Host drift guard + Master toggle OFF cleanly reverts data-theme, classes, vars & Blob URL (0 CSP violations, 0 JS errors)');
  } finally {
    if (controller) controller.close();
    srv.close();
    try {
      execFileSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {}
    await new Promise((r) => setTimeout(r, 700));
    try {
      fs.rmSync(chromeProfile, { recursive: true, force: true });
    } catch {}
    try {
      fs.rmSync(isoRoot, { recursive: true, force: true });
    } catch {}
  }
}

async function runPartBRealCodexLive() {
  console.log('\n=== Part B: Real Microsoft Store Codex Desktop Live CDP Launch, Injection & Auto-Exit ===');
  const tag = `codex-dream-live-e2e-${Date.now()}`;
  const tmpDir = path.join(os.tmpdir(), tag);
  const isoProfile = path.join(tmpDir, 'profile');
  const isoSimDefault = path.join(tmpDir, 'sim-default-userdata');
  const isoCodexHome = path.join(tmpDir, 'codex-home');
  const isoThemeRoot = createIsolatedThemeRoot();
  fs.mkdirSync(isoProfile, { recursive: true });
  fs.mkdirSync(isoSimDefault, { recursive: true });
  fs.mkdirSync(isoCodexHome, { recursive: true });

  const cdpPort = await chooseFreeLoopbackPort(19460);
  const launcherScript = path.join(REAL_THEME_ROOT, 'scripts', 'launch-codex-dream.mjs');
  const statusFile = path.join(isoThemeRoot, 'cache', 'runtime-status.json');
  const launcherEnv = { ...process.env, CODEX_DREAM_THEME_ROOT: isoThemeRoot };

  // Record baseline official Codex count BEFORE launching so existing sessions never cause false failures
  const baselineCheck = JSON.parse(
    execFileSync(process.execPath, [launcherScript, '--check', '--profile', isoProfile], {
      encoding: 'utf8',
      windowsHide: true,
      env: launcherEnv,
    }),
  );

  const launcher = spawn(
    process.execPath,
    [
      launcherScript,
      '--port',
      String(cdpPort),
      '--strict-port',
      '--profile',
      isoProfile,
      '--codex-home',
      isoCodexHome,
      '--singleton-bridge-dir',
      isoSimDefault,
      '--relaunch-grace-ms',
      '2200',
    ],
    {
      cwd: REAL_THEME_ROOT,
      env: launcherEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let launcherOut = '';
  let launcherErr = '';
  let launcherExited = false;
  let launcherExitCode = null;
  launcher.stdout.on('data', (d) => {
    launcherOut += d.toString();
  });
  launcher.stderr.on('data', (d) => {
    launcherErr += d.toString();
  });
  launcher.on('exit', (code) => {
    launcherExited = true;
    launcherExitCode = code;
  });

  let inspectWs = null;
  try {
    // Wait for our launcher to attach to real app://-/index.html
    const status = await waitForCondition(() => {
      if (launcherExited) throw new Error(`Launcher exited early (code=${launcherExitCode}): ${launcherErr}`);
      if (!fs.existsSync(statusFile)) return null;
      try {
        const st = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
        if (st.running && st.launcherPid === launcher.pid && st.attachedTargets?.some((t) => t.attached)) {
          return st;
        }
      } catch {}
      return null;
    }, 30000, 400);

    assert.ok(status && status.codexPid, `Real Codex launcher failed to attach. stdout=${launcherOut} stderr=${launcherErr}`);
    console.log(`  [INFO] Real Codex attached: PID=${status.codexPid}, port=${status.cdpPort}, targets=${status.attachedTargets.length}`);

    // Connect a read-only inspection WebSocket directly to the real Codex page target to assert injection & take screenshot
    const targets = await httpGetJson(`http://127.0.0.1:${cdpPort}/json/list`, 3000);
    const pageTarget = (targets || []).find((t) => t.type === 'page' && t.url && t.url.includes('index.html'));
    assert.ok(pageTarget && pageTarget.webSocketDebuggerUrl, 'Real Codex index.html target missing');

    inspectWs = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      inspectWs.addEventListener('open', res, { once: true });
      inspectWs.addEventListener('error', rej, { once: true });
    });
    let cid = 1;
    const sendInspect = (method, params = {}, timeoutMs = 8000) =>
      new Promise((resolve, reject) => {
        const id = cid++;
        const timer = setTimeout(() => {
          inspectWs.removeEventListener('message', onMsg);
          reject(new Error(`Inspect CDP timeout: ${method}`));
        }, timeoutMs);
        const onMsg = (ev) => {
          const m = JSON.parse(ev.data);
          if (m.id === id) {
            clearTimeout(timer);
            inspectWs.removeEventListener('message', onMsg);
            if (m.error) reject(new Error(JSON.stringify(m.error)));
            else resolve(m.result);
          }
        };
        inspectWs.addEventListener('message', onMsg);
        inspectWs.send(JSON.stringify({ id, method, params }));
      });

    // Wait for React app to finish booting past .startup-loader AND receive wallpaper Blob URL + Dream Studio
    const liveState = await waitForCondition(async () => {
      const r = await sendInspect('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => {
          const st = window.__CODEX_DREAM_STUDIO__?.getState?.();
          const wall = document.documentElement.style.getPropertyValue('--dream-wallpaper');
          const loader = document.querySelector('.startup-loader');
          const loginEl = document.querySelector('[data-desktop-login-surface]');
          const shellEl = document.querySelector('[data-app-shell-frame]');
          if (!st || !wall || !wall.includes('blob:app://-')) return null;
          if (loader || document.body.hasAttribute('data-desktop-starting')) return null;
          if (!loginEl && !shellEl) return null;
          const loginCs = loginEl ? getComputedStyle(loginEl) : null;
          return {
            origin: location.origin,
            dreamAttr: document.documentElement.getAttribute('data-codex-dream'),
            isolation: getComputedStyle(document.body).isolation,
            beforeZ: getComputedStyle(document.body, '::before').zIndex,
            wallpaper: wall,
            presetCount: st.presets?.length || 0,
            activeId: st.activeId,
            hasWallpaperBlob: st.hasWallpaperBlob,
            mountedSurface: loginEl ? 'login' : 'app-shell',
            loginBgColor: loginCs ? loginCs.backgroundColor : null,
            loginBgImage: loginCs ? loginCs.backgroundImage : null,
          };
        })()`,
      });
      return r?.result?.value || null;
    }, 25000, 400);

    assert.ok(liveState, 'Real Codex Desktop did not finish mounting + receive wallpaper Blob URL + Dream Studio');
    assert.equal(liveState.origin, 'app://-');
    assert.equal(liveState.dreamAttr, 'active');
    assert.equal(liveState.isolation, 'isolate');
    assert.equal(liveState.beforeZ, '-1');
    assert.ok(liveState.wallpaper.includes('blob:app://-'));
    const expectedLivePresets = fs
      .readdirSync(path.join(isoThemeRoot, 'presets'), { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(isoThemeRoot, 'presets', d.name, 'theme.json'))).length;
    assert.ok(expectedLivePresets >= 1, 'At least 1 preset must exist in isolated root');
    assert.equal(liveState.presetCount, expectedLivePresets);
    assert.equal(liveState.hasWallpaperBlob, true);
    if (liveState.mountedSurface === 'login') {
      assert.equal(parseRgbaAlpha(liveState.loginBgColor), 0, `Real [data-desktop-login-surface] MUST be transparent to reveal wallpaper, got ${liveState.loginBgColor}`);
      assert.ok(liveState.loginBgImage && liveState.loginBgImage.includes('radial-gradient'), 'Login surface must render translucent showcase gradient');
    }

    // Verify --check does NOT miscount Codex's internal codex.exe backend child as an official Codex Desktop instance
    const checkRaw = execFileSync(
      process.execPath,
      [launcherScript, '--check', '--profile', isoProfile],
      { encoding: 'utf8', windowsHide: true, env: launcherEnv },
    );
    const checkJson = JSON.parse(checkRaw);
    assert.ok(checkJson.dreamCodexCount >= 1, `Expected dreamCodexCount>=1, got ${checkJson.dreamCodexCount}`);
    assert.equal(
      checkJson.officialCodexCount,
      baselineCheck.officialCodexCount,
      `Internal codex.exe MUST NOT be miscounted as officialCodexCount (got ${checkJson.officialCodexCount}, baseline=${baselineCheck.officialCodexCount})`,
    );
    console.log(`  [PASS] 10. Real Store Codex (${liveState.origin}, mounted=${liveState.mountedSurface}) themed with visible Blob wallpaper, ${liveState.presetCount} presets, accurate process count`);

    // 10b. Simulate Windows WpnUserService toast-click (`type=click&tag=...`) against isoSimDefault:
    // Singleton Relay Bridge MUST intercept, forward to Dream Codex, and make the stray process exit 0 with ZERO stray window!
    const bridgeLogPath = path.join(isoThemeRoot, 'cache', 'launcher.log');
    const bridgeActive = await waitForCondition(
      () => fs.existsSync(bridgeLogPath) && fs.readFileSync(bridgeLogPath, 'utf8').includes('[BRIDGE] ACTIVE'),
      10000,
      150,
    );
    assert.equal(bridgeActive, true, 'Singleton Relay Bridge must report [BRIDGE] ACTIVE');

    const codexAliasExe = resolveCodexExecutable();
    let strayExited = false;
    let strayCode = null;
    const strayProc = spawn(
      codexAliasExe,
      [`--user-data-dir=${isoSimDefault}`, 'type=click&tag=5874597877936411229'],
      { windowsHide: true, stdio: 'ignore', env: { ...process.env, CODEX_HOME: isoCodexHome } },
    );
    strayProc.once('exit', (code) => {
      strayExited = true;
      strayCode = code;
    });
    const strayDone = await waitForCondition(() => strayExited, 8000, 100);
    if (!strayDone) {
      try { execFileSync('taskkill', ['/PID', String(strayProc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch {}
    }
    assert.equal(strayDone, true, 'Stray toast-click ChatGPT.exe MUST exit promptly instead of opening a second white Codex window');
    assert.equal(strayCode, 0, `Stray toast-click ChatGPT.exe must exit with code 0, got ${strayCode}`);
    const bridgeForwarded = await waitForCondition(
      () => {
        const logTxt = fs.readFileSync(bridgeLogPath, 'utf8');
        return logTxt.includes('[BRIDGE] FORWARDED') && logTxt.includes('sendOk=1') && logTxt.includes('fwdResult=1') && logTxt.includes('5874597877936411229');
      },
      4000,
      100,
    );
    assert.equal(bridgeForwarded, true, 'Singleton Relay Bridge must forward type=click&tag=... to Dream Codex with sendOk=1 fwdResult=1');
    console.log('  [PASS] 10b. Singleton Relay Bridge intercepted simulated WpnUserService toast click & forwarded to Dream (stray exited code=0)');

    // Capture REAL mounted Codex Desktop screenshot (with Dream Studio drawer open; skip gracefully if occluded)
    await sendInspect('Runtime.evaluate', {
      expression: `window.dispatchEvent(new KeyboardEvent('keydown', { altKey: true, code: 'KeyT', key: 't', bubbles: true, cancelable: true }))`,
    });
    await new Promise((r) => setTimeout(r, 450));
    try {
      const { data } = await sendInspect('Page.captureScreenshot', { format: 'png', fromSurface: true }, 6000);
      fs.writeFileSync(path.join(OUT_DIR, 'verify-8-real-codex-live.png'), Buffer.from(data, 'base64'));
      console.log('  [SHOT] verify-8-real-codex-live.png');
    } catch (shotErr) {
      console.log(`  [NOTE] Skipped live Codex screenshot (window occluded): ${shotErr.message}`);
    }
    inspectWs.close();
    inspectWs = null;

    // Now terminate ONLY our isolated test ChatGPT.exe process (NEVER node.exe or powershell.exe!)
    // so we genuinely prove launch-codex-dream.mjs auto-exits cleanly on its own!
    const killPs = `Get-CimInstance Win32_Process | Where-Object { ($_.Name -ieq 'ChatGPT.exe' -or $_.Name -ieq 'Codex.exe') -and $_.CommandLine -like '*${tag}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
    execFileSync('powershell.exe', ['-NoProfile', '-Command', killPs], { stdio: 'ignore', windowsHide: true });
    try {
      execFileSync('taskkill', ['/PID', String(status.codexPid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {}

    const exitedCleanly = await waitForCondition(() => launcherExited, 8000, 150);
    assert.equal(exitedCleanly, true, 'Launcher MUST auto-exit immediately after Codex closes');
    assert.equal(launcherExitCode, 0, `Launcher exit code should be 0, got ${launcherExitCode}`);

    const endStatus = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
    assert.equal(endStatus.running, false, 'runtime-status.json must mark running=false after exit');

    // Verify Singleton Relay Bridge also exited cleanly and released isoSimDefault\lockfile!
    const lockReleased = await waitForCondition(() => {
      try {
        const out = execFileSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-Command',
            `$fs = [IO.File]::Open('${path.join(isoSimDefault, 'lockfile').replace(/'/g, "''")}', [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None); $fs.Dispose(); Write-Output 'UNLOCKED'`,
          ],
          { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
        ).trim();
        return out === 'UNLOCKED';
      } catch {
        return false;
      }
    }, 5000, 150);
    assert.equal(lockReleased, true, 'Singleton Relay Bridge must exit & release default lockfile immediately after Codex Dream closes');
    console.log('  [PASS] 11. Launcher & Singleton Relay Bridge auto-exited cleanly (exitCode=0, lockfile released) after real Codex closed');
  } finally {
    if (inspectWs) {
      try {
        inspectWs.close();
      } catch {}
    }
    try {
      const killPs = `Get-CimInstance Win32_Process | Where-Object { ($_.Name -ieq 'ChatGPT.exe' -or $_.Name -ieq 'Codex.exe' -or $_.Name -ieq 'git.exe') -and $_.CommandLine -like '*${tag}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
      execFileSync('powershell.exe', ['-NoProfile', '-Command', killPs], { stdio: 'ignore', windowsHide: true });
    } catch {}
    if (!launcherExited) {
      try {
        execFileSync('taskkill', ['/PID', String(launcher.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 900));
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
    try {
      fs.rmSync(isoThemeRoot, { recursive: true, force: true });
    } catch {}
  }
}

async function runPartCRelaunchPersistence() {
  console.log('\n=== Part C: In-App app.relaunch() Reconnect Persistence & Clean Auto-Exit ===');
  const isoThemeRoot = createIsolatedThemeRoot();
  const prof1 = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-relaunch-c1-'));
  const prof2 = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-relaunch-c2-'));
  const cdpPort = await chooseFreeLoopbackPort(19510);
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html data-theme="dark"><body><div id="root"><div data-app-shell-frame="true">Relaunch Test</div></div></body></html>');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const httpPort = srv.address().port;

  const spawnChrome = (profDir) =>
    spawn(
      CHROME_EXE,
      [
        '--headless=new',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${profDir}`,
        '--disable-gpu-sandbox',
        '--no-first-run',
        '--no-default-browser-check',
        `http://127.0.0.1:${httpPort}/index.html`,
      ],
      { stdio: 'ignore' },
    );

  const waitCdp = () =>
    waitForCondition(async () => {
      try {
        const v = await httpGetJson(`http://127.0.0.1:${cdpPort}/json/version`, 600);
        return Boolean(v?.webSocketDebuggerUrl);
      } catch {
        return false;
      }
    }, 12000, 200);

  const checkPageThemed = async () => {
    try {
      const list = await httpGetJson(`http://127.0.0.1:${cdpPort}/json/list`, 800);
      const page = list.find((t) => t.type === 'page' && t.url.includes(`127.0.0.1:${httpPort}`));
      if (!page) return false;
      const ws = new WebSocket(page.webSocketDebuggerUrl);
      await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
      const res = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('timeout')); }, 3000);
        ws.onmessage = (ev) => {
          const m = JSON.parse(ev.data);
          if (m.id === 1) {
            clearTimeout(timer);
            try { ws.close(); } catch {}
            resolve(Boolean(m.result?.result?.value));
          }
        };
        ws.send(JSON.stringify({
          id: 1,
          method: 'Runtime.evaluate',
          params: {
            returnByValue: true,
            expression: `Boolean(document.documentElement.getAttribute('data-codex-dream') === 'active' && document.documentElement.style.getPropertyValue('--dream-wallpaper').includes('blob:'))`,
          },
        }));
      });
      return res;
    } catch {
      return false;
    }
  };

  let chrome1 = null;
  let chrome2 = null;
  let launcher = null;
  let launcherExited = false;
  let launcherCode = null;
  try {
    chrome1 = spawnChrome(prof1);
    assert.ok(await waitCdp(), 'Chrome #1 CDP did not start');

    launcher = spawn(
      process.execPath,
      [
        path.join(REAL_THEME_ROOT, 'scripts', 'launch-codex-dream.mjs'),
        '--attach-only',
        '--no-singleton-bridge',
        '--allow-test-urls',
        '--port',
        String(cdpPort),
        '--relaunch-grace-ms',
        '6000',
      ],
      {
        cwd: REAL_THEME_ROOT,
        env: { ...process.env, CODEX_DREAM_THEME_ROOT: isoThemeRoot },
        stdio: 'ignore',
      },
    );
    launcher.on('exit', (code) => {
      launcherExited = true;
      launcherCode = code;
    });

    assert.equal(await waitForCondition(checkPageThemed, 10000, 250), true, 'Chrome #1 was not themed');

    // Simulate app.relaunch(): kill instance #1, wait 500ms, start instance #2 on SAME CDP port!
    execFileSync('taskkill', ['/PID', String(chrome1.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    chrome1 = null;
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(launcherExited, false, 'Launcher exited prematurely during relaunch grace window!');

    chrome2 = spawnChrome(prof2);
    assert.ok(await waitCdp(), 'Chrome #2 CDP did not start');
    assert.equal(
      await waitForCondition(checkPageThemed, 10000, 250),
      true,
      'SAME launcher MUST stay alive, auto-reconnect, and theme relaunched instance #2!',
    );
    assert.equal(launcherExited, false, 'Launcher should remain attached to relaunched instance #2');
    console.log('  [PASS] 12. Same launcher automatically survived relaunch gap & re-themed new browser instance');

    // Now truly close instance #2 -> launcher MUST exit cleanly with exit code 0 after grace window!
    execFileSync('taskkill', ['/PID', String(chrome2.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    chrome2 = null;
    assert.equal(await waitForCondition(() => launcherExited, 12000, 250), true, 'Launcher did not auto-exit after final close');
    assert.equal(launcherCode, 0, `Expected clean exit code 0, got ${launcherCode}`);
    const endSt = JSON.parse(fs.readFileSync(path.join(isoThemeRoot, 'cache', 'runtime-status.json'), 'utf8'));
    assert.equal(endSt.running, false, 'runtime-status.json must be running=false after final exit');
    console.log('  [PASS] 13. Launcher exited cleanly (code=0, running=false) with zero background processes after final close');
  } finally {
    srv.close();
    for (const proc of [chrome1, chrome2, launcher]) {
      if (proc && proc.pid) {
        try { execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch {}
      }
    }
    await new Promise((r) => setTimeout(r, 600));
    for (const d of [prof1, prof2, isoThemeRoot]) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
    }
  }
}

try {
  await runPartAChromiumHarness();
  await runPartBRealCodexLive();
  await runPartCRelaunchPersistence();
  console.log(`\nALL E2E VERIFICATIONS PASSED! Screenshots saved to: ${OUT_DIR}`);
} catch (err) {
  console.error('\nE2E VERIFICATION FAILED:', err?.stack || err);
  process.exit(1);
}

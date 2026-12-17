'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const { execFile } = require('child_process');
const { safeJsonRead, writeJsonAtomic } = require('./palette');
const { createGalleryManager } = require('./gallery');
const { createPresetManager } = require('./presets');
const { buildFullCssBundle } = require('./css-builder');

const ENGINE_VERSION = '1.1.0';
const RPC_BINDING_NAME = '__CODEX_DREAM_RPC__';

function isCodexUiUrl(url, allowTestUrls = false) {
  if (typeof url !== 'string' || !url) return false;
  if (/^app:\/\/-\/(index|detached-window)\.html(\?|#|$)/i.test(url)) return true;
  if (allowTestUrls && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(url)) return true;
  return false;
}

function httpGetJson(url, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
      });
      res.on('end', () => {
        if (res.statusCode && res.statusCode >= 400) {
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        try {
          resolve(JSON.parse(body));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('HTTP timeout'));
    });
  });
}

function encodePowerShellCommand(script) {
  return Buffer.from(String(script || ''), 'utf16le').toString('base64');
}

function showWindowsFileDialog() {
  return new Promise((resolve) => {
    const psScript = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      'Add-Type -AssemblyName System.Windows.Forms',
      '$owner = New-Object System.Windows.Forms.Form',
      '$owner.TopMost = $true',
      '$owner.ShowInTaskbar = $false',
      '$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen',
      '$owner.WindowState = [System.Windows.Forms.FormWindowState]::Minimized',
      '$dlg = New-Object System.Windows.Forms.OpenFileDialog',
      "$dlg.Title = '选择壁纸画作 (PNG / JPG / WebP)'",
      "$dlg.Filter = 'Images (*.png;*.jpg;*.jpeg;*.webp)|*.png;*.jpg;*.jpeg;*.webp'",
      '$dlg.Multiselect = $false',
      'try {',
      '  if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {',
      '    $bytes = [System.Text.Encoding]::UTF8.GetBytes($dlg.FileName)',
      '    Write-Output ([Convert]::ToBase64String($bytes))',
      '  }',
      '} finally {',
      '  $dlg.Dispose()',
      '  $owner.Dispose()',
      '}',
    ].join('\n');
    execFile(
      'powershell.exe',
      ['-NoProfile', '-STA', '-EncodedCommand', encodePowerShellCommand(psScript)],
      { timeout: 120000, windowsHide: true },
      (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        const b64 = String(stdout || '').trim();
        if (!b64) {
          resolve(null);
          return;
        }
        try {
          const picked = Buffer.from(b64, 'base64').toString('utf8').trim();
          resolve(picked || null);
        } catch {
          resolve(null);
        }
      },
    );
  });
}

function showWindowsFolderDialog() {
  return new Promise((resolve) => {
    const psScript = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      'Add-Type -AssemblyName System.Windows.Forms',
      '$owner = New-Object System.Windows.Forms.Form',
      '$owner.TopMost = $true',
      '$owner.ShowInTaskbar = $false',
      '$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen',
      '$owner.WindowState = [System.Windows.Forms.FormWindowState]::Minimized',
      '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
      "$dlg.Description = '选择本地壁纸文件夹'",
      '$dlg.ShowNewFolderButton = $false',
      'try {',
      '  if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.SelectedPath) {',
      '    $bytes = [System.Text.Encoding]::UTF8.GetBytes($dlg.SelectedPath)',
      '    Write-Output ([Convert]::ToBase64String($bytes))',
      '  }',
      '} finally {',
      '  $dlg.Dispose()',
      '  $owner.Dispose()',
      '}',
    ].join('\n');
    execFile(
      'powershell.exe',
      ['-NoProfile', '-STA', '-EncodedCommand', encodePowerShellCommand(psScript)],
      { timeout: 120000, windowsHide: true },
      (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        const b64 = String(stdout || '').trim();
        if (!b64) {
          resolve(null);
          return;
        }
        try {
          const picked = Buffer.from(b64, 'base64').toString('utf8').trim();
          resolve(picked || null);
        } catch {
          resolve(null);
        }
      },
    );
  });
}

/**
 * Browser-level CDP controller for Codex Dream Studio.
 * Zero npm dependencies (uses Node.js 24 built-in global WebSocket).
 */
function createCdpController({
  themeRoot,
  cdpPort,
  codexPid = null,
  profileDir = null,
  allowTestUrls = false,
  onBrowserClosed = null,
  logger = console,
}) {
  const studioUiPath = path.join(themeRoot, 'engine', 'studio-ui.js');
  const statusFilePath = path.join(themeRoot, 'cache', 'runtime-status.json');
  const presetMgr = createPresetManager({ themeRoot, engineVersion: ENGINE_VERSION });
  const galleryMgr = createGalleryManager({ themeRoot });

  let ws = null;
  let nextCmdId = 1;
  let closed = false;
  const pendingCmds = new Map(); // id -> { resolve, reject, timer }
  const targetsById = new Map(); // targetId -> { targetId, url, sessionId, appliedWallHash, bodyRetryCount, bodyRetryTimer }
  const sessionToTarget = new Map(); // sessionId -> targetId
  const applyQueues = new Map(); // targetId -> Promise<void>
  const activeWatchers = [];
  let watchTimer = null;
  let pendingReinject = false;

  function clearBodyRetry(entry) {
    if (entry && entry.bodyRetryTimer) {
      clearTimeout(entry.bodyRetryTimer);
      entry.bodyRetryTimer = null;
    }
  }

  function writeRuntimeStatus(extra = {}) {
    try {
      const state = presetMgr.resolveEffectiveState();
      writeJsonAtomic(statusFilePath, {
        engineVersion: ENGINE_VERSION,
        running: !closed,
        starting: false,
        launcherPid: process.pid,
        codexPid,
        cdpPort,
        profileDir,
        themeRoot,
        enabled: state.config.enabled,
        activePreset: state.active?.id || null,
        presetCount: state.presets.length,
        attachedTargets: [...targetsById.values()].map((t) => ({
          targetId: t.targetId,
          url: t.url,
          attached: Boolean(t.sessionId),
        })),
        updatedAt: new Date().toISOString(),
        ...extra,
      });
    } catch {
      // Non-fatal diagnostics write
    }
  }

  function cdpSend(method, params = {}, sessionId = null, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      if (closed || !ws || ws.readyState !== WebSocket.OPEN) {
        reject(new Error(`CDP socket closed (${method})`));
        return;
      }
      const id = nextCmdId++;
      const payload = sessionId ? { id, sessionId, method, params } : { id, method, params };
      const timer = setTimeout(() => {
        if (pendingCmds.has(id)) {
          pendingCmds.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, timeoutMs);
      pendingCmds.set(id, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        pendingCmds.delete(id);
        reject(err);
      }
    });
  }

  function buildApplyCssAndStateExpr({ varsCss, coreCss, clientState, wallpaperPayload, activeFlag, modeVal, safeSide }) {
    return `(() => {
      const upsertStyle = (id, text) => {
        let el = document.getElementById(id);
        if (!el) {
          el = document.createElement('style');
          el.id = id;
          (document.head || document.documentElement).appendChild(el);
        }
        if (el.textContent !== text) el.textContent = text;
      };
      upsertStyle('codex-dream-vars', ${JSON.stringify(varsCss)});
      upsertStyle('codex-dream-core', ${JSON.stringify(coreCss)});

      const active = ${JSON.stringify(activeFlag)};
      const mode = ${JSON.stringify(modeVal)};
      const safeSide = ${JSON.stringify(safeSide)};
      const html = document.documentElement;
      const body = document.body;
      const snapKey = '__CODEX_DREAM_ORIG_THEME__';
      const DREAM_VARS = [
        '--dream-focus-x', '--dream-focus-y', '--dream-brightness', '--dream-saturation',
        '--dream-home-scrim', '--dream-chat-scrim', '--dream-sidebar-alpha', '--dream-card-alpha',
        '--dream-wallpaper',
      ];
      window.__CODEX_DREAM_SYNCING_THEME__ = true;
      try {
        if (active) {
          if (!window[snapKey]) {
            const snap = (el) => el ? {
              hasDataTheme: el.hasAttribute('data-theme'),
              dataTheme: el.getAttribute('data-theme'),
              classes: { dark: el.classList.contains('dark'), light: el.classList.contains('light') },
            } : null;
            window[snapKey] = { html: snap(html), body: snap(body) };
          }
          const isLight = mode === 'light';
          if (html) {
            html.setAttribute('data-codex-dream', 'active');
            html.setAttribute('data-codex-dream-mode', mode);
            html.setAttribute('data-codex-dream-safe', safeSide);
            html.setAttribute('data-theme', mode);
            html.classList.toggle('dark', !isLight);
            html.classList.toggle('light', isLight);
          }
          if (body) {
            body.setAttribute('data-codex-dream', 'active');
            body.setAttribute('data-codex-dream-mode', mode);
            body.setAttribute('data-codex-dream-safe', safeSide);
            if (body.hasAttribute('data-theme')) body.setAttribute('data-theme', mode);
          }
        } else {
          const orig = window[snapKey];
          for (const [el, rec] of [[html, orig?.html], [body, orig?.body]]) {
            if (!el) continue;
            el.removeAttribute('data-codex-dream');
            el.removeAttribute('data-codex-dream-mode');
            el.removeAttribute('data-codex-dream-safe');
            el.removeAttribute('data-codex-dream-peek');
            el.removeAttribute('data-codex-dream-peek-transition');
            for (const v of DREAM_VARS) el.style.removeProperty(v);
            if (rec) {
              if (rec.hasDataTheme) el.setAttribute('data-theme', rec.dataTheme ?? '');
              else el.removeAttribute('data-theme');
              el.classList.toggle('dark', Boolean(rec.classes?.dark));
              el.classList.toggle('light', Boolean(rec.classes?.light));
            }
          }
          delete window[snapKey];
        }
      } finally {
        if (window.__CODEX_DREAM_STUDIO__ && typeof window.__CODEX_DREAM_STUDIO__.flushThemeObserver === 'function') {
          window.__CODEX_DREAM_STUDIO__.flushThemeObserver();
        }
        window.__CODEX_DREAM_SYNCING_THEME__ = false;
      }

      const payload = ${JSON.stringify(clientState)};
      const wall = ${JSON.stringify(wallpaperPayload)};
      if (wall) payload.wallpaperPayload = wall;
      if (window.__CODEX_DREAM_STUDIO__ && typeof window.__CODEX_DREAM_STUDIO__.syncState === 'function') {
        window.__CODEX_DREAM_STUDIO__.syncState(payload);
      }
      return { ok: true, active, mode };
    })()`;
  }

  async function applyToTargetNow(targetId, { injectScript = false, forceReinject = false } = {}) {
    const entry = targetsById.get(targetId);
    if (!entry || !entry.sessionId || closed) return;

    const state = presetMgr.resolveEffectiveState();
    const { varsCss, coreCss } = buildFullCssBundle(themeRoot, state);
    const activeFlag = Boolean(state.config.enabled && state.active);
    const modeVal = state.active?.mode || 'dark';
    const safeSide = state.active?.effectiveComposition?.safeSide || 'center';
    const clientState = presetMgr.serializeStateForClient(state);

    const deferWallToPostInject = Boolean(injectScript && (!entry.studioInjected || forceReinject));
    let wallpaperPayload = null;
    if (
      activeFlag &&
      state.active &&
      !deferWallToPostInject &&
      entry.appliedWallHash !== state.active.wallpaperHash
    ) {
      wallpaperPayload = presetMgr.getWallpaperPayload(state.active);
    }

    const expr = buildApplyCssAndStateExpr({
      varsCss,
      coreCss,
      clientState,
      wallpaperPayload,
      activeFlag,
      modeVal,
      safeSide,
    });

    try {
      await cdpSend('Runtime.evaluate', { expression: expr, returnByValue: true }, entry.sessionId);
      if (activeFlag && state.active && wallpaperPayload) {
        entry.appliedWallHash = state.active.wallpaperHash;
      } else if (!activeFlag) {
        entry.appliedWallHash = null;
      }

      if (injectScript && fs.existsSync(studioUiPath)) {
        const probe = await cdpSend(
          'Runtime.evaluate',
          {
            expression: `({
              hasBody: Boolean(document.body),
              hasStudio: Boolean(window.__CODEX_DREAM_STUDIO__ && document.getElementById('codex-dream-studio-host')),
            })`,
            returnByValue: true,
          },
          entry.sessionId,
        );
        const info = probe?.result?.value || {};
        if (!info.hasBody) {
          // Early attach during window creation / reload before <body> mounts -> bounded retry
          if ((entry.bodyRetryCount || 0) < 15 && !closed) {
            entry.bodyRetryCount = (entry.bodyRetryCount || 0) + 1;
            clearBodyRetry(entry);
            entry.bodyRetryTimer = setTimeout(() => {
              entry.bodyRetryTimer = null;
              if (!closed && targetsById.has(targetId)) {
                void queueApply(targetId, { injectScript: true, forceReinject });
              }
            }, 180);
          }
        } else if (!info.hasStudio || forceReinject) {
          entry.bodyRetryCount = 0;
          clearBodyRetry(entry);
          const uiCode = fs.readFileSync(studioUiPath, 'utf8');
          await cdpSend('Runtime.evaluate', { expression: uiCode }, entry.sessionId);
          entry.studioInjected = true;
          // Sync state & wallpaper ONCE right after studio mounts
          const syncExpr = `(() => {
            const p = ${JSON.stringify(clientState)};
            const w = ${JSON.stringify(activeFlag && state.active ? presetMgr.getWallpaperPayload(state.active) : null)};
            if (w) p.wallpaperPayload = w;
            if (window.__CODEX_DREAM_STUDIO__) window.__CODEX_DREAM_STUDIO__.syncState(p);
          })()`;
          await cdpSend('Runtime.evaluate', { expression: syncExpr }, entry.sessionId);
          if (activeFlag && state.active) {
            entry.appliedWallHash = state.active.wallpaperHash;
          }
        } else if (info.hasStudio) {
          entry.bodyRetryCount = 0;
          clearBodyRetry(entry);
          entry.studioInjected = true;
          if (activeFlag && state.active && entry.appliedWallHash !== state.active.wallpaperHash) {
            const wallOnlyExpr = `(() => {
              const p = ${JSON.stringify(clientState)};
              const w = ${JSON.stringify(presetMgr.getWallpaperPayload(state.active))};
              if (w) p.wallpaperPayload = w;
              if (window.__CODEX_DREAM_STUDIO__) window.__CODEX_DREAM_STUDIO__.syncState(p);
            })()`;
            await cdpSend('Runtime.evaluate', { expression: wallOnlyExpr }, entry.sessionId);
            entry.appliedWallHash = state.active.wallpaperHash;
          }
        }
      }
      writeRuntimeStatus();
    } catch (err) {
      if (!closed) {
        logger.error?.('[codex-dream] applyToTarget error:', err.message);
      }
    }
  }

  function queueApply(targetId, opts = {}) {
    if (!targetsById.has(targetId) || closed) return Promise.resolve();
    const prev = applyQueues.get(targetId) || Promise.resolve();
    const next = prev.catch(() => {}).then(() => applyToTargetNow(targetId, opts));
    const settled = next.finally(() => {
      if (applyQueues.get(targetId) === settled) {
        applyQueues.delete(targetId);
      }
    });
    applyQueues.set(targetId, settled);
    return settled;
  }

  function broadcastRefresh({ reinjectScript = false } = {}) {
    const tasks = [];
    for (const targetId of targetsById.keys()) {
      tasks.push(queueApply(targetId, { injectScript: reinjectScript, forceReinject: reinjectScript }));
    }
    return Promise.allSettled(tasks);
  }

  async function attachToPageTarget(targetInfo) {
    if (closed) return;
    const { targetId, url, type } = targetInfo || {};
    if (type !== 'page' || !isCodexUiUrl(url, allowTestUrls)) return;

    const existing = targetsById.get(targetId);
    if (existing) {
      existing.url = url;
      if (existing.sessionId || existing.attaching) return;
    }

    const entry = existing || {
      targetId,
      url,
      sessionId: null,
      attaching: true,
      appliedWallHash: null,
      studioInjected: false,
      mainFrameId: null,
      bodyRetryCount: 0,
      bodyRetryTimer: null,
    };
    entry.attaching = true;
    targetsById.set(targetId, entry);

    try {
      const { sessionId } = await cdpSend('Target.attachToTarget', {
        targetId,
        flatten: true,
      });
      if (closed || !targetsById.has(targetId)) return;
      entry.sessionId = sessionId;
      entry.attaching = false;
      sessionToTarget.set(sessionId, targetId);

      await cdpSend('Page.enable', {}, sessionId);
      await cdpSend('Runtime.enable', {}, sessionId);
      await cdpSend('Runtime.addBinding', { name: RPC_BINDING_NAME }, sessionId);
      try {
        const ft = await cdpSend('Page.getFrameTree', {}, sessionId, 4000);
        if (ft?.frameTree?.frame?.id) entry.mainFrameId = ft.frameTree.frame.id;
      } catch {}

      await queueApply(targetId, { injectScript: true });
      logger.log?.(`[codex-dream] Attached & themed target: ${url}`);
    } catch (err) {
      entry.attaching = false;
      targetsById.delete(targetId);
      if (!closed) {
        logger.error?.(`[codex-dream] Failed attaching target ${targetId}:`, err.message);
      }
    }
  }

  async function handleRpc(sessionId, rawPayload) {
    let req;
    try {
      req = JSON.parse(rawPayload);
    } catch {
      return;
    }
    const { reqId, method, params = {} } = req || {};
    if (!reqId || !method) return;

    const respond = async (ok, dataOrError) => {
      if (closed) return;
      const msg = ok
        ? { reqId, ok: true, data: dataOrError }
        : { reqId, ok: false, error: String(dataOrError || 'Error') };
      try {
        await cdpSend(
          'Runtime.evaluate',
          { expression: `window.__CODEX_DREAM_RPC_RESOLVE__?.(${JSON.stringify(msg)})` },
          sessionId,
        );
      } catch {
        // Session may have closed mid-RPC
      }
    };

    try {
      if (method === 'getState') {
        const state = presetMgr.resolveEffectiveState();
        await respond(true, presetMgr.serializeStateForClient(state));
        return;
      }

      if (method === 'getWallpaper') {
        const state = presetMgr.resolveEffectiveState();
        const preset =
          state.presets.find((p) => p.id === params.presetId) || state.active || null;
        if (!preset) {
          await respond(false, 'Preset not found');
          return;
        }
        const payload = presetMgr.getWallpaperPayload(preset);
        if (!payload) {
          await respond(false, 'Wallpaper file missing');
          return;
        }
        const targetId = sessionToTarget.get(sessionId);
        const entry = targetId ? targetsById.get(targetId) : null;
        if (entry) entry.appliedWallHash = preset.wallpaperHash;
        await respond(true, payload);
        return;
      }

      if (method === 'getGallery') {
        const cfg = presetMgr.loadConfig();
        const items = galleryMgr.scanGallery(cfg);
        await respond(true, { roots: cfg.galleryRoots, items });
        return;
      }

      if (method === 'getGalleryThumbs') {
        const ids = Array.isArray(params.ids) ? params.ids.slice(0, 32) : [];
        const cfg = presetMgr.loadConfig();
        const thumbs = {};
        for (const id of ids) {
          const dataUrl = await galleryMgr.getThumbDataUrl(String(id), cfg);
          if (dataUrl) thumbs[id] = dataUrl;
        }
        await respond(true, { thumbs });
        return;
      }

      if (method === 'setConfig') {
        const cur = presetMgr.loadConfig();
        const next = { ...cur };
        if (typeof params.enabled === 'boolean') next.enabled = params.enabled;
        if (typeof params.activePreset === 'string' && params.activePreset) {
          next.activePreset = params.activePreset;
        }
        if (typeof params.showCornerTrigger === 'boolean') {
          next.showCornerTrigger = params.showCornerTrigger;
        }
        if (
          params.override &&
          typeof params.override === 'object' &&
          typeof params.presetId === 'string'
        ) {
          const prevOv = cur.overrides[params.presetId] || {};
          next.overrides = {
            ...cur.overrides,
            [params.presetId]: { ...prevOv, ...params.override },
          };
        }
        if (params.resetPresetId && typeof params.resetPresetId === 'string') {
          const copy = { ...cur.overrides };
          delete copy[params.resetPresetId];
          next.overrides = copy;
        }
        presetMgr.saveConfig(next);
        await broadcastRefresh();
        const state = presetMgr.resolveEffectiveState();
        await respond(true, presetMgr.serializeStateForClient(state));
        return;
      }

      if (method === 'createPreset') {
        let sourcePath = null;
        let focus = null;
        if (typeof params.galleryId === 'string') {
          let entry = galleryMgr.getEntry(params.galleryId);
          if (!entry) {
            galleryMgr.scanGallery(presetMgr.loadConfig());
            entry = galleryMgr.getEntry(params.galleryId);
          }
          if (!entry) {
            await respond(false, 'Gallery image not found');
            return;
          }
          sourcePath = entry.fullPath;
          focus = entry.focus || null;
        } else if (typeof params.sourcePath === 'string' && params.sourcePath) {
          sourcePath = params.sourcePath;
        }
        if (!sourcePath) {
          await respond(false, 'Missing galleryId or sourcePath');
          return;
        }
        const manifest = await presetMgr.createPresetFromImage({
          sourcePath,
          name: params.name,
          mode: params.mode,
          focus,
        });
        const cur = presetMgr.loadConfig();
        cur.activePreset = manifest.id;
        cur.enabled = true;
        presetMgr.saveConfig(cur);
        await broadcastRefresh();
        await respond(true, { ok: true, preset: manifest });
        return;
      }

      if (method === 'importFile') {
        const filePath = await showWindowsFileDialog();
        if (!filePath) {
          await respond(true, { ok: false, canceled: true });
          return;
        }
        const manifest = await presetMgr.createPresetFromImage({
          sourcePath: filePath,
          name: params.name || path.basename(filePath, path.extname(filePath)),
          mode: params.mode || 'dark',
        });
        const cur = presetMgr.loadConfig();
        cur.activePreset = manifest.id;
        cur.enabled = true;
        presetMgr.saveConfig(cur);
        await broadcastRefresh();
        await respond(true, { ok: true, preset: manifest });
        return;
      }

      if (method === 'addGalleryRoot') {
        let folderPath = '';
        if (typeof params.folderPath === 'string' && params.folderPath.trim()) {
          folderPath = path.resolve(params.folderPath.trim());
        } else {
          const picked = await showWindowsFolderDialog();
          if (!picked) {
            await respond(true, { ok: false, canceled: true });
            return;
          }
          folderPath = path.resolve(picked);
        }
        if (!fs.existsSync(folderPath) || !fs.statSync(folderPath).isDirectory()) {
          await respond(false, 'Selected folder does not exist');
          return;
        }
        const cur = presetMgr.loadConfig();
        const existing = Array.isArray(cur.galleryRoots) ? cur.galleryRoots : [];
        const normTarget = folderPath.toLowerCase();
        if (!existing.some((r) => path.resolve(String(r)).toLowerCase() === normTarget)) {
          cur.galleryRoots = [...existing, folderPath];
          presetMgr.saveConfig(cur);
          await broadcastRefresh();
        }
        await respond(true, { ok: true, added: folderPath, galleryRoots: cur.galleryRoots });
        return;
      }

      if (method === 'removeGalleryRoot') {
        const rawTarget = typeof params.rootPath === 'string' ? params.rootPath.trim() : '';
        if (!rawTarget) {
          await respond(false, 'Missing rootPath');
          return;
        }
        const normTarget = path.resolve(rawTarget).toLowerCase();
        const cur = presetMgr.loadConfig();
        const existing = Array.isArray(cur.galleryRoots) ? cur.galleryRoots : [];
        cur.galleryRoots = existing.filter(
          (r) =>
            String(r).toLowerCase() !== rawTarget.toLowerCase() &&
            path.resolve(String(r)).toLowerCase() !== normTarget,
        );
        presetMgr.saveConfig(cur);
        await broadcastRefresh();
        await respond(true, { ok: true, galleryRoots: cur.galleryRoots });
        return;
      }

      if (method === 'deletePreset') {
        const result = presetMgr.deletePreset(params.presetId);
        await broadcastRefresh();
        await respond(true, result);
        return;
      }

      await respond(false, `Unknown RPC method: ${method}`);
    } catch (err) {
      await respond(false, err?.message || 'Internal error');
    }
  }

  function handleCdpEvent(msg) {
    const { method, params, sessionId } = msg;
    if (method === 'Target.targetCreated' || method === 'Target.targetInfoChanged') {
      if (params?.targetInfo) {
        void attachToPageTarget(params.targetInfo);
      }
      return;
    }
    if (method === 'Target.targetDestroyed') {
      const tid = params?.targetId;
      if (tid && targetsById.has(tid)) {
        const entry = targetsById.get(tid);
        clearBodyRetry(entry);
        if (entry?.sessionId) sessionToTarget.delete(entry.sessionId);
        targetsById.delete(tid);
        applyQueues.delete(tid);
        writeRuntimeStatus();
      }
      return;
    }
    if (method === 'Target.detachedFromTarget') {
      const sid = params?.sessionId;
      const tid = sid ? sessionToTarget.get(sid) : params?.targetId;
      if (sid) sessionToTarget.delete(sid);
      if (tid && targetsById.has(tid)) {
        clearBodyRetry(targetsById.get(tid));
        targetsById.delete(tid);
        applyQueues.delete(tid);
        writeRuntimeStatus();
      }
      return;
    }
    if (method === 'Runtime.bindingCalled' && params?.name === RPC_BINDING_NAME && sessionId) {
      void handleRpc(sessionId, params.payload);
      return;
    }
    if (method === 'Runtime.executionContextCreated' && sessionId) {
      const aux = params?.context?.auxData;
      if (aux?.isDefault === true && aux?.type === 'default') {
        const targetId = sessionToTarget.get(sessionId);
        const entry = targetId ? targetsById.get(targetId) : null;
        if (entry && (!entry.mainFrameId || !aux.frameId || aux.frameId === entry.mainFrameId)) {
          entry.appliedWallHash = null;
          entry.studioInjected = false;
          entry.bodyRetryCount = 0;
          void queueApply(targetId, { injectScript: true });
        }
      }
      return;
    }
    if (
      (method === 'Page.domContentEventFired' ||
        method === 'Page.loadEventFired' ||
        method === 'Page.frameNavigated') &&
      sessionId
    ) {
      // Ignore subframe navigations
      if (method === 'Page.frameNavigated' && params?.frame?.parentId) return;
      const targetId = sessionToTarget.get(sessionId);
      if (targetId && targetsById.has(targetId)) {
        const entry = targetsById.get(targetId);
        if (method === 'Page.frameNavigated') {
          entry.appliedWallHash = null;
          entry.studioInjected = false;
          entry.bodyRetryCount = 0;
          if (params?.frame?.id) entry.mainFrameId = params.frame.id;
          if (params?.frame?.url) entry.url = params.frame.url;
        }
        void queueApply(targetId, { injectScript: true });
      }
    }
  }

  function setupWatchers() {
    const trigger = (reinjectScript = false) => {
      pendingReinject = pendingReinject || reinjectScript;
      if (watchTimer) clearTimeout(watchTimer);
      watchTimer = setTimeout(() => {
        const shouldReinject = pendingReinject;
        pendingReinject = false;
        watchTimer = null;
        void broadcastRefresh({ reinjectScript: shouldReinject });
      }, 160);
    };

    function addWatcher(targetDir, options, listener) {
      try {
        if (!targetDir || !fs.existsSync(targetDir)) return;
        const watcher = options
          ? fs.watch(targetDir, options, listener)
          : fs.watch(targetDir, listener);
        watcher.on('error', () => {
          // Swallow transient Windows EPERM/ENOENT watcher errors
        });
        activeWatchers.push(watcher);
      } catch {
        // Non-fatal
      }
    }

    addWatcher(themeRoot, null, (_ev, fileName) => {
      if (!fileName) return;
      if (path.basename(String(fileName)).toLowerCase() === 'config.json') {
        if (Date.now() - presetMgr.getLastInternalConfigWriteAt() < 450) return;
        trigger(false);
      }
    });

    addWatcher(path.join(themeRoot, 'engine'), null, (_ev, fileName) => {
      if (!fileName) return;
      const base = path.basename(String(fileName)).toLowerCase();
      if (base === 'theme-core.css') trigger(false);
      else if (base === 'studio-ui.js') trigger(true);
    });

    addWatcher(presetMgr.presetsDir, { recursive: true }, (_ev, fileName) => {
      if (fileName && String(fileName).toLowerCase().endsWith('.tmp')) return;
      trigger(false);
    });
  }

  async function connect() {
    const version = await httpGetJson(`http://127.0.0.1:${cdpPort}/json/version`, 3000);
    const browserWsUrl = version?.webSocketDebuggerUrl;
    if (!browserWsUrl) {
      throw new Error(`No browser webSocketDebuggerUrl on port ${cdpPort}`);
    }

    await new Promise((resolve, reject) => {
      const socket = new WebSocket(browserWsUrl);
      ws = socket;
      let opened = false;
      let settled = false;
      const finish = (ok, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        if (ok) resolve(val);
        else reject(val);
      };
      const connectTimer = setTimeout(() => {
        try { socket.close(); } catch {}
        finish(false, new Error(`CDP WebSocket handshake timeout on port ${cdpPort}`));
      }, 5000);
      const onOpen = () => {
        opened = true;
        socket.removeEventListener('error', onEarlyErr);
        finish(true);
      };
      const onEarlyErr = (ev) => {
        finish(false, new Error(`CDP WebSocket connect failed: ${ev?.message || 'error'}`));
      };
      socket.addEventListener('open', onOpen, { once: true });
      socket.addEventListener('error', onEarlyErr, { once: true });

      socket.addEventListener('message', (ev) => {
        let msg;
        try {
          msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString());
        } catch {
          return;
        }
        if (msg.id && pendingCmds.has(msg.id)) {
          const entry = pendingCmds.get(msg.id);
          pendingCmds.delete(msg.id);
          if (entry.timer) clearTimeout(entry.timer);
          if (msg.error) entry.reject(new Error(JSON.stringify(msg.error)));
          else entry.resolve(msg.result);
          return;
        }
        if (msg.method) {
          handleCdpEvent(msg);
        }
      });

      socket.addEventListener('close', () => {
        if (!opened) {
          finish(false, new Error('CDP WebSocket closed before open'));
        }
        for (const [, entry] of pendingCmds.entries()) {
          if (entry.timer) clearTimeout(entry.timer);
          entry.reject(new Error('CDP socket closed'));
        }
        pendingCmds.clear();
        if (opened && !closed && typeof onBrowserClosed === 'function') {
          onBrowserClosed();
        }
      });
    });

    await cdpSend('Target.setDiscoverTargets', { discover: true });
    const { targetInfos } = await cdpSend('Target.getTargets');
    for (const info of targetInfos || []) {
      if (closed || !ws || ws.readyState !== WebSocket.OPEN) {
        throw new Error('CDP socket closed during connect');
      }
      await attachToPageTarget(info);
    }

    if (closed || !ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error('CDP socket closed during connect');
    }

    setupWatchers();
    writeRuntimeStatus();
    return {
      browser: version.Browser || 'Codex',
      attachedCount: targetsById.size,
    };
  }

  function close({ keepStatus = false } = {}) {
    if (closed) return;
    closed = true;
    if (watchTimer) {
      clearTimeout(watchTimer);
      watchTimer = null;
    }
    for (const entry of targetsById.values()) {
      clearBodyRetry(entry);
    }
    for (const w of activeWatchers) {
      try {
        w.close();
      } catch {}
    }
    activeWatchers.length = 0;
    for (const [, entry] of pendingCmds.entries()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new Error('Controller closed'));
    }
    pendingCmds.clear();
    if (ws) {
      try {
        ws.close();
      } catch {}
      ws = null;
    }
    if (!keepStatus) {
      const prev = safeJsonRead(statusFilePath, null);
      if (!prev || !prev.launcherPid || prev.launcherPid === process.pid) {
        writeRuntimeStatus({ running: false, stoppedAt: new Date().toISOString() });
      }
    }
  }

  return {
    connect,
    close,
    isConnected: () => !closed && Boolean(ws && ws.readyState === WebSocket.OPEN),
    broadcastRefresh,
    cdpSend,
    getAttachedTargets: () => [...targetsById.values()],
    presetMgr,
    galleryMgr,
  };
}

module.exports = {
  createCdpController,
  isCodexUiUrl,
  httpGetJson,
  encodePowerShellCommand,
  ENGINE_VERSION,
};

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REAL_THEME_ROOT = path.resolve(__dirname, '..');
const AGY_INSTALL_DIR = path.join(process.env.LOCALAPPDATA, 'Programs', 'antigravity');
const CACHE_DIR = path.join(process.env.APPDATA, 'antigravity', 'Cache', 'Cache_Data');
const OUT_DIR = process.argv[2] ? path.resolve(process.argv[2]) : path.join(REAL_THEME_ROOT, 'cache', 'verify');
fs.mkdirSync(OUT_DIR, { recursive: true });

function copyDirWithHardlinks(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirWithHardlinks(src, dst);
    } else {
      try {
        fs.linkSync(src, dst);
      } catch {
        fs.copyFileSync(src, dst);
      }
    }
  }
}

// Create a completely isolated temporary THEME_ROOT copy so verification NEVER mutates
// the user's live config.json, presets/, cache/, or external gallery folders!
function createIsolatedThemeRoot() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-dream-theme-root-'));

  // Junction engine/ directly to REAL_THEME_ROOT/engine so we test our exact current engine code
  fs.symlinkSync(path.join(REAL_THEME_ROOT, 'engine'), path.join(tempRoot, 'engine'), 'junction');

  // Hardlink-copy presets/ so preset creation/deletion tests never touch live presets/
  copyDirWithHardlinks(path.join(REAL_THEME_ROOT, 'presets'), path.join(tempRoot, 'presets'));

  // Build a small isolated mock-library/ with sample images if a local gallery is configured
  const cfgPath = path.join(REAL_THEME_ROOT, 'config.json');
  const realCfg = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : {};
  const realLibRoot = (realCfg.galleryRoots || [])[0] ? path.dirname(realCfg.galleryRoots[0]) : '';
  const mockLibDir = path.join(tempRoot, 'library');
  fs.mkdirSync(mockLibDir, { recursive: true });
  let linkedSamples = 0;
  for (const cat of ['wallpapers', 'portraits', 'stickers']) {
    if (!realLibRoot) break;
    const srcCat = path.join(realLibRoot, cat);
    if (!fs.existsSync(srcCat)) continue;
    for (const charEntry of fs.readdirSync(srcCat, { withFileTypes: true })) {
      if (!charEntry.isDirectory() || charEntry.name.startsWith('.')) continue;
      const srcChar = path.join(srcCat, charEntry.name);
      const dstChar = path.join(mockLibDir, cat, charEntry.name);
      const imgs = fs.readdirSync(srcChar).filter((f) => /\.(png|jpe?g|webp)$/i.test(f)).slice(0, 2);
      if (imgs.length === 0) continue;
      fs.mkdirSync(dstChar, { recursive: true });
      for (const f of imgs) {
        const srcFile = path.join(srcChar, f);
        const dstFile = path.join(dstChar, f);
        try {
          fs.linkSync(srcFile, dstFile);
        } catch {
          fs.copyFileSync(srcFile, dstFile);
        }
        linkedSamples += 1;
      }
    }
  }

  // Seed orphan thumbnails in both cache/thumbs and mock library/.thumbs to assert automatic pruning!
  const tempCacheThumbs = path.join(tempRoot, 'cache', 'thumbs');
  fs.mkdirSync(tempCacheThumbs, { recursive: true });
  fs.writeFileSync(path.join(tempCacheThumbs, 'deadbeeforphan01.jpg'), Buffer.from('orphan-thumb'));
  const tempLibThumbs = path.join(mockLibDir, '.thumbs');
  fs.mkdirSync(tempLibThumbs, { recursive: true });
  fs.writeFileSync(path.join(tempLibThumbs, 'orphanlookbook01.jpg'), Buffer.from('orphan-lookbook'));

  // Write deterministic isolated config.json
  const presetIds = fs.readdirSync(path.join(tempRoot, 'presets'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  const startPreset = presetIds.includes('nocturne-crimson-gold') ? 'nocturne-crimson-gold' : (presetIds.includes('xiaoke-nocturne-4k-v1') ? 'xiaoke-nocturne-4k-v1' : presetIds[0]);
  const isoCfg = {
    schemaVersion: 1,
    enabled: true,
    activePreset: startPreset,
    showCornerTrigger: true,
    titlesPath: realCfg.titlesPath || '',
    realesrganDir: realCfg.realesrganDir || '',
    galleryRoots: [
      path.join(mockLibDir, 'wallpapers'),
      path.join(mockLibDir, 'portraits'),
    ],
    overrides: {},
  };
  fs.writeFileSync(path.join(tempRoot, 'config.json'), JSON.stringify(isoCfg, null, 2) + '\n', 'utf8');

  return { tempRoot, mockLibDir, linkedSamples };
}

// Build a zero-copy NTFS hardlink/junction sandbox of Antigravity.exe so we test the REAL
// bootstrap.js + app-orig.asar flow live without disturbing the user's running Antigravity!
function createElectronTestSandbox(isolatedThemeRoot) {
  const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-dream-sandbox-'));
  for (const entry of fs.readdirSync(AGY_INSTALL_DIR, { withFileTypes: true })) {
    if (entry.name === 'resources') continue;
    const src = path.join(AGY_INSTALL_DIR, entry.name);
    const dst = path.join(sandboxDir, entry.name);
    if (entry.isDirectory()) {
      fs.symlinkSync(src, dst, 'junction');
    } else {
      fs.linkSync(src, dst);
    }
  }
  const srcRes = path.join(AGY_INSTALL_DIR, 'resources');
  const dstRes = path.join(sandboxDir, 'resources');
  fs.mkdirSync(dstRes, { recursive: true });
  for (const entry of fs.readdirSync(srcRes, { withFileTypes: true })) {
    if (entry.name === 'app' || entry.name === 'app.asar' || entry.name === 'app-orig.asar') continue;
    const src = path.join(srcRes, entry.name);
    const dst = path.join(dstRes, entry.name);
    if (entry.isDirectory()) {
      fs.symlinkSync(src, dst, 'junction');
    } else {
      fs.linkSync(src, dst);
    }
  }
  const realAsar = fs.existsSync(path.join(srcRes, 'app-orig.asar'))
    ? path.join(srcRes, 'app-orig.asar')
    : path.join(srcRes, 'app.asar');
  fs.linkSync(realAsar, path.join(dstRes, 'app-orig.asar'));

  const shimDir = path.join(dstRes, 'app');
  fs.mkdirSync(shimDir, { recursive: true });
  fs.copyFileSync(path.join(REAL_THEME_ROOT, 'shim', 'bootstrap.js'), path.join(shimDir, 'bootstrap.js'));
  fs.writeFileSync(
    path.join(shimDir, 'package.json'),
    JSON.stringify({ name: 'antigravity', productName: 'Antigravity', version: '2.41.1', main: 'bootstrap.js' }, null, 2) + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(shimDir, 'theme-root.json'),
    JSON.stringify({ themeRoot: isolatedThemeRoot }, null, 2) + '\n',
    'utf8',
  );
  return { sandboxDir, exePath: path.join(sandboxDir, 'Antigravity.exe') };
}

// Dynamically locate the latest cached compiled_tailwind.css and jetbox.css from Antigravity Cache_Data
function discoverLatestCachedCss() {
  let compiledTailwindCss = '';
  let jetboxCss = '';
  let twFile = null;
  let jbFile = null;
  if (!fs.existsSync(CACHE_DIR)) {
    throw new Error(`Antigravity Cache_Data directory not found: ${CACHE_DIR}`);
  }
  const candidates = fs.readdirSync(CACHE_DIR)
    .filter((f) => f.startsWith('f_'))
    .map((f) => {
      const p = path.join(CACHE_DIR, f);
      const st = fs.statSync(p);
      return { f, p, size: st.size, mtimeMs: st.mtimeMs };
    })
    .filter((item) => item.size >= 4000 && item.size <= 1500000)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const item of candidates) {
    if (compiledTailwindCss && jetboxCss) break;
    try {
      const raw = fs.readFileSync(item.p);
      const text = (raw[0] === 0x1f && raw[1] === 0x8b)
        ? zlib.gunzipSync(raw).toString('utf8')
        : raw.toString('utf8');
      if (text.includes('createElement(')) continue; // skip JS bundles
      if (!compiledTailwindCss && text.includes('.agy-shell') && text.includes('--shell-canvas') && text.includes('browser-hole')) {
        compiledTailwindCss = text;
        twFile = item.f;
      } else if (!jetboxCss && text.includes('--syntax-punctuation') && text.includes('.theme-dark') && !text.includes('.agy-shell')) {
        jetboxCss = text;
        jbFile = item.f;
      }
    } catch {
      // skip non-gzip/binary cache items
    }
  }
  if (!compiledTailwindCss || !jetboxCss) {
    throw new Error(`Failed to locate latest Antigravity CSS cache (tw=${twFile}, jb=${jbFile})`);
  }
  console.log(`Loaded latest Antigravity CSS cache: tailwind=${twFile} (${compiledTailwindCss.length}B), jetbox=${jbFile} (${jetboxCss.length}B)`);
  return { compiledTailwindCss, jetboxCss };
}

const { compiledTailwindCss, jetboxCss } = discoverLatestCachedCss();

const HARNESS_HTML = `<!doctype html>
<html lang="zh-CN" class="dark theme-dark">
<head>
  <meta charset="utf-8" />
  <title>Antigravity Hub Verification Harness</title>
  <link rel="stylesheet" href="/compiled_tailwind.css" />
  <link rel="stylesheet" href="/jetbox.css" />
  <style>
    html, body, #root { width: 100%; height: 100%; margin: 0; padding: 0; overflow: hidden; }
    .mock-shell { display: flex; flex-direction: column; width: 100%; height: 100%; }
    .mock-topbar { height: 38px; display: flex; align-items: center; justify-content: space-between; padding: 0 14px; font-size: 12px; color: var(--muted-foreground); }
    .mock-split { flex: 1; min-height: 0; display: flex; }
    .mock-sidebar { width: 256px; flex-shrink: 0; display: flex; flex-direction: column; padding: 10px 10px 12px; gap: 6px; }
    .mock-sidebar-item { position: relative; display: flex; align-items: center; justify-content: space-between; padding: 8px 11px; border-radius: 9px; font-size: 13px; color: var(--foreground); cursor: pointer; }
    .mock-main-wrap { flex: 1; min-width: 0; display: flex; flex-direction: row; padding: 0 8px 8px 0; gap: 6px; }
    .mock-sheet-body { flex: 1; min-height: 0; display: flex; flex-direction: column; position: relative; }
    .mock-side-panel { width: 340px; flex-shrink: 0; display: flex; flex-direction: column; padding: 14px; }
    .mock-chat-scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 20px 32px 140px; position: relative; }
    .mock-chat-col { max-width: 780px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
    .mock-composer-dock { position: absolute; left: 0; right: 0; bottom: 18px; display: flex; justify-content: center; padding: 0 24px; pointer-events: none; }
    .mock-composer-inner { width: 100%; max-width: 760px; pointer-events: auto; padding: 5px; }
    .mock-composer-card { padding: 13px 16px 10px; display: flex; flex-direction: column; gap: 10px; }
    .mock-home-wrap { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: space-between; padding: 96px 24px 30px; }
    .mock-split-panes { flex: 1; min-height: 0; display: flex; gap: 8px; padding: 8px; }
    .mock-tiling-pane { flex: 1; min-width: 0; position: relative; padding: 20px; border-radius: 12px; display: flex; flex-direction: column; gap: 12px; }
    .hidden-view { display: none !important; }
  </style>
</head>
<body class="dark dark-theme theme-dark theme-standalone" data-agy-theme data-agy-home-glow data-agy-font="inter">
  <div id="root">
    <div class="agy-shell mock-shell">
      <div class="mock-topbar bg-[var(--shell-canvas)]" data-main-content-header="true">
        <div style="display:flex;align-items:center;gap:10px;">
          <strong style="color:var(--foreground);font-weight:600;letter-spacing:-0.01em;">Antigravity</strong>
          <span style="opacity:0.65;">~/workspace</span>
        </div>
        <div style="display:flex;align-items:center;gap:12px;">
          <span>Gemini 4 Neon</span>
          <span style="color:var(--primary);">● Connected</span>
        </div>
      </div>

      <div id="inset-shell" class="agy-inset-shell browser-hole-ancestor bg-[var(--shell-canvas)] mock-split" style="flex:1;min-height:0;">
        <div data-split-root="true" data-testid="sidebar-split" style="display:flex;flex:1;min-width:0;min-height:0;">
          <div id="sidebar-col" class="mock-sidebar" style="--color-sidebar:var(--shell-canvas);--sidebar:var(--shell-canvas);">
            <div style="padding:4px 8px 8px;font-size:11px;font-weight:600;color:var(--muted-foreground);text-transform:uppercase;letter-spacing:0.06em;">工作区 · Projects</div>
            <div class="agy-sidebar-row mock-sidebar-item" data-selected="true">
              <span>Antigravity 主题美化方案</span>
              <span class="agy-status-overflow" id="sidebar-status-overflow" style="font-size:11px;padding:1px 6px;border-radius:6px;">+2</span>
            </div>
            <div class="agy-sidebar-row mock-sidebar-item" data-testid="conversation-row-history">
              <span>本地图库 4K 画廊整理</span>
              <div class="agy-row-actions" id="history-row-actions" style="position:relative;padding:0 6px;">⋯</div>
              <span class="agy-status-overflow" id="history-status-overflow" style="font-size:11px;padding:1px 6px;border-radius:6px;">+1</span>
            </div>
            <div class="agy-sidebar-row mock-sidebar-item">
              <span>Nocturne 暗夜绯金色板调校</span>
            </div>
            <div data-testid="conversation-list-sidebar" class="bg-sidebar" style="flex:1;"></div>
            <div class="agy-sidebar-raised" style="padding:9px 12px;border-radius:10px;font-size:12px;display:flex;justify-content:space-between;color:var(--secondary-foreground);">
              <span>⚙ Settings</span>
              <span style="color:var(--muted-foreground);">v2.41.1</span>
            </div>
          </div>

          <div id="main-sheet" class="agy-sheet browser-hole-ancestor mock-main-wrap" data-sheet-inset="true">
            <div id="main-content-body" data-main-content-body="true" class="mock-sheet-body">
              <!-- ACTIVE CHAT VIEW -->
              <div id="view-chat" class="mock-chat-scroll bg-background" data-testid="autoscroll-viewport">
                <!-- Regression probes inside [data-main-content-body]: MUST NOT be wiped transparent -->
                <div id="probe-sticky" class="sticky top-0 z-10 bg-background border-b border-border" style="padding:6px 10px;font-size:12px;margin-bottom:10px;">Sticky Bar Probe</div>
                <div class="mock-chat-col">
                  <div style="display:flex;gap:10px;align-items:center;position:relative;flex-wrap:wrap;">
                    <div id="probe-surface-opaque" class="surface-opaque bg-background border rounded-xl" style="padding:8px 12px;font-size:12px;">Opaque Surface Card</div>
                    <button id="probe-rounded-badge" class="rounded-full bg-background border" style="padding:4px 10px;font-size:11px;">× Badge</button>
                    <div id="probe-browser-hole-opaque" class="browser-hole-opaque" style="padding:6px 10px;font-size:11px;">Hole Opaque Mask</div>
                    <div style="position:relative;width:120px;height:28px;">
                      <div id="probe-abs-overlay" class="absolute inset-0 bg-background" style="font-size:10px;display:flex;align-items:center;justify-content:center;">Abs Overlay</div>
                    </div>
                    <div id="probe-terminal-card" class="group/terminal-card rounded-lg border shadow-sm bg-background" style="padding:4px 8px;font-size:11px;">Terminal Card</div>
                    <div id="probe-agy-pill" class="agy-pill bg-background border border-border rounded-lg" style="padding:4px 8px;font-size:11px;">Pill</div>
                    <div id="probe-select-trigger" class="agy-select-trigger rounded-lg border border-border bg-background" style="padding:4px 8px;font-size:11px;">Select</div>
                    <div id="probe-toolbar-border" class="flex h-8 items-center border-b bg-background" style="padding:0 8px;font-size:11px;">Toolbar</div>
                    <div id="probe-aux-drawer" class="aux-drawer-popup rounded-t-2xl border-t border-x border-border bg-background" style="padding:4px 8px;font-size:11px;">Aux Drawer</div>
                  </div>

                  <div data-testid="user-input-step" style="display:flex;justify-content:flex-end;">
                    <div class="agy-user-bubble-frame" style="max-width:78%;">
                      <div id="user-bubble" class="agy-user-bubble agy-user-bubble-tinted" style="padding:11px 15px;font-size:14px;line-height:1.55;">
                        我想美化 Antigravity 主题，用我的 <code>claude-lady-nocturne-4k-v2.png</code> 做一套平衡沉浸风格。
                      </div>
                    </div>
                  </div>

                  <div data-testid="agent-message-bubble" data-markdown-root="true" style="display:flex;flex-direction:column;gap:12px;font-size:14px;line-height:1.68;">
                    <h2 style="margin:0;font-size:18px;font-weight:650;">Antigravity Dream Studio · 零侵入原生引导方案</h2>
                    <p style="margin:0;">
                      已通过 <code>resources/app/bootstrap.js</code> 零侵入引导层挂载，原版 <code>app.asar</code> 保持 100% 字节未改动。
                    </p>
                    <pre class="code-block language-js" style="padding:14px 16px;margin:0;overflow:auto;font-size:12.5px;line-height:1.55;"><code class="language-js"><span class="token comment">// Prism 19-token audit</span>
<span class="token keyword">const</span> <span class="token variable">scheme</span> <span class="token operator">=</span> <span class="token string">'agy-theme'</span><span class="token punctuation">;</span>
<span class="token tag">&lt;div</span> <span class="token attr-name">data-mode</span><span class="token operator">=</span><span class="token attr-value">"dream"</span><span class="token tag">&gt;</span><span class="token builtin">Array</span><span class="token punctuation">.</span><span class="token function">from</span><span class="token punctuation">(</span><span class="token constant">MAX</span><span class="token punctuation">)</span> <span class="token regex">/dream/g</span> <span class="token deleted">-old</span> <span class="token inserted">+new</span><span class="token tag">&lt;/div&gt;</span></code></pre>
                    <div class="agy-card" style="padding:12px 14px;border:1px solid var(--card-border);display:flex;justify-content:space-between;align-items:center;">
                      <div>
                        <div style="font-weight:600;font-size:13px;">快捷键控制</div>
                        <div style="font-size:12px;color:var(--muted-foreground);">Alt+T 打开 Dream Studio · Alt+P 切换 Peek 原画</div>
                      </div>
                      <span style="padding:4px 10px;border-radius:999px;background:var(--primary);color:var(--primary-foreground);font-size:12px;font-weight:600;">已就绪</span>
                    </div>
                  </div>
                </div>

                <!-- Bottom terminal panel sidebar probe -->
                <div data-testid="bottom-terminal-panel" style="margin-top:14px;border-radius:10px;padding:8px;display:flex;gap:8px;">
                  <div id="probe-term-sidebar" data-testid="bottom-terminal-panel-sidebar" class="bg-background" style="width:140px;padding:6px;font-size:11px;">Terminal Sidebar</div>
                  <div style="flex:1;font-size:11px;color:var(--muted-foreground);">PS C:\\workspace&gt;</div>
                </div>

                <div class="mock-composer-dock">
                  <div class="surface-composer mock-composer-inner" data-testid="agent-input-box">
                    <div class="surface-composer-card mock-composer-card">
                      <div style="color:var(--placeholder);font-size:14px;">输入指令，或按 Alt+T 实时调节阅读遮罩与画面焦点...</div>
                      <div data-testid="input-box-bottom-toolbar" style="display:flex;justify-content:space-between;align-items:center;">
                        <div style="display:flex;gap:8px;font-size:12px;color:var(--muted-foreground);">
                          <span>+ 添加上下文</span>
                          <span>· Gemini 4 Neon (XHigh)</span>
                        </div>
                        <button class="agy-send-button" style="border:0;padding:6px 14px;border-radius:999px;background:var(--primary);color:var(--primary-foreground);font-size:12px;font-weight:600;">发送</button>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <!-- HOME / EMPTY VIEW -->
              <div id="view-home" class="agy-home mock-home-wrap hidden-view">
                <div style="text-align:center;">
                  <h1 class="home-greeting-title" style="margin:0;font-size:32px;font-weight:500;letter-spacing:-0.02em;">晚安，准备好创作了吗？</h1>
                  <p style="margin:10px 0 0;font-size:14px;color:var(--secondary-foreground);">Nocturne · 暗夜绯金 · 按 Alt+P 随时纯享完整原画</p>
                </div>
                <div style="width:100%;max-width:720px;">
                  <div class="surface-composer mock-composer-inner" style="max-width:none;">
                    <div class="surface-composer-card mock-composer-card">
                      <div style="color:var(--placeholder);font-size:14px;">向 Antigravity 提问或开始新任务...</div>
                      <div style="display:flex;justify-content:space-between;align-items:center;">
                        <span style="font-size:12px;color:var(--muted-foreground);">~/workspace</span>
                        <button class="agy-send-button" style="border:0;padding:6px 14px;border-radius:999px;background:var(--primary);color:var(--primary-foreground);font-size:12px;font-weight:600;">开始对话</button>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <!-- SPLIT-PANE VIEW -->
              <div id="view-split" class="mock-split-panes hidden-view">
                <div id="split-pane-chat" data-tiling-pane="top" class="mock-tiling-pane">
                  <div id="split-pane-chat-inner" data-pane-id="pane-chat" style="display:flex;flex-direction:column;gap:8px;flex:1;">
                    <div style="font-weight:600;">Split Pane · Chat</div>
                    <p style="margin:0;color:var(--secondary-foreground);font-size:13px;">Single scrim only; parent [data-main-content-body] must have backgroundImage: none.</p>
                  </div>
                </div>
                <div id="split-pane-home" data-tiling-pane="top" class="mock-tiling-pane">
                  <div id="split-pane-home-pane" data-pane-id="pane-home" style="display:flex;flex-direction:column;flex:1;">
                    <div id="split-pane-home-inner" style="padding:24px;text-align:center;">
                      <h1 class="home-greeting-title" style="margin:0;font-size:20px;">Split Pane · Home</h1>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <!-- RIGHT SIDE PANEL (used to test Browser Hole isolation!) -->
            <div id="side-panel-body" data-side-panel-body="true" class="mock-side-panel hidden-view">
              <div id="browser-hole-view" data-browser-hole="false" style="flex:1;display:flex;align-items:center;justify-content:center;border:1px dashed var(--border);border-radius:10px;color:var(--muted-foreground);font-size:13px;">
                Embedded Browser Hole Region
              </div>
            </div>
          </div>
        </div>

        <!-- Real Antigravity 2.41.x top-right inset cluster (aux-sidebar + window-controls-reserve) -->
        <div id="top-right-cluster" class="absolute right-0 z-50 flex items-center shrink-0" style="height:36px;top:0;padding-top:4px;">
          <div id="top-right-aux-wrap" class="relative flex items-center gap-1 bg-[var(--shell-canvas)]" style="padding:0 4px;">
            <button id="btn-toggle-max" type="button" data-testid="toggle-maximize-pane" class="bg-transparent border-none text-secondary-foreground" style="width:28px;height:28px;"><span>▢</span></button>
            <button id="btn-toggle-aux" type="button" data-testid="toggle-aux-sidebar" class="bg-transparent border-none text-secondary-foreground" style="width:28px;height:28px;"><span>◫</span></button>
          </div>
          <div id="top-right-win-reserve" aria-hidden="true" data-testid="window-controls-reserve" class="shrink-0 self-start bg-[var(--shell-canvas)]" style="width:108px;height:36px;margin-top:-4px;"></div>
        </div>
      </div>
    </div>

    <!-- Real portaled custom-window-controls (fixed top-0 right-0; Close wraps svg inside red-hover span pill) -->
    <div id="custom-window-controls" data-testid="custom-window-controls" data-window-controls="" class="fixed top-0 right-0 flex items-center justify-end gap-0.5 pr-2" style="height:36px;padding-top:4px;z-index:9000;">
      <button type="button" data-testid="window-control-minimize" class="h-7 w-7 flex items-center justify-center rounded-lg border-none bg-transparent text-secondary-foreground"><svg width="10" height="10" viewBox="0 0 10 10"><path d="M1 5h8" stroke="currentColor"/></svg></button>
      <button type="button" data-testid="window-control-maximize" class="h-7 w-7 flex items-center justify-center rounded-lg border-none bg-transparent text-secondary-foreground"><svg width="10" height="10" viewBox="0 0 10 10"><rect x="1.5" y="1.5" width="7" height="7" fill="none" stroke="currentColor"/></svg></button>
      <button type="button" data-testid="window-control-close" class="group h-7 w-7 flex items-center justify-center border-none bg-transparent text-secondary-foreground"><span id="close-hover-pill" class="h-7 w-7 flex items-center justify-center rounded-lg"><svg id="close-glyph-svg" width="10" height="10" viewBox="0 0 10 10"><path d="M2 2l6 6M8 2l-6 6" stroke="currentColor"/></svg></span></button>
    </div>

    <!-- Drawer browser-hole mock structure -->
    <div id="mobile-layout" data-testid="mobile-layout" class="browser-hole-ancestor hidden-view" style="position:fixed;inset:0;pointer-events:none;">
      <div id="aux-drawer-backdrop" class="aux-drawer-backdrop" style="position:fixed;inset:0;"></div>
    </div>

    <!-- Native bottom-3 right-3 Toast viewport probe (must NOT collide with Dream Studio .corner-dock!) -->
    <div id="native-toast-viewport" class="toast-viewport fixed bottom-3 right-3" style="width:360px;min-height:64px;z-index:7000;pointer-events:none;">
      <div id="probe-agy-toast" class="agy-toast border rounded-xl" style="padding:10px 14px;font-size:12px;">Native Toast Probe</div>
    </div>

    <!-- Hidden widgets probe (tip-card, typeahead-popover, standalone listbox) -->
    <div id="widget-probes" class="hidden-view" style="position:fixed;left:280px;top:60px;display:flex;gap:12px;z-index:4000;">
      <div id="probe-tip-card" class="agy-tip-card border" style="padding:10px 14px;">Tip Card</div>
      <div id="probe-typeahead" class="typeahead-popover border" style="padding:10px 14px;">@mentions</div>
      <div id="probe-standalone-listbox" role="listbox" style="padding:8px;">Standalone Listbox</div>
    </div>
  </div>

  <!-- Base-UI Portal Settings Modal (direct child of body, testing centering & zero double-stack!) -->
  <div id="base-ui-portal" class="hidden-view" style="position:fixed;inset:0;z-index:5000;display:flex;align-items:center;justify-content:center;">
    <div id="settings-dialog" role="dialog" class="agy-dialog bg-background settings-modal-container" style="width:820px;height:520px;display:flex;flex-direction:row;overflow:hidden;border-radius:16px;border:1px solid var(--border);">
      <div id="settings-sidebar" data-testid="settings-sidebar" style="width:220px;padding:16px;">
        <div style="font-weight:600;margin-bottom:8px;">Settings</div>
        <div id="nested-listbox" role="listbox" style="padding:6px;background:transparent;">Nested Listbox</div>
      </div>
      <div id="settings-main-scroller" data-testid="settings-main-scroller" style="flex:1;padding:20px;overflow:auto;">
        <h3 style="margin:0 0 8px;">Appearance</h3>
        <p style="margin:0;color:var(--secondary-foreground);font-size:13px;">Settings content must not double-stack semi-transparent layers over .agy-dialog.</p>
      </div>
    </div>
  </div>

  <script>
    // Simulate Antigravity 2.41.x's real inline Onyx dark theme variables on documentElement!
    const rootStyle = document.documentElement.style;
    rootStyle.setProperty('--background', '#070708');
    rootStyle.setProperty('--shell', '#111114');
    rootStyle.setProperty('--sidebar', '#111114');
    rootStyle.setProperty('--card', '#131317');
    rootStyle.setProperty('--foreground', '#FFFFFF');
    rootStyle.setProperty('--primary', '#2F71E3');
    rootStyle.setProperty('--primary-foreground', '#FFFFFF');
    rootStyle.setProperty('--onyx-frame', '#0D0D11');
    rootStyle.setProperty('--onyx-raised', '#15151A');

    // Host page Escape listener to prove Dream Studio Escape does NOT leak into Antigravity!
    window.__hostEscapeHits = 0;
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') window.__hostEscapeHits += 1;
    });

    window.__switchMockView = (mode) => {
      const chat = document.getElementById('view-chat');
      const home = document.getElementById('view-home');
      const split = document.getElementById('view-split');
      const splitHomeInner = document.getElementById('split-pane-home-inner');
      const insetShell = document.getElementById('inset-shell');
      const sidePanel = document.getElementById('side-panel-body');
      chat.classList.add('hidden-view');
      home.classList.add('hidden-view');
      home.classList.remove('agy-home');
      split.classList.add('hidden-view');
      splitHomeInner.classList.remove('agy-home');
      insetShell.removeAttribute('data-split-panes');
      sidePanel.classList.add('hidden-view');

      if (mode === 'home') {
        home.classList.remove('hidden-view');
        home.classList.add('agy-home');
      } else if (mode === 'split') {
        insetShell.setAttribute('data-split-panes', 'true');
        split.classList.remove('hidden-view');
        splitHomeInner.classList.add('agy-home');
      } else if (mode === 'browser-hole') {
        chat.classList.remove('hidden-view');
        sidePanel.classList.remove('hidden-view');
      } else {
        chat.classList.remove('hidden-view');
      }
    };
    window.__switchMockView('chat');
  </script>
</body>
</html>`;

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

class SimpleCdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 1;
    this.pending = new Map();
    this.consoleErrors = [];
  }
  async open() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', () => reject(new Error('CDP WS open failed')), { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        this.consoleErrors.push(msg.params?.exceptionDetails?.text || 'Exception');
      }
    });
    await this.send('Runtime.enable');
    await this.send('Page.enable');
  }
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = this.id++;
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 15000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(t); resolve(v); },
        reject: (e) => { clearTimeout(t); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return res.result?.value;
  }
  async screenshot(filePath) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(filePath, Buffer.from(data, 'base64'));
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

const server = http.createServer((req, res) => {
  if (req.url === '/compiled_tailwind.css') {
    res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
    res.end(compiledTailwindCss);
    return;
  }
  if (req.url === '/jetbox.css') {
    res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
    res.end(jetboxCss);
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'self' 'unsafe-inline'; img-src 'self' data: blob:;",
  });
  res.end(HARNESS_HTML);
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const httpPort = server.address().port;
const cdpPort = 19336 + Math.floor(Math.random() * 500);
const tempProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-dream-verify-'));
fs.writeFileSync(
  path.join(tempProfile, 'app_storage.json'),
  JSON.stringify({ 'ide-install-wizard-shown': 'true' }),
  'utf8',
);

const iso = createIsolatedThemeRoot();
const statusPath = path.join(iso.tempRoot, 'cache', 'runtime-status.json');
const sandbox = createElectronTestSandbox(iso.tempRoot);

// Record live config snapshot BEFORE running to prove 100% zero mutation of live config.json
const liveConfigPath = path.join(REAL_THEME_ROOT, 'config.json');
const liveConfigBefore = fs.existsSync(liveConfigPath) ? fs.readFileSync(liveConfigPath, 'utf8') : null;

console.log(`Launching sandboxed Antigravity.exe with isolated THEME_ROOT=${iso.tempRoot} (samples=${iso.linkedSamples}, DEV_URL=http://127.0.0.1:${httpPort}/)...`);
const child = spawn(
  sandbox.exePath,
  [
    `--user-data-dir=${tempProfile}`,
    `--remote-debugging-port=${cdpPort}`,
    '--remote-debugging-address=127.0.0.1',
  ],
  {
    env: {
      ...process.env,
      DEV_URL: `http://127.0.0.1:${httpPort}/`,
      AGY_THEME_ROOT: iso.tempRoot,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
);

let stderrBuf = '';
child.stderr.on('data', (d) => { stderrBuf += d.toString(); });

let cdp = null;
try {
  const deadline = Date.now() + 25000;
  let target = null;
  while (Date.now() < deadline) {
    try {
      const list = await fetchJson(`http://127.0.0.1:${cdpPort}/json/list`);
      target = list.find((t) => t.type === 'page' && t.url && t.url.startsWith(`http://127.0.0.1:${httpPort}`));
      if (target) break;
    } catch {}
    await sleep(300);
  }
  if (!target) {
    throw new Error(`Timed out waiting for Antigravity Hub target. stderr=${stderrBuf.slice(0, 600)}`);
  }

  cdp = new SimpleCdp(target.webSocketDebuggerUrl);
  await cdp.open();
  await sleep(1400);

  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await sleep(400);

  // 1. Runtime status + startup orphan cleanup + lookbook .thumbs/.index.js generation
  assert(fs.existsSync(statusPath), 'runtime-status.json was not written in isolated THEME_ROOT');
  const runtimeStatus = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
  assert(runtimeStatus.isPackaged === true, 'Expected app.isPackaged === true');
  assert(runtimeStatus.schemeRegistered === true, 'Expected schemeRegistered === true');
  assert(!fs.existsSync(path.join(iso.tempRoot, 'cache', 'thumbs', 'deadbeeforphan01.jpg')), 'Orphan thumb in cache/thumbs was NOT pruned on startup');
  assert(!fs.existsSync(path.join(iso.mockLibDir, '.thumbs', 'orphanlookbook01.jpg')), 'Orphan thumb in library/.thumbs was NOT pruned by syncLookbookIndex');
  assert(fs.existsSync(path.join(iso.mockLibDir, '.index.js')), 'syncLookbookIndex did not generate library/.index.js');
  const generatedThumbFiles = fs.readdirSync(path.join(iso.mockLibDir, '.thumbs'));
  assert(generatedThumbFiles.length >= iso.linkedSamples, `Expected >=${iso.linkedSamples} generated lookbook thumbs, got ${generatedThumbFiles.length}`);
  console.log(`[PASS 1] Startup status, cache/thumbs prune, and lookbook .thumbs (${generatedThumbFiles.length}) verified`);

  // 2. Core DOM cascade, 19 Prism --syntax-* tokens, --shell-canvas override, and [P0-2] narrow transparency
  const coreAudit = await cdp.eval(`(async () => {
    const cs = getComputedStyle(document.body);
    const shellCs = getComputedStyle(document.querySelector('.agy-shell'));
    const insetCs = getComputedStyle(document.getElementById('inset-shell'));
    const beforeCs = getComputedStyle(document.body, '::before');
    const stateRes = await fetch('agy-theme://local/api/state').then(r => r.json());
    const galleryRes = await fetch('agy-theme://local/api/gallery').then(r => r.json());
    const activePreset = stateRes.presets.find(p => p.id === stateRes.activeId);
    const imgLoad = await new Promise((resolve) => {
      const im = new Image();
      im.onload = () => resolve({ ok: true, w: im.naturalWidth, h: im.naturalHeight });
      im.onerror = () => resolve({ ok: false });
      im.src = activePreset.wallpaperUrl;
    });
    const syntaxVars = [
      '--syntax-default-fg', '--syntax-comment', '--syntax-punctuation', '--syntax-property',
      '--syntax-deleted', '--syntax-inserted', '--syntax-tag', '--syntax-constant',
      '--syntax-number', '--syntax-string', '--syntax-attr-name', '--syntax-builtin',
      '--syntax-operator', '--syntax-variable', '--syntax-attr-value', '--syntax-keyword',
      '--syntax-function', '--syntax-class-name', '--syntax-regex',
    ];
    const missingSyntax = syntaxVars.filter(v => !cs.getPropertyValue(v).trim());
    const probeBgs = {
      surfaceOpaque: getComputedStyle(document.getElementById('probe-surface-opaque')).backgroundColor,
      stickyBar: getComputedStyle(document.getElementById('probe-sticky')).backgroundColor,
      absOverlay: getComputedStyle(document.getElementById('probe-abs-overlay')).backgroundColor,
      roundedBadge: getComputedStyle(document.getElementById('probe-rounded-badge')).backgroundColor,
      termSidebar: getComputedStyle(document.getElementById('probe-term-sidebar')).backgroundColor,
      terminalCard: getComputedStyle(document.getElementById('probe-terminal-card')).backgroundColor,
      agyPill: getComputedStyle(document.getElementById('probe-agy-pill')).backgroundColor,
      selectTrigger: getComputedStyle(document.getElementById('probe-select-trigger')).backgroundColor,
      toolbarBorder: getComputedStyle(document.getElementById('probe-toolbar-border')).backgroundColor,
      auxDrawer: getComputedStyle(document.getElementById('probe-aux-drawer')).backgroundColor,
      autoscroll: getComputedStyle(document.getElementById('view-chat')).backgroundColor,
      topRightAuxWrap: getComputedStyle(document.getElementById('top-right-aux-wrap')).backgroundColor,
      topRightWinReserve: getComputedStyle(document.getElementById('top-right-win-reserve')).backgroundColor,
      topRightClosePillFilter: getComputedStyle(document.getElementById('close-hover-pill')).filter,
      topRightCloseGlyphFilter: getComputedStyle(document.getElementById('close-glyph-svg')).filter,
    };
    const host = document.getElementById('agy-dream-studio-host');
    const dockRect = host.shadowRoot.querySelector('[data-testid="dream-studio-dock"]').getBoundingClientRect();
    const toastRect = document.getElementById('native-toast-viewport').getBoundingClientRect();
    const dockOverlapsToast = !(
      dockRect.right <= toastRect.left ||
      dockRect.left >= toastRect.right ||
      dockRect.bottom <= toastRect.top ||
      dockRect.top >= toastRect.bottom
    );
    const rootCs = getComputedStyle(document.getElementById('root'));
    const rootTransition = rootCs.transitionProperty;
    const rootTransitionDur = rootCs.transitionDuration;
    const mainBodyChatBgImg = getComputedStyle(document.getElementById('main-content-body')).backgroundImage;
    return {
      attr: document.body.getAttribute('data-agy-dream'),
      bgVar: cs.getPropertyValue('--background').trim(),
      primaryVar: cs.getPropertyValue('--primary').trim(),
      shellCanvasOnShell: shellCs.getPropertyValue('--shell-canvas').trim(),
      sashLineOnInset: insetCs.getPropertyValue('--sash-line').trim(),
      sashGlowOnInset: insetCs.getPropertyValue('--sash-glow').trim(),
      beforeTransition: beforeCs.transitionProperty,
      mainBodyChatBgImg,
      missingSyntax,
      probeBgs,
      dockOverlapsToast,
      rootTransition,
      rootTransitionDur,
      imgLoad,
      galleryCount: galleryRes.items.length,
    };
  })()`);
  console.log('[AUDIT 2]', JSON.stringify(coreAudit, null, 2));
  assert(coreAudit.attr === 'active', 'Theme attribute not active');
  assert(coreAudit.bgVar.toLowerCase() === '#0d0914', `Expected #0d0914, got ${coreAudit.bgVar}`);
  assert(coreAudit.primaryVar.toLowerCase() === '#f09446', `Expected #f09446, got ${coreAudit.primaryVar}`);
  assert(coreAudit.shellCanvasOnShell.toLowerCase() === '#120d1b', `--shell-canvas shadowed on .agy-shell: ${coreAudit.shellCanvasOnShell}`);
  assert(coreAudit.sashLineOnInset.includes('240, 148, 70'), `--sash-line shadowed on .agy-inset-shell: ${coreAudit.sashLineOnInset}`);
  assert(coreAudit.sashGlowOnInset.includes('227, 93, 159'), `--sash-glow shadowed on .agy-inset-shell: ${coreAudit.sashGlowOnInset}`);
  assert(coreAudit.mainBodyChatBgImg.includes('linear-gradient(90deg'), `Chat view did not get directional chat scrim: ${coreAudit.mainBodyChatBgImg}`);
  assert(!coreAudit.beforeTransition.includes('filter'), `body::before still transitions filter: ${coreAudit.beforeTransition}`);
  assert(coreAudit.missingSyntax.length === 0, `Missing Prism syntax vars: ${coreAudit.missingSyntax.join(', ')}`);
  assert(coreAudit.probeBgs.surfaceOpaque !== 'rgba(0, 0, 0, 0)', '.surface-opaque was wiped transparent!');
  assert(coreAudit.probeBgs.stickyBar !== 'rgba(0, 0, 0, 0)', '.sticky.bg-background was wiped transparent!');
  assert(coreAudit.probeBgs.absOverlay !== 'rgba(0, 0, 0, 0)', '.absolute.inset-0.bg-background was wiped transparent!');
  assert(coreAudit.probeBgs.roundedBadge !== 'rgba(0, 0, 0, 0)', '.rounded-full.bg-background was wiped transparent!');
  assert(coreAudit.probeBgs.termSidebar !== 'rgba(0, 0, 0, 0)', 'bottom-terminal-panel-sidebar was wiped transparent!');
  assert(coreAudit.probeBgs.terminalCard !== 'rgba(0, 0, 0, 0)', 'group/terminal-card.bg-background was wiped transparent!');
  assert(coreAudit.probeBgs.agyPill !== 'rgba(0, 0, 0, 0)', '.agy-pill.bg-background was wiped transparent!');
  assert(coreAudit.probeBgs.selectTrigger !== 'rgba(0, 0, 0, 0)', '.agy-select-trigger.bg-background was wiped transparent!');
  assert(coreAudit.probeBgs.toolbarBorder !== 'rgba(0, 0, 0, 0)', '.border-b.bg-background toolbar was wiped transparent!');
  assert(coreAudit.probeBgs.auxDrawer !== 'rgba(0, 0, 0, 0)', '.aux-drawer-popup.bg-background was wiped transparent!');
  assert(coreAudit.probeBgs.autoscroll === 'rgba(0, 0, 0, 0)', 'autoscroll-viewport should be transparent');
  assert(coreAudit.probeBgs.topRightAuxWrap === 'rgba(0, 0, 0, 0)', `Top-right aux wrapper painted opaque box: ${coreAudit.probeBgs.topRightAuxWrap}`);
  assert(coreAudit.probeBgs.topRightWinReserve === 'rgba(0, 0, 0, 0)', `Top-right window-controls-reserve painted opaque box: ${coreAudit.probeBgs.topRightWinReserve}`);
  assert(coreAudit.probeBgs.topRightClosePillFilter === 'none', `Close hover pill <span> MUST NOT get drop-shadow: ${coreAudit.probeBgs.topRightClosePillFilter}`);
  assert(coreAudit.probeBgs.topRightCloseGlyphFilter.includes('drop-shadow'), `Top-right window control svg missing legibility drop-shadow: ${coreAudit.probeBgs.topRightCloseGlyphFilter}`);
  assert(!coreAudit.dockOverlapsToast, 'Corner dock overlaps native bottom-3 right-3 Toast viewport!');
  assert(coreAudit.rootTransitionDur === '0s' && !coreAudit.rootTransition.includes('opacity'), `Permanent transition still on body > #root: prop=${coreAudit.rootTransition} dur=${coreAudit.rootTransitionDur}`);
  assert(coreAudit.imgLoad?.ok && coreAudit.imgLoad.w === 2560, `Wallpaper load failed: ${JSON.stringify(coreAudit.imgLoad)}`);

  await cdp.screenshot(path.join(OUT_DIR, 'verify-1-chat.png'));

  // 3. Home showcase view
  await cdp.eval(`window.__switchMockView('home')`);
  await sleep(300);
  await cdp.screenshot(path.join(OUT_DIR, 'verify-2-home.png'));

  // 4. Split-pane double-darkening + safe="left"/"right" on [data-tiling-pane]
  const splitAudit = await cdp.eval(`(() => {
    window.__switchMockView('split');
    const bodyBgImg = getComputedStyle(document.getElementById('main-content-body')).backgroundImage;
    const chatPaneCenter = getComputedStyle(document.getElementById('split-pane-chat')).backgroundImage;
    const homePaneImg = getComputedStyle(document.getElementById('split-pane-home')).backgroundImage;
    document.body.setAttribute('data-agy-dream-safe', 'right');
    const chatPaneRight = getComputedStyle(document.getElementById('split-pane-chat')).backgroundImage;
    document.body.setAttribute('data-agy-dream-safe', 'center');
    return { bodyBgImg, chatPaneCenter, chatPaneRight, homePaneImg };
  })()`);
  assert(splitAudit.bodyBgImg === 'none', `Split-pane [data-main-content-body] double-paints scrim: ${splitAudit.bodyBgImg}`);
  assert(splitAudit.chatPaneCenter.includes('linear-gradient'), 'Split chat pane missing scrim');
  assert(splitAudit.chatPaneRight.includes('270deg'), `Split chat pane ignored safe="right": ${splitAudit.chatPaneRight}`);
  assert(splitAudit.homePaneImg.includes('radial-gradient'), 'Split home pane missing home showcase scrim');
  console.log('[PASS 4] Split-pane single-scrim + safeSide verified');

  // 5. [P0-1] 4-way Browser Hole isolation + Drawer Browser Hole + Peek over Browser Hole
  const holeAudit = await cdp.eval(`(() => {
    window.__switchMockView('browser-hole');
    const html = document.documentElement;
    const body = document.body;
    const inset = document.getElementById('inset-shell');
    const sheet = document.getElementById('main-sheet');
    const sidePanel = document.getElementById('side-panel-body');
    const mainBody = document.getElementById('main-content-body');
    const holeView = document.getElementById('browser-hole-view');
    const holeOpaque = document.getElementById('probe-browser-hole-opaque');
    holeView.setAttribute('data-browser-hole', 'true');
    for (const el of [html, body, inset, sheet, sidePanel]) el.setAttribute('data-has-browser-hole', 'true');

    const res = {
      htmlBg: getComputedStyle(html).backgroundColor,
      bodyBg: getComputedStyle(body).backgroundColor,
      beforeOpacity: getComputedStyle(body, '::before').opacity,
      beforeVis: getComputedStyle(body, '::before').visibility,
      holePaneBg: getComputedStyle(sidePanel).backgroundColor,
      holePaneImg: getComputedStyle(sidePanel).backgroundImage,
      nonHoleMainImg: getComputedStyle(mainBody).backgroundImage,
      holeOpaqueBg: getComputedStyle(holeOpaque).backgroundColor,
      holeTopRightWinReserve: getComputedStyle(document.getElementById('top-right-win-reserve')).backgroundColor,
      holeTopRightAuxWrap: getComputedStyle(document.getElementById('top-right-aux-wrap')).backgroundColor,
    };

    // Peek while browser hole is open MUST restore both opacity=1 AND visibility=visible
    window.__AGY_DREAM_STUDIO__.setPeek(true);
    res.peekBeforeOpacity = getComputedStyle(body, '::before').opacity;
    res.peekBeforeVis = getComputedStyle(body, '::before').visibility;
    res.peekHtmlBg = getComputedStyle(html).backgroundColor;
    window.__AGY_DREAM_STUDIO__.setPeek(false);

    // Drawer browser hole check (real Antigravity sets BOTH data-has-browser-hole="true" AND data-has-drawer-browser-hole="true" on body!)
    body.setAttribute('data-has-drawer-browser-hole', 'true');
    const mob = document.getElementById('mobile-layout');
    mob.classList.remove('hidden-view');
    res.drawerBackdropBg = getComputedStyle(document.getElementById('aux-drawer-backdrop')).backgroundColor;
    res.drawerMobBg = getComputedStyle(mob).backgroundColor;
    res.drawerMainBodyBg = getComputedStyle(mainBody).backgroundColor;
    res.drawerMainBodyImg = getComputedStyle(mainBody).backgroundImage;
    mob.classList.add('hidden-view');
    body.removeAttribute('data-has-drawer-browser-hole');

    // Split-pane browser hole check: non-hole [data-tiling-pane] > [data-pane-id] must stay transparent over fallback wallpaper!
    window.__switchMockView('split');
    const splitHomePane = document.getElementById('split-pane-home');
    const splitHomeInner = document.getElementById('split-pane-home-pane');
    splitHomePane.setAttribute('data-has-browser-hole', 'true');
    splitHomeInner.setAttribute('data-has-browser-hole', 'true');
    res.splitNonHoleTilingImg = getComputedStyle(document.getElementById('split-pane-chat')).backgroundImage;
    res.splitNonHolePaneIdBg = getComputedStyle(document.getElementById('split-pane-chat-inner')).backgroundColor;
    res.splitNonHolePaneIdImg = getComputedStyle(document.getElementById('split-pane-chat-inner')).backgroundImage;
    res.splitHoleTilingBg = getComputedStyle(splitHomePane).backgroundColor;
    res.splitHoleTilingImg = getComputedStyle(splitHomePane).backgroundImage;
    splitHomePane.removeAttribute('data-has-browser-hole');
    splitHomeInner.removeAttribute('data-has-browser-hole');
    window.__switchMockView('browser-hole');

    return res;
  })()`);
  await cdp.screenshot(path.join(OUT_DIR, 'verify-6-browser-hole.png'));
  await cdp.eval(`(() => {
    for (const el of [document.documentElement, document.body, document.getElementById('inset-shell'), document.getElementById('main-sheet'), document.getElementById('side-panel-body')]) {
      el.removeAttribute('data-has-browser-hole');
    }
    document.getElementById('browser-hole-view').setAttribute('data-browser-hole', 'false');
    window.__switchMockView('chat');
  })()`);
  console.log('[AUDIT 5 Browser Hole]', JSON.stringify(holeAudit, null, 2));
  assert(holeAudit.htmlBg === 'rgba(0, 0, 0, 0)', `html bg not transparent during browser hole: ${holeAudit.htmlBg}`);
  assert(holeAudit.bodyBg === 'rgba(0, 0, 0, 0)', `body bg not transparent during browser hole: ${holeAudit.bodyBg}`);
  assert(holeAudit.beforeOpacity === '0' && holeAudit.beforeVis === 'hidden', `body::before not hidden during hole`);
  assert(holeAudit.holePaneBg === 'rgba(0, 0, 0, 0)' && holeAudit.holePaneImg === 'none', `Hole pane painted over: bg=${holeAudit.holePaneBg} img=${holeAudit.holePaneImg}`);
  assert(holeAudit.nonHoleMainImg.includes('agy-theme://'), `Non-hole chat pane lost wallpaper during browser hole: ${holeAudit.nonHoleMainImg}`);
  assert(holeAudit.holeOpaqueBg !== 'rgba(0, 0, 0, 0)', `.browser-hole-opaque pierced during browser hole!`);
  assert(holeAudit.holeTopRightWinReserve !== 'rgba(0, 0, 0, 0)', `window-controls-reserve stayed transparent during browser hole!`);
  assert(holeAudit.holeTopRightAuxWrap !== 'rgba(0, 0, 0, 0)', `top-right aux wrapper stayed transparent during browser hole!`);
  assert(holeAudit.peekBeforeOpacity === '1' && holeAudit.peekBeforeVis === 'visible', `Peek failed over browser hole: op=${holeAudit.peekBeforeOpacity} vis=${holeAudit.peekBeforeVis}`);
  assert(holeAudit.drawerBackdropBg === 'rgba(0, 0, 0, 0)' && holeAudit.drawerMobBg === 'rgba(0, 0, 0, 0)', 'Drawer browser hole backdrop/mobile not transparent');
  assert(holeAudit.drawerMainBodyBg === 'rgba(0, 0, 0, 0)' && holeAudit.drawerMainBodyImg === 'none', `Drawer browser hole painted over [data-main-content-body]: bg=${holeAudit.drawerMainBodyBg} img=${holeAudit.drawerMainBodyImg}`);
  assert(holeAudit.splitNonHoleTilingImg.includes('agy-theme://'), `Split non-hole tiling pane missing fallback wallpaper: ${holeAudit.splitNonHoleTilingImg}`);
  assert(holeAudit.splitNonHolePaneIdBg === 'rgba(0, 0, 0, 0)' && holeAudit.splitNonHolePaneIdImg === 'none', `Split non-hole [data-pane-id] buried wallpaper: bg=${holeAudit.splitNonHolePaneIdBg} img=${holeAudit.splitNonHolePaneIdImg}`);
  assert(holeAudit.splitHoleTilingBg === 'rgba(0, 0, 0, 0)' && holeAudit.splitHoleTilingImg === 'none', `Split hole tiling pane painted over: bg=${holeAudit.splitHoleTilingBg} img=${holeAudit.splitHoleTilingImg}`);

  // 5b. @media (prefers-reduced-transparency: reduce) via CDP Emulation (including safeSide="left"!)
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-transparency', value: 'reduce' }] });
  await sleep(260);
  const reducedTransAudit = await cdp.eval(`(() => {
    document.body.setAttribute('data-agy-dream-safe', 'left');
    const mcb = getComputedStyle(document.getElementById('main-content-body'));
    const composerCard = getComputedStyle(document.querySelector('.surface-composer-card'));
    const dockCs = getComputedStyle(document.getElementById('agy-dream-studio-host').shadowRoot.querySelector('.corner-dock'));
    document.body.setAttribute('data-agy-dream-safe', 'center');
    return { mcbBg: mcb.backgroundColor, mcbImg: mcb.backgroundImage, composerBlur: composerCard.backdropFilter, dockOpacity: dockCs.opacity, dockBlur: dockCs.backdropFilter };
  })()`);
  await cdp.send('Emulation.setEmulatedMedia', { features: [] });
  console.log('[AUDIT 5b Reduced Transparency]', JSON.stringify(reducedTransAudit, null, 2));
  assert(reducedTransAudit.mcbBg === 'rgb(13, 9, 20)' && reducedTransAudit.mcbImg === 'none', `prefers-reduced-transparency defeated by safeSide=left: ${JSON.stringify(reducedTransAudit)}`);
  assert(reducedTransAudit.composerBlur === 'none', `Composer backdrop-filter not disabled in reduced transparency: ${reducedTransAudit.composerBlur}`);
  assert(reducedTransAudit.dockOpacity === '1' && reducedTransAudit.dockBlur === 'none', `Corner dock stayed translucent in reduced transparency: ${JSON.stringify(reducedTransAudit)}`);

  // 6. Settings Dialog, Base-UI centering, nested listbox, and native widget styling
  const modalAudit = await cdp.eval(`(() => {
    const portal = document.getElementById('base-ui-portal');
    const widgets = document.getElementById('widget-probes');
    portal.classList.remove('hidden-view');
    widgets.classList.remove('hidden-view');
    const dlg = document.getElementById('settings-dialog');
    const rect = dlg.getBoundingClientRect();
    const scrollerBg = getComputedStyle(document.getElementById('settings-main-scroller')).backgroundColor;
    const nestedLbBg = getComputedStyle(document.getElementById('nested-listbox')).backgroundColor;
    const standaloneLbBg = getComputedStyle(document.getElementById('probe-standalone-listbox')).backgroundColor;
    const toastBg = getComputedStyle(document.getElementById('probe-agy-toast')).backgroundColor;
    const tipBg = getComputedStyle(document.getElementById('probe-tip-card')).backgroundColor;
    const typeaheadBg = getComputedStyle(document.getElementById('probe-typeahead')).backgroundColor;
    const histActBefore = getComputedStyle(document.getElementById('history-row-actions'), '::before').backgroundImage;
    const overflowBg = getComputedStyle(document.getElementById('sidebar-status-overflow')).backgroundColor;
    return {
      centerXErr: Math.abs((rect.left + rect.width / 2) - window.innerWidth / 2),
      centerYErr: Math.abs((rect.top + rect.height / 2) - window.innerHeight / 2),
      scrollerBg,
      nestedLbBg,
      standaloneLbBg,
      toastBg,
      tipBg,
      typeaheadBg,
      histActBefore,
      overflowBg,
    };
  })()`);
  await cdp.screenshot(path.join(OUT_DIR, 'verify-7-settings-dialog.png'));
  await cdp.eval(`document.getElementById('base-ui-portal').classList.add('hidden-view'); document.getElementById('widget-probes').classList.add('hidden-view');`);
  console.log('[AUDIT 6 Modal & Widgets]', JSON.stringify(modalAudit, null, 2));
  assert(modalAudit.centerXErr <= 2 && modalAudit.centerYErr <= 2, `Base-UI dialog not centered: err=(${modalAudit.centerXErr}, ${modalAudit.centerYErr})`);
  assert(modalAudit.scrollerBg === 'rgba(0, 0, 0, 0)', `Settings scroller double-stacked over .agy-dialog: ${modalAudit.scrollerBg}`);
  assert(modalAudit.nestedLbBg === 'rgba(0, 0, 0, 0)', `Nested [role="listbox"] inside .agy-dialog was double-painted: ${modalAudit.nestedLbBg}`);
  assert(modalAudit.standaloneLbBg !== 'rgba(0, 0, 0, 0)', 'Standalone [role="listbox"] missing themed bg');
  assert(modalAudit.toastBg !== 'rgba(0, 0, 0, 0)' && modalAudit.tipBg !== 'rgba(0, 0, 0, 0)' && modalAudit.typeaheadBg !== 'rgba(0, 0, 0, 0)', 'Native toast/tip/typeahead missing themed bg');
  assert(modalAudit.histActBefore.includes('linear-gradient'), 'History row actions ::before fade mask missing');

  // 7. Dream Studio Drawer: Tune tab, keyboard slider focus retention, Gallery tab IME composition, and Escape non-propagation
  await cdp.eval(`window.__AGY_DREAM_STUDIO__.open();`);
  await sleep(400);
  await cdp.screenshot(path.join(OUT_DIR, 'verify-3-studio-tune.png'));

  const studioInteractionAudit = await cdp.eval(`(async () => {
    const host = document.getElementById('agy-dream-studio-host');
    const sr = host.shadowRoot;
    // A. Keyboard slider focus retention across config save + syncState
    const slider = sr.querySelector('input[data-slider="chatScrim"]');
    slider.focus();
    slider.value = '72';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise(r => setTimeout(r, 550));
    const sliderStillFocused = sr.activeElement === slider && slider.isConnected;
    const galleryTabRect = sr.querySelector('[data-act="tab-gallery"]').getBoundingClientRect();
    return {
      sliderStillFocused,
      tabX: galleryTabRect.left + galleryTabRect.width / 2,
      tabY: galleryTabRect.top + galleryTabRect.height / 2,
    };
  })()`);
  assert(studioInteractionAudit.sliderStillFocused, 'Keyboard slider lost focus on syncState!');

  // A2. Real Chromium mouse click on "作品画廊" tab right while slider has focus + deferredRender=true MUST succeed on first click!
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: studioInteractionAudit.tabX, y: studioInteractionAudit.tabY, button: 'left', clickCount: 1 });
  await sleep(40);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: studioInteractionAudit.tabX, y: studioInteractionAudit.tabY, button: 'left', clickCount: 1 });
  await sleep(800);

  const studioInteractionPart2 = await cdp.eval(`(async () => {
    const host = document.getElementById('agy-dream-studio-host');
    const sr = host.shadowRoot;
    const switchedToGalleryOnFirstClick = window.__AGY_DREAM_STUDIO__.getState().tab === 'gallery';

    // B. Test IME composition does NOT destroy input node AND Escape during IME does NOT close drawer!
    const searchInput = sr.querySelector('[data-role="gallery-search"]');
    searchInput.focus();
    searchInput.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    searchInput.value = 'long';
    searchInput.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
    const sameNodeDuringIme = sr.querySelector('[data-role="gallery-search"]') === searchInput && sr.activeElement === searchInput;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, isComposing: true }));
    const drawerStayedOpenDuringImeEsc = window.__AGY_DREAM_STUDIO__.getState().drawerOpen === true;
    searchInput.value = 'Claude';
    searchInput.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: 'Claude' }));
    const sameNodeAfterIme = sr.querySelector('[data-role="gallery-search"]') === searchInput && sr.activeElement === searchInput;
    const filteredCards = sr.querySelectorAll('.gallery-card').length;
    const hasAddFolderBtn = Boolean(sr.querySelector('[data-act="add-gallery-root"]'));
    const folderChipCount = sr.querySelectorAll('[data-role="gallery-folder-chips"] .folder-chip').length;
    // B2. Non-matching search must render empty-state cleanly without crashing render()
    searchInput.value = '___no_such_artwork_999___';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    const emptySearchRendered = (sr.querySelector('[data-role="gallery-results"]')?.textContent || '').includes('未匹配到相关作品');
    const emptySearchCards = sr.querySelectorAll('.gallery-card').length;
    searchInput.value = '';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    searchInput.blur();

    // C. Escape closes drawer WITHOUT leaking to host document listener
    window.__hostEscapeHits = 0;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    const drawerClosedByEsc = !window.__AGY_DREAM_STUDIO__.getState().drawerOpen;
    const hostHitsAfterDrawerEsc = window.__hostEscapeHits;

    // D. Escape exits Peek WITHOUT leaking to host document listener
    window.__AGY_DREAM_STUDIO__.setPeek(true);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    const peekClosedByEsc = !window.__AGY_DREAM_STUDIO__.getState().peek;
    const hostHitsAfterPeekEsc = window.__hostEscapeHits;

    // E. Pending saveTimer MUST be cancelled when clicking reset-preset so stale override does NOT re-apply!
    window.__AGY_DREAM_STUDIO__.open();
    sr.querySelector('[data-act="tab-tune"]').click();
    const s2 = sr.querySelector('input[data-slider="chatScrim"]');
    s2.value = '88';
    s2.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise(r => setTimeout(r, 80));
    sr.querySelector('[data-act="reset-preset"]').click();
    await new Promise(r => setTimeout(r, 500));
    const stAfterReset = await fetch('agy-theme://local/api/state').then(r => r.json());
    const resetNotClobbered = Math.abs(stAfterReset.effectiveComposition.chatScrim - 0.68) <= 0.025;
    window.__AGY_DREAM_STUDIO__.close();

    return {
      switchedToGalleryOnFirstClick,
      sameNodeDuringIme,
      drawerStayedOpenDuringImeEsc,
      sameNodeAfterIme,
      filteredCards,
      hasAddFolderBtn,
      folderChipCount,
      emptySearchRendered,
      emptySearchCards,
      drawerClosedByEsc,
      hostHitsAfterDrawerEsc,
      peekClosedByEsc,
      hostHitsAfterPeekEsc,
      resetNotClobbered,
    };
  })()`);
  console.log('[AUDIT 7 Studio UI Interaction]', JSON.stringify({ ...studioInteractionAudit, ...studioInteractionPart2 }, null, 2));
  assert(studioInteractionPart2.switchedToGalleryOnFirstClick, 'First click on Studio button was swallowed after keyboard slider syncState!');
  assert(studioInteractionPart2.sameNodeDuringIme && studioInteractionPart2.sameNodeAfterIme, 'Gallery search destroyed <input> during Chinese IME!');
  assert(studioInteractionPart2.hasAddFolderBtn && studioInteractionPart2.folderChipCount >= 1, 'Gallery folder manager button or chips missing!');
  assert(studioInteractionPart2.emptySearchRendered && studioInteractionPart2.emptySearchCards === 0, 'Empty-match gallery search failed to render clean empty state!');
  assert(studioInteractionPart2.drawerStayedOpenDuringImeEsc, 'Escape during IME composition closed the drawer!');
  assert(studioInteractionPart2.drawerClosedByEsc && studioInteractionPart2.hostHitsAfterDrawerEsc === 0, `Escape leaked past drawer: hits=${studioInteractionPart2.hostHitsAfterDrawerEsc}`);
  assert(studioInteractionPart2.peekClosedByEsc && studioInteractionPart2.hostHitsAfterPeekEsc === 0, `Escape leaked past Peek: hits=${studioInteractionPart2.hostHitsAfterPeekEsc}`);
  assert(studioInteractionPart2.resetNotClobbered, 'Stale saveTimer re-applied override after reset-preset!');

  // Capture Gallery tab screenshot & Peek screenshot
  await cdp.eval(`window.__AGY_DREAM_STUDIO__.open(); document.getElementById('agy-dream-studio-host').shadowRoot.querySelector('[data-act="tab-gallery"]').click();`);
  await sleep(600);
  await cdp.screenshot(path.join(OUT_DIR, 'verify-4-studio-gallery.png'));

  await cdp.eval(`window.__AGY_DREAM_STUDIO__.setPeek(true);`);
  await sleep(400);
  await cdp.screenshot(path.join(OUT_DIR, 'verify-5-peek.png'));
  await cdp.eval(`window.__AGY_DREAM_STUDIO__.setPeek(false);`);
  await sleep(300);

  // 8. Light preset native theme sync + Master OFF complete restore + cleanup
  const lightAndToggleAudit = await cdp.eval(`(async () => {
    const gallery = await fetch('agy-theme://local/api/gallery').then(r => r.json());
    const sample = gallery.items[0];
    const created = await fetch('agy-theme://local/api/create-preset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ galleryId: sample.id, name: 'Verify Light Mode', mode: 'light' }),
    }).then(r => r.json());
    await new Promise(r => setTimeout(r, 450));

    const html = document.documentElement;
    const body = document.body;
    // Simulate late React themeStore mount overwriting body classes back to dark while Light preset is active!
    body.classList.add('dark', 'dark-theme', 'theme-dark');
    body.classList.remove('light', 'theme-light');
    await new Promise(r => setTimeout(r, 80));

    const lightState = {
      createdOk: Boolean(created.ok),
      htmlHasLight: html.classList.contains('light') && html.classList.contains('theme-light') && !html.classList.contains('dark'),
      bodyHasLight: body.classList.contains('light') && body.classList.contains('theme-light') && !body.classList.contains('dark') && !body.classList.contains('dark-theme'),
      colorScheme: getComputedStyle(html).colorScheme,
      bubbleShadow: getComputedStyle(document.getElementById('user-bubble')).boxShadow,
      synPunctuation: getComputedStyle(body).getPropertyValue('--syntax-punctuation').trim(),
      synRegex: getComputedStyle(body).getPropertyValue('--syntax-regex').trim(),
    };
    return { createdId: created.preset?.id, lightState };
  })()`);
  await cdp.screenshot(path.join(OUT_DIR, 'verify-8-light-preset.png'));

  const restoreAudit = await cdp.eval(`(async (createdId) => {
    // Master OFF -> MUST restore original dark/theme-dark classes and clear ALL data-agy-dream-* attributes!
    await fetch('agy-theme://local/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    await new Promise(r => setTimeout(r, 400));
    const html = document.documentElement;
    const body = document.body;
    const offState = {
      htmlAttr: html.getAttribute('data-agy-dream'),
      bodyAttr: body.getAttribute('data-agy-dream'),
      bodyMode: body.getAttribute('data-agy-dream-mode'),
      bodySafe: body.getAttribute('data-agy-dream-safe'),
      bodyPeek: body.getAttribute('data-agy-dream-peek'),
      htmlRestoredDark: html.classList.contains('dark') && html.classList.contains('theme-dark') && !html.classList.contains('light'),
      bodyRestoredDark: body.classList.contains('dark') && body.classList.contains('theme-dark') && !body.classList.contains('light'),
      offBg: getComputedStyle(body).getPropertyValue('--background').trim(),
    };

    // Re-enable and delete temporary light preset
    await fetch('agy-theme://local/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    await new Promise(r => setTimeout(r, 350));
    const del = await fetch('agy-theme://local/api/delete-preset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ presetId: createdId }),
    }).then(r => r.json());
    await new Promise(r => setTimeout(r, 350));
    const stAfterDel = await fetch('agy-theme://local/api/state').then(r => r.json());
    const activeAfterDel = (stAfterDel.presets || []).find((p) => p.id === stAfterDel.activeId);
    return {
      offState,
      deletedOk: Boolean(del.ok),
      restoredPrimary: getComputedStyle(body).getPropertyValue('--primary').trim(),
      expectedPrimary: activeAfterDel?.palette?.primary || '',
    };
  })(${JSON.stringify(lightAndToggleAudit.createdId)})`);
  console.log('[AUDIT 8 Light & Master Restore]', JSON.stringify({ lightAndToggleAudit, restoreAudit }, null, 2));
  assert(lightAndToggleAudit.lightState.createdOk, 'Light preset creation failed');
  assert(lightAndToggleAudit.lightState.htmlHasLight && lightAndToggleAudit.lightState.bodyHasLight, 'Light preset did not sync html/body light classes');
  assert(lightAndToggleAudit.lightState.colorScheme.includes('light'), `Expected light color-scheme, got ${lightAndToggleAudit.lightState.colorScheme}`);
  assert(!lightAndToggleAudit.lightState.bubbleShadow.includes('0.46'), `Light bubble kept heavy dark shadow: ${lightAndToggleAudit.lightState.bubbleShadow}`);
  assert(Boolean(lightAndToggleAudit.lightState.synPunctuation && lightAndToggleAudit.lightState.synRegex), 'Light syntax vars missing');
  assert(restoreAudit.offState.htmlAttr === null && restoreAudit.offState.bodyAttr === null && restoreAudit.offState.bodySafe === null && restoreAudit.offState.bodyMode === null, `OFF left stale attributes: ${JSON.stringify(restoreAudit.offState)}`);
  assert(restoreAudit.offState.htmlRestoredDark && restoreAudit.offState.bodyRestoredDark, `OFF did not restore stock dark classes: ${JSON.stringify(restoreAudit.offState)}`);
  assert(restoreAudit.offState.offBg.toLowerCase() === '#070708', `OFF did not restore #070708, got ${restoreAudit.offState.offBg}`);
  assert(restoreAudit.deletedOk && restoreAudit.expectedPrimary && restoreAudit.restoredPrimary.toLowerCase() === restoreAudit.expectedPrimary.toLowerCase(), `Delete/restore failed: ${JSON.stringify(restoreAudit)}`);

  // 8b. Windows atomic renameSync watcher test on isolated config.json (must stay attached across 2 atomic renames!)
  const isoCfgPath = path.join(iso.tempRoot, 'config.json');
  const writeAtomicExternal = (mutator) => {
    const cur = JSON.parse(fs.readFileSync(isoCfgPath, 'utf8'));
    mutator(cur);
    const tmp = `${isoCfgPath}.ext.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cur, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, isoCfgPath);
  };
  await sleep(550); // ensure outside internal-write suppression window
  writeAtomicExternal((c) => { c.enabled = false; });
  await sleep(600);
  const afterAtomicOff = await cdp.eval(`document.body.getAttribute('data-agy-dream')`);
  writeAtomicExternal((c) => { c.enabled = true; });
  await sleep(600);
  const afterAtomicOn = await cdp.eval(`document.body.getAttribute('data-agy-dream')`);
  console.log('[AUDIT 8b Windows Atomic Rename Watcher]', { afterAtomicOff, afterAtomicOn });
  assert(afterAtomicOff === null && afterAtomicOn === 'active', `Windows atomic renameSync watcher detached: off=${afterAtomicOff}, on=${afterAtomicOn}`);

  // 9. Verify zero renderer exceptions AND zero mutation of live config.json
  assert(cdp.consoleErrors.length === 0, `Renderer exceptions detected: ${cdp.consoleErrors.join('; ')}`);
  const liveConfigAfter = fs.existsSync(liveConfigPath) ? fs.readFileSync(liveConfigPath, 'utf8') : null;
  assert(liveConfigBefore === liveConfigAfter, 'Live config.json was polluted by verify-live.mjs!');

  console.log('ALL LIVE ELECTRON VERIFICATION CHECKS PASSED (ZERO LIVE POLLUTION)!');
  console.log('Screenshots saved to:', OUT_DIR);
} finally {
  if (cdp) cdp.close();
  try { child.kill('SIGTERM'); } catch {}
  await sleep(600);
  try {
    if (!child.killed) {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    }
  } catch {}
  server.close();
  await sleep(700);
  try { fs.rmSync(tempProfile, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(sandbox.sandboxDir, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(iso.tempRoot, { recursive: true, force: true }); } catch {}
}

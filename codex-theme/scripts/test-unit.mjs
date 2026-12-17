#!/usr/bin/env node
/**
 * Comprehensive unit & edge-case tests for Codex Dream Studio.
 * 100% isolated (never mutates live config.json, presets/, gallery roots, or ~/.codex/).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const THEME_ROOT = path.resolve(__dirname, '..');

const palette = require('../engine/palette');
const { createGalleryManager } = require('../engine/gallery');
const { createPresetManager, resolveRealEsrgan } = require('../engine/presets');
const { buildDynamicVarsCss, loadCoreCss } = require('../engine/css-builder');
const { isCodexUiUrl, encodePowerShellCommand } = require('../engine/cdp-controller');
const {
  chooseFreeLoopbackPort,
  resolveCodexExecutable,
  resolveDefaultCodexUserDataDir,
  parseArgs,
  waitForRelaunchOrExit,
  commandLineHasProfile,
} = await import('./launch-codex-dream.mjs');

const ALL_37_CODEX_COLOR_TOKENS = [
  '--color-token-bg-fog',
  '--color-token-bg-primary',
  '--color-token-bg-secondary',
  '--color-token-bg-tertiary',
  '--color-token-border',
  '--color-token-border-default',
  '--color-token-border-heavy',
  '--color-token-border-light',
  '--color-token-charts-blue',
  '--color-token-description-foreground',
  '--color-token-diff-surface',
  '--color-token-dropdown-background',
  '--color-token-dropdown-border',
  '--color-token-dropdown-foreground',
  '--color-token-editor-find-match-background',
  '--color-token-editor-warning-foreground',
  '--color-token-focus-border',
  '--color-token-foreground',
  '--color-token-input-border',
  '--color-token-interactive-bg-secondary-hover',
  '--color-token-interactive-bg-secondary-selected',
  '--color-token-interactive-border-focus',
  '--color-token-interactive-label-accent-default',
  '--color-token-list-hover-background',
  '--color-token-main-surface-primary',
  '--color-token-on-accent',
  '--color-token-scrollbar-slider-active-background',
  '--color-token-scrollbar-slider-background',
  '--color-token-scrollbar-slider-hover-background',
  '--color-token-side-bar-background',
  '--color-token-text-code-block-background',
  '--color-token-text-inverted-static',
  '--color-token-text-link-foreground',
  '--color-token-text-primary',
  '--color-token-text-secondary',
  '--color-token-text-tertiary',
  '--color-token-theme-blue-text',
];

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err?.stack || err}`);
  }
}

console.log('=== Codex Dream Studio — Unit & Edge-Case Tests ===');

await test('Batch & VBS scripts are pure ASCII with strict CRLF line endings', () => {
  for (const rel of ['Stop-Codex-Dream.bat', path.join('scripts', 'launch-silent.vbs')]) {
    const buf = fs.readFileSync(path.join(THEME_ROOT, rel));
    assert.ok(buf.length > 50, `${rel} should not be empty`);
    for (let i = 0; i < buf.length; i += 1) {
      assert.ok(buf[i] <= 0x7f, `${rel} has non-ASCII byte 0x${buf[i].toString(16)} at offset ${i}`);
      if (buf[i] === 0x0a) {
        assert.equal(buf[i - 1], 0x0d, `${rel} has bare LF without CR at offset ${i}`);
      }
    }
  }
});

await test('palette.js handles empty, transparent, and malformed inputs gracefully', () => {
  const emptyRes = palette.extractPaletteFromPixels(new Uint8Array(0), 'dark');
  assert.match(emptyRes.palette.background, /^#[0-9a-f]{6}$/);
  assert.match(emptyRes.palette.primary, /^#[0-9a-f]{6}$/);

  const transparentPixels = new Uint8Array(4 * 100); // all alpha=0
  const transRes = palette.extractPaletteFromPixels(transparentPixels, 'light');
  assert.match(transRes.palette.background, /^#[0-9a-f]{6}$/);
  assert.match(transRes.palette.foreground, /^#[0-9a-f]{6}$/);

  assert.equal(palette.clamp('not-a-num', 0, 100, 42), 42);
  assert.equal(palette.clamp(-10, 0, 100, 42), 0);
  assert.equal(palette.clamp(999, 0, 100, 42), 100);
  assert.equal(palette.hexToRgb('bad'), null);
  assert.match(palette.slugify('纯中文标题'), /^theme-/);
  assert.equal(palette.slugify('  Hello_World!! 4K  '), 'hello-world-4k');
});

await test('palette.js RGBA vs BGRA extraction parity and dark/light contrast', () => {
  // Build synthetic 64x64 vibrant violet-blue + deep dark pixels
  const count = 64 * 64;
  const rgba = new Uint8Array(count * 4);
  const bgra = new Uint8Array(count * 4);
  for (let i = 0; i < count; i += 1) {
    const isHighlight = i % 3 === 0;
    const r = isHighlight ? 145 : 18;
    const g = isHighlight ? 90 : 12;
    const b = isHighlight ? 235 : 34;
    rgba[i * 4] = r;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = b;
    rgba[i * 4 + 3] = 255;
    bgra[i * 4] = b;
    bgra[i * 4 + 1] = g;
    bgra[i * 4 + 2] = r;
    bgra[i * 4 + 3] = 255;
  }
  const resRgba = palette.extractPaletteFromPixels(rgba, 'dark', { bgra: false });
  const resBgra = palette.extractPaletteFromPixels(bgra, 'dark', { bgra: true });
  assert.deepEqual(resRgba, resBgra, 'RGBA and BGRA extraction must be identical');

  const darkBg = palette.hexToRgb(resRgba.palette.background);
  const darkFg = palette.hexToRgb(resRgba.palette.foreground);
  assert.ok(palette.relativeLuminance(darkBg.r, darkBg.g, darkBg.b) < 0.08, 'Dark bg should be dark');
  assert.ok(palette.relativeLuminance(darkFg.r, darkFg.g, darkFg.b) > 0.70, 'Dark fg should be bright');

  const resLight = palette.extractPaletteFromPixels(rgba, 'light');
  const lightBg = palette.hexToRgb(resLight.palette.background);
  const lightFg = palette.hexToRgb(resLight.palette.foreground);
  assert.ok(palette.relativeLuminance(lightBg.r, lightBg.g, lightBg.b) > 0.72, 'Light bg should be bright');
  assert.ok(palette.relativeLuminance(lightFg.r, lightFg.g, lightFg.b) < 0.12, 'Light fg should be dark');
});

await test('isContainedPath blocks traversal and sibling prefix bypasses', () => {
  const base = path.join(os.tmpdir(), 'codex-theme-contain-test');
  assert.equal(palette.isContainedPath(base, path.join(base, 'a', 'b.webp')), true);
  assert.equal(palette.isContainedPath(base, base), false);
  assert.equal(palette.isContainedPath(base, path.join(base, '..', 'secret.txt')), false);
  assert.equal(palette.isContainedPath(base, `${base}-evil\\a.webp`), false);
});

function getSamplePresetDir() {
  const presetsRoot = path.join(THEME_ROOT, 'presets');
  const preferred = ['xiaoke-nocturne-4k-v1', 'chatgpt-nocturne-4k'];
  for (const id of preferred) {
    const p = path.join(presetsRoot, id);
    if (fs.existsSync(path.join(p, 'wallpaper.webp'))) return { id, dir: p };
  }
  const first = fs
    .readdirSync(presetsRoot, { withFileTypes: true })
    .find((d) => d.isDirectory() && fs.existsSync(path.join(presetsRoot, d.name, 'wallpaper.webp')));
  assert.ok(first, 'At least one preset with wallpaper.webp must exist');
  return { id: first.name, dir: path.join(presetsRoot, first.name) };
}

await test('probeImageDimensions parses real PNG/WebP and returns 0x0 on corrupt files', () => {
  const { dir } = getSamplePresetDir();
  const webp = path.join(dir, 'wallpaper.webp');
  const dWebp = palette.probeImageDimensions(webp);
  assert.ok(dWebp.width >= 1920 && dWebp.height >= 1000, `Unexpected WebP dims: ${JSON.stringify(dWebp)}`);

  const tmpBad = path.join(os.tmpdir(), `codex-bad-img-${Date.now()}.png`);
  fs.writeFileSync(tmpBad, Buffer.from('not-an-image'));
  try {
    assert.deepEqual(palette.probeImageDimensions(tmpBad), { width: 0, height: 0 });
  } finally {
    fs.rmSync(tmpBad, { force: true });
  }
});

await test('css-builder.js emits all 37 real Codex --color-token-* vars and respects disabled/light/dark', () => {
  const pm = createPresetManager({ themeRoot: THEME_ROOT });
  const state = pm.resolveEffectiveState();
  assert.ok(state.active, 'Active preset should exist');

  const pausedCss = buildDynamicVarsCss({ ...state, config: { ...state.config, enabled: false } });
  assert.ok(!pausedCss.includes('--color-token-bg-primary'), 'Paused CSS must not emit tokens');

  const darkCss = buildDynamicVarsCss(state);
  assert.ok(darkCss.includes('color-scheme: dark !important;'));
  for (const tok of ALL_37_CODEX_COLOR_TOKENS) {
    assert.ok(darkCss.includes(`${tok}:`), `Missing Codex semantic token: ${tok}`);
  }
  assert.ok(darkCss.includes('--color-codex-diff-surface:'));
  assert.ok(darkCss.includes('--color-codex-terminal-background:'));
  assert.ok(darkCss.includes('--codex-titlebar-tint:'));
  assert.ok(darkCss.includes('--wallpaper-sidebar-text:'));
  assert.ok(darkCss.includes('--app-shell-sidebar-docked-background:'));
  assert.ok(darkCss.includes('--color-border-overlay:'));
  assert.ok(darkCss.includes('--color-background-user-message:'));
  assert.ok(darkCss.includes('--syntax1:'));

  const lightPreset = state.presets.find((p) => p.mode === 'light') || { ...state.active, mode: 'light' };
  const lightCss = buildDynamicVarsCss({ ...state, active: lightPreset });
  assert.ok(lightCss.includes('color-scheme: light !important;'));
});

await test('studio-ui.js has zero undeclared state.* property accesses (AGY & Codex)', () => {
  const candidates = [
    path.join(THEME_ROOT, 'engine', 'studio-ui.js'),
    path.join(THEME_ROOT, '..', 'antigravity-theme', 'engine', 'studio-ui.js'),
  ].filter((p) => fs.existsSync(p));
  assert.ok(candidates.length >= 1, 'Expected at least one studio-ui.js');
  for (const file of candidates) {
    const src = fs.readFileSync(file, 'utf8');
    const m = src.match(/const state = \{([\s\S]*?)\n  \};/);
    assert.ok(m, `Could not parse state object in ${file}`);
    const declared = new Set();
    for (const line of m[1].split(/\r?\n/)) {
      const k = line.match(/^    ([a-zA-Z0-9_]+)\s*:/);
      if (k) declared.add(k[1]);
    }
    const undeclared = [];
    for (const hit of src.matchAll(/\bstate\.([a-zA-Z0-9_]+)/g)) {
      if (!declared.has(hit[1])) undeclared.push(hit[1]);
    }
    assert.deepEqual(
      [...new Set(undeclared)],
      [],
      `Undeclared state.* properties in ${path.basename(path.dirname(path.dirname(file)))}/engine/studio-ui.js`,
    );
  }
});

await test('saveConfig preserves omitted fields & resolveRealEsrgan rejects directories named like the binary', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-cfg-esrgan-test-'));
  try {
    const pm = createPresetManager({ themeRoot: tmp });
    pm.saveConfig({
      enabled: true,
      activePreset: 'xiaoke-nocturne-4k-v1',
      showCornerTrigger: false,
      galleryRoots: ['C:\\walls'],
      realesrganDir: './tools/realesrgan',
      overrides: { 'xiaoke-nocturne-4k-v1': { chatScrim: 0.72 } },
    });
    // Partial update must NOT wipe overrides, showCornerTrigger, galleryRoots, or flip enabled
    const afterPartial = pm.saveConfig({ activePreset: 'other-id' });
    assert.equal(afterPartial.enabled, true);
    assert.equal(afterPartial.showCornerTrigger, false);
    assert.deepEqual(afterPartial.galleryRoots, ['C:\\walls']);
    assert.equal(afterPartial.realesrganDir, './tools/realesrgan');
    assert.equal(afterPartial.overrides['xiaoke-nocturne-4k-v1']?.chatScrim, 0.72);

    // Directory named like realesrgan binary must NOT be matched as an executable file
    const fakeBinDir = path.join(tmp, 'tools', 'realesrgan', process.platform === 'win32' ? 'realesrgan-ncnn-vulkan.exe' : 'realesrgan-ncnn-vulkan');
    fs.mkdirSync(fakeBinDir, { recursive: true });
    const prevEnvA = process.env.DREAM_STUDIO_REALESRGAN_DIR;
    const prevEnvB = process.env.REALESRGAN_DIR;
    const prevPath = process.env.PATH;
    try {
      process.env.DREAM_STUDIO_REALESRGAN_DIR = '';
      process.env.REALESRGAN_DIR = '';
      process.env.PATH = '';
      assert.equal(resolveRealEsrgan({ realesrganDir: './tools/realesrgan' }, tmp), null);
    } finally {
      process.env.DREAM_STUDIO_REALESRGAN_DIR = prevEnvA || '';
      process.env.REALESRGAN_DIR = prevEnvB || '';
      process.env.PATH = prevPath || '';
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test('theme-core.css is concise (<30KB), scoped behind [data-codex-dream="active"], and protects overlays', () => {
  const css = loadCoreCss(THEME_ROOT);
  assert.ok(css.length > 2000 && css.length < 30000, `Unexpected core CSS size: ${css.length}`);
  assert.ok(css.includes('isolation: isolate !important'));
  assert.ok(css.includes('z-index: -1 !important'));
  assert.ok(css.includes('[data-app-shell-surface-backing]'));
  assert.ok(css.includes('[data-app-shell-main-surface]'));
  assert.ok(css.includes('[data-app-shell-fade]'));
  assert.ok(css.includes('[data-sticky]:not([data-diffs-header])::before'));
  assert.ok(css.includes('[data-desktop-login-surface]'));
  assert.ok(css.includes('.app-shell-left-panel::after'));
  assert.ok(css.includes('[data-codex-xterm]'));
  assert.ok(css.includes('.codex-dialog'));
  assert.ok(css.includes('.settings-dialog'));
  assert.ok(!/body\[data-codex-dream="active"\]\s+\[data-menu-overlay-surface\],/.test(css), 'Must not blindly paint bare [data-menu-overlay-surface] inline controls');
  assert.ok(css.includes('prefers-reduced-motion: reduce'));
  assert.ok(css.includes('prefers-reduced-transparency: reduce'));
});

await test('gallery.js scans configured local gallery read-only with dedup and .thumbs/ reuse', async () => {
  const pm = createPresetManager({ themeRoot: THEME_ROOT });
  const cfg = pm.loadConfig();
  const existingRoots = (cfg.galleryRoots || []).filter((r) => r && fs.existsSync(r));
  if (existingRoots.length === 0) {
    return; // Optional local gallery not configured (e.g. fresh public clone)
  }
  const gm = createGalleryManager({ themeRoot: THEME_ROOT });
  const items = gm.scanGallery(cfg);
  assert.ok(items.length >= 1, `Expected >=1 local gallery artwork, got ${items.length}`);

  // Verify no duplicate (category, group, title)
  const seen = new Set();
  for (const it of items) {
    const key = `${it.category}::${it.group}::${it.title.trim().toLowerCase()}`;
    assert.ok(!seen.has(key), `Duplicate gallery entry found: ${key}`);
    seen.add(key);
  }

  // Verify thumbnail generation / .thumbs/ reuse works cleanly
  const firstThumb = await gm.getThumbDataUrl(items[0].id, cfg);
  assert.ok(firstThumb && firstThumb.startsWith('data:image/'), 'Thumb should return valid data URL');
});

await test('gallery.js deduplicates duplicate titles favoring higher resolution & prunes orphan cache thumbs', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-gal-test-'));
  try {
    const wallDir = path.join(tmp, 'library', 'wallpapers', 'sample');
    fs.mkdirSync(wallDir, { recursive: true });
    // Copy two real WebP files of different resolutions (wallpaper=2560w, thumb=480w) with same Chinese title
    const { dir: sampleDir } = getSamplePresetDir();
    const srcHi = path.join(sampleDir, 'wallpaper.webp');
    const srcLo = path.join(sampleDir, 'thumb.webp');
    fs.copyFileSync(srcHi, path.join(wallDir, 'dup-hi.webp'));
    fs.copyFileSync(srcLo, path.join(wallDir, 'dup-lo.webp'));
    const titlesPath = path.join(tmp, 'titles.json');
    fs.writeFileSync(
      titlesPath,
      JSON.stringify({
        'dup-hi': { title: '重复测试作品' },
        'dup-lo': { title: '重复测试作品' },
      }),
      'utf8',
    );
    const cacheThumbs = path.join(tmp, 'cache', 'thumbs');
    fs.mkdirSync(cacheThumbs, { recursive: true });
    const orphanPath = path.join(cacheThumbs, 'orphan9999999999.jpg');
    fs.writeFileSync(orphanPath, Buffer.from('stale'));

    const gm = createGalleryManager({ themeRoot: tmp });
    const items = gm.scanGallery({ titlesPath, galleryRoots: [path.join(tmp, 'library', 'wallpapers')] });
    assert.equal(items.length, 1, 'Duplicate title should collapse to 1 item');
    assert.equal(items[0].name, 'dup-hi', 'Dedup must retain the higher-resolution artwork');
    assert.equal(fs.existsSync(orphanPath), false, 'Orphan cache thumb must be pruned');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test('gallery.js classifies mixed landscape/portrait images in a plain user folder by real aspect ratio', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-mixed-gal-'));
  try {
    const userFolder = path.join(tmp, 'MyCompanyPack');
    fs.mkdirSync(userFolder, { recursive: true });
    // Synthesize minimal valid PNG headers (>4096 bytes) for 2560x1440 landscape & 1080x1920 portrait
    const makePng = (w, h) => {
      const buf = Buffer.alloc(5000, 0);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
      buf.writeUInt32BE(13, 8);
      buf.write('IHDR', 12, 'ascii');
      buf.writeUInt32BE(w, 16);
      buf.writeUInt32BE(h, 20);
      return buf;
    };
    fs.writeFileSync(path.join(userFolder, 'wide-scene.png'), makePng(2560, 1440));
    fs.writeFileSync(path.join(userFolder, 'tall-hero.png'), makePng(1080, 1920));

    const gm = createGalleryManager({ themeRoot: tmp });
    const items = gm.scanGallery({ titlesPath: '', galleryRoots: [userFolder] });
    assert.equal(items.length, 2, 'Both landscape and portrait images must be scanned');
    const wide = items.find((i) => i.name === 'wide-scene');
    const tall = items.find((i) => i.name === 'tall-hero');
    assert.equal(wide?.orientation, 'landscape', '2560x1440 must be classified landscape');
    assert.equal(tall?.orientation, 'portrait', '1080x1920 must be classified portrait even outside portraits/');
    assert.equal(wide?.groupLabel, 'MyCompanyPack', 'Original folder casing should be preserved');
    assert.equal(wide?.relPath, 'wide-scene.png', 'Non-library folders must not fabricate library/ prefix');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test('presets.js enforces containment, refuses deleting last preset, and creates/deletes in isolation', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-preset-test-'));
  try {
    fs.symlinkSync(path.join(THEME_ROOT, 'scripts'), path.join(tmp, 'scripts'), 'junction');
    fs.mkdirSync(path.join(tmp, 'presets', 'evil-traversal'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'presets', 'evil-traversal', 'theme.json'),
      JSON.stringify({ id: 'evil', wallpaper: '../../config.json' }),
      'utf8',
    );
    // Copy one valid preset
    const { id: sampleId, dir: validSrc } = getSamplePresetDir();
    const validDst = path.join(tmp, 'presets', sampleId);
    fs.cpSync(validSrc, validDst, { recursive: true });

    const realCfg = createPresetManager({ themeRoot: THEME_ROOT }).loadConfig();
    if (realCfg.realesrganDir) {
      fs.writeFileSync(
        path.join(tmp, 'config.json'),
        JSON.stringify({ schemaVersion: 1, enabled: true, activePreset: sampleId, realesrganDir: realCfg.realesrganDir }, null, 2),
        'utf8',
      );
    }

    const pm = createPresetManager({ themeRoot: tmp });
    const loaded = pm.loadPresets();
    assert.equal(loaded.length, 1, 'Traversal preset must be ignored');
    assert.equal(loaded[0].id, sampleId);

    assert.throws(() => pm.deletePreset(sampleId), /Cannot delete the last preset/);

    // Create a second preset from a real <1600px image via optional Real-ESRGAN + Python Pillow 36-bin pipeline
    // and assert exact UTF-8 Chinese + non-GBK symbol preservation & real upscaling
    const sampleImg = path.join(validSrc, 'thumb.webp');
    const created = await pm.createPresetFromImage({
      sourcePath: sampleImg,
      name: '测试自动取色主题 ✨',
      mode: 'dark',
    });
    assert.ok(created && created.id && created.palette?.primary);
    assert.equal(created.name, '测试自动取色主题 ✨', 'UTF-8 Chinese + symbol name must round-trip cleanly');
    const esrgan = resolveRealEsrgan(pm.loadConfig(), tmp);
    if (esrgan && fs.existsSync(esrgan.exe)) {
      const upscaledWall = path.join(tmp, 'presets', created.id, 'wallpaper.webp');
      const dims = palette.probeImageDimensions(upscaledWall);
      assert.ok(
        Math.max(dims.width, dims.height) >= 1600,
        `Real-ESRGAN should upscale 480w image to >=1600px, got ${dims.width}x${dims.height}`,
      );
      assert.ok(
        Math.max(dims.width, dims.height) <= 2560,
        `Output wallpaper should cap max edge <=2560px, got ${dims.width}x${dims.height}`,
      );
    }
    assert.equal(pm.loadPresets().length, 2);

    pm.deletePreset(created.id);
    assert.equal(pm.loadPresets().length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test('isCodexUiUrl strictly targets Codex UI pages only', () => {
  assert.equal(isCodexUiUrl('app://-/index.html'), true);
  assert.equal(isCodexUiUrl('app://-/index.html?restoreLastRoute=1'), true);
  assert.equal(isCodexUiUrl('app://-/detached-window.html#pane=1'), true);
  assert.equal(isCodexUiUrl('app://-/graphics-prewarmer.html'), false);
  assert.equal(isCodexUiUrl('codex-sandbox://web-sandbox.oaiusercontent.com/'), false);
  assert.equal(isCodexUiUrl('https://chatgpt.com/'), false);
  assert.equal(isCodexUiUrl('devtools://devtools/bundled/inspector.html'), false);
  assert.equal(isCodexUiUrl('http://127.0.0.1:8080/', false), false);
  assert.equal(isCodexUiUrl('http://127.0.0.1:8080/', true), true);
  assert.equal(isCodexUiUrl(''), false);
});

await test('chooseFreeLoopbackPort skips occupied port and honors --strict-port', async () => {
  const blocker = net.createServer();
  await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
  const busyPort = blocker.address().port;
  try {
    const picked = await chooseFreeLoopbackPort(busyPort, false);
    assert.notEqual(picked, busyPort, 'Should skip busy port');
    assert.ok(picked >= 1024 && picked <= 65535);
    await assert.rejects(() => chooseFreeLoopbackPort(busyPort, true), /already in use/);
  } finally {
    blocker.close();
  }
});

await test('resolveCodexExecutable locates Microsoft Store chatgpt-desktop.exe alias & parseArgs works', () => {
  const exe = resolveCodexExecutable();
  assert.ok(exe.toLowerCase().endsWith('chatgpt-desktop.exe'), `Unexpected exe: ${exe}`);
  assert.ok(fs.lstatSync(exe), 'Resolved MSIX AppExecLink must exist via lstatSync');

  const parsed = parseArgs(['--port', '19300', '--strict-port', '--attach-only', '--quiet', '--relaunch-grace-ms', '8500', '--replace-official']);
  assert.equal(parsed.port, 19300);
  assert.equal(parsed.strictPort, true);
  assert.equal(parsed.attachOnly, true);
  assert.equal(parsed.quiet, true);
  assert.equal(parsed.relaunchGraceMs, 8500);
  assert.equal(parsed.replaceOfficial, true);

  // Strict profile path delimiter boundary check (prevents ...\profile matching ...\profile-test)
  const baseProf = 'C:\\workspace\\codex-theme\\profile';
  assert.equal(commandLineHasProfile(`ChatGPT.exe --user-data-dir=${baseProf}`, baseProf), true);
  assert.equal(commandLineHasProfile(`ChatGPT.exe --user-data-dir="${baseProf}" --port=19222`, baseProf), true);
  assert.equal(commandLineHasProfile(`ChatGPT.exe --user-data-dir=${baseProf}\\`, baseProf), true);
  assert.equal(commandLineHasProfile(`ChatGPT.exe --user-data-dir=${baseProf}-test`, baseProf), false);
  assert.equal(commandLineHasProfile(`ChatGPT.exe --user-data-dir=${baseProf}2`, baseProf), false);
});

await test('waitForRelaunchOrExit reconnects on in-app relaunch and exits cleanly when Codex quits', async () => {
  // Case A: CDP drops briefly then comes back on attempt 3 (simulating app.relaunch())
  let attempts = 0;
  const okRes = await waitForRelaunchOrExit({
    cdpPort: 19999,
    profileDir: 'D:\\mock\\profile',
    graceMs: 3000,
    noProcExitMs: 1200,
    watchProcessTree: true,
    probeCdp: async () => {
      attempts += 1;
      if (attempts >= 3) return { webSocketDebuggerUrl: 'ws://127.0.0.1:19999/devtools/browser/relaunch' };
      throw new Error('ECONNREFUSED');
    },
    findProcs: () => (attempts >= 2 ? [{ ProcessId: 42424 }] : []),
  });
  assert.equal(okRes.reconnected, true);
  assert.equal(okRes.codexPid, 42424);

  // Case B: User truly quits Codex -> zero processes -> exits cleanly well before graceMs
  const t0 = Date.now();
  const quitRes = await waitForRelaunchOrExit({
    cdpPort: 19999,
    profileDir: 'D:\\mock\\profile',
    graceMs: 6000,
    noProcExitMs: 600,
    watchProcessTree: true,
    probeCdp: async () => {
      throw new Error('ECONNREFUSED');
    },
    findProcs: () => [],
  });
  const elapsed = Date.now() - t0;
  assert.equal(quitRes.reconnected, false);
  assert.equal(quitRes.reason, 'no-codex-process');
  assert.ok(elapsed < 3500, `Expected fast clean exit after no-proc threshold, got ${elapsed}ms`);
});

await test('install-shortcut.ps1 installs, verifies, and uninstalls native-icon shortcuts cleanly in isolation', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-sc-test-'));
  const fakeDesktop = path.join(tmpDir, 'Desktop');
  const fakeStart = path.join(tmpDir, 'StartMenu');
  const scriptPath = path.join(THEME_ROOT, 'scripts', 'install-shortcut.ps1');
  try {
    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-DesktopDir', fakeDesktop, '-StartMenuDir', fakeStart],
      { encoding: 'utf8', windowsHide: true },
    );
    const checkRaw = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-CheckOnly', '-DesktopDir', fakeDesktop, '-StartMenuDir', fakeStart],
      { encoding: 'utf8', windowsHide: true },
    );
    const entries = JSON.parse(checkRaw);
    assert.equal(entries.length, 2);
    for (const e of entries) {
      assert.equal(e.exists, true, `Shortcut missing: ${e.path}`);
      assert.ok(e.targetPath.toLowerCase().endsWith('wscript.exe'), `Expected wscript.exe target: ${e.targetPath}`);
      assert.ok(e.arguments.includes('launch-silent.vbs'), `Missing launch-silent.vbs arg: ${e.arguments}`);
      assert.ok(e.iconLocation.toLowerCase().includes('codex-dream.ico'), `Missing native icon: ${e.iconLocation}`);
    }
    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-Uninstall', '-DesktopDir', fakeDesktop, '-StartMenuDir', fakeStart],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(fs.existsSync(path.join(fakeDesktop, 'Codex Dream.lnk')), false);
    assert.equal(fs.existsSync(path.join(fakeStart, 'Codex Dream.lnk')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test('PowerShell EncodedCommand + UTF-8 Base64 preserves Chinese paths & --check never truncates launcher.log', () => {
  const samplePath = 'D:\\壁纸测试\\小龙娘·绝美 ✨.png';
  const psScript = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    `$p = '${samplePath}'`,
    'Write-Output ([Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($p)))',
  ].join('\n');
  const b64 = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-EncodedCommand', encodePowerShellCommand(psScript)],
    { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
  ).trim();
  const decoded = Buffer.from(b64, 'base64').toString('utf8');
  assert.equal(decoded, samplePath, 'UTF-8 Chinese path must survive Windows PowerShell 5.1 intact');

  // Verify --check never truncates cache/launcher.log
  const logPath = path.join(THEME_ROOT, 'cache', 'launcher.log');
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const prevLog = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : null;
  const sentinel = 'SENTINEL_LOG_MUST_SURVIVE_CHECK\n';
  fs.writeFileSync(logPath, sentinel, 'utf8');
  try {
    const checkOut = execFileSync(
      process.execPath,
      [path.join(THEME_ROOT, 'scripts', 'launch-codex-dream.mjs'), '--check'],
      { encoding: 'utf8', windowsHide: true },
    );
    const parsed = JSON.parse(checkOut);
    assert.ok(parsed.engineVersion);
    assert.equal(fs.readFileSync(logPath, 'utf8'), sentinel, '--check MUST NOT truncate cache/launcher.log');
  } finally {
    if (prevLog === null) {
      try { fs.rmSync(logPath, { force: true }); } catch {}
    } else {
      fs.writeFileSync(logPath, prevLog, 'utf8');
    }
  }
});

await test('singleton-bridge.ps1 supports STANDBY -> ACTIVE lock handoff and exits instantaneously when parent dies', async () => {
  const parsedA = parseArgs(['--no-singleton-bridge']);
  assert.equal(parsedA.noSingletonBridge, true);
  assert.equal(parsedA.hasExplicitProfile, false);
  const parsedB = parseArgs(['--profile', 'C:\\tmp\\p', '--singleton-bridge-dir', 'C:\\tmp\\d']);
  assert.equal(parsedB.hasExplicitProfile, true);
  assert.equal(parsedB.singletonBridgeDir, path.resolve('C:\\tmp\\d'));

  const defDir = resolveDefaultCodexUserDataDir();
  assert.ok(defDir && defDir.toLowerCase().endsWith(path.join('codex', 'web', 'codex')), `Unexpected default Codex userData dir: ${defDir}`);

  // Verify singleton-bridge.ps1 has UTF-8 BOM + strict CRLF
  const bridgeScript = path.join(THEME_ROOT, 'scripts', 'singleton-bridge.ps1');
  const raw = fs.readFileSync(bridgeScript);
  assert.ok(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, 'singleton-bridge.ps1 must have UTF-8 BOM');
  const txt = raw.toString('utf8');
  assert.ok(!/(?<!\r)\n/.test(txt), 'singleton-bridge.ps1 must use CRLF line endings');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-unit-'));
  const simDef = path.join(tmp, 'sim-default');
  const simDream = path.join(tmp, 'sim-dream');
  fs.mkdirSync(simDef, { recursive: true });
  fs.mkdirSync(simDream, { recursive: true });

  // 1. Spawn a dummy parent node process and a dummy locker holding simDef/lockfile exclusively
  const dummyParent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio: 'ignore' });
  const lockerScript = `
    $fs = [IO.File]::Open('${path.join(simDef, 'lockfile').replace(/'/g, "''")}', [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    Write-Output 'LOCKED'
    [Console]::Out.Flush()
    Start-Sleep -Seconds 30
    $fs.Dispose()
  `;
  const dummyLocker = spawn('powershell.exe', ['-NoProfile', '-Command', lockerScript], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let bridge = null;
  try {
    // Wait for locker to acquire exclusive lock
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Locker timeout')), 8000);
      dummyLocker.stdout.on('data', (d) => {
        if (d.toString().includes('LOCKED')) {
          clearTimeout(t);
          resolve();
        }
      });
    });

    // 2. Start singleton-bridge.ps1 while lockfile is held -> MUST enter STANDBY without error
    let bridgeOut = '';
    let bridgeExited = false;
    let bridgeCode = null;
    bridge = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        bridgeScript,
        '-DefaultUserDataDir',
        simDef,
        '-DreamUserDataDir',
        simDream,
        '-ParentPid',
        String(dummyParent.pid),
      ],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    bridge.stdout.on('data', (d) => { bridgeOut += d.toString('utf8'); });
    bridge.once('close', (code) => { bridgeExited = true; bridgeCode = code; });

    const waitUntil = async (fn, ms = 10000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (fn()) return true;
        await new Promise((r) => setTimeout(r, 80));
      }
      return false;
    };

    assert.equal(await waitUntil(() => bridgeOut.includes('[BRIDGE] STANDBY')), true, `Expected STANDBY, got: ${bridgeOut}`);

    // 3. Kill dummy locker -> bridge MUST automatically acquire lock and log ACTIVE!
    try { execFileSync('taskkill', ['/PID', String(dummyLocker.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch {}
    assert.equal(await waitUntil(() => bridgeOut.includes('[BRIDGE] ACTIVE'), 8000), true, `Expected ACTIVE after lock release, got: ${bridgeOut}`);

    // 4. Kill dummy parent -> bridge MUST exit cleanly with code 0 & release lockfile immediately!
    try { execFileSync('taskkill', ['/PID', String(dummyParent.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch {}
    assert.equal(await waitUntil(() => bridgeExited, 6000), true, `Bridge did not auto-exit when parent died: ${bridgeOut}`);
    assert.equal(bridgeCode, 0, `Expected bridge exit code 0, got ${bridgeCode}`);
    assert.ok(bridgeOut.includes('[BRIDGE] STOPPED'), `Expected STOPPED log, got: ${bridgeOut}`);

    // Confirm lockfile is now free by opening exclusively
    const unlockedOut = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `$fs = [IO.File]::Open('${path.join(simDef, 'lockfile').replace(/'/g, "''")}', [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None); $fs.Dispose(); Write-Output 'FREE'`,
      ],
      { encoding: 'utf8', windowsHide: true },
    ).trim();
    assert.equal(unlockedOut, 'FREE', 'lockfile must be unlocked immediately after bridge exits');
  } finally {
    try { execFileSync('taskkill', ['/PID', String(dummyLocker.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch {}
    try { execFileSync('taskkill', ['/PID', String(dummyParent.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch {}
    if (bridge && bridge.exitCode === null) {
      try { execFileSync('taskkill', ['/PID', String(bridge.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch {}
    }
    await new Promise((r) => setTimeout(r, 300));
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
});

console.log(`\nUnit test summary: ${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);

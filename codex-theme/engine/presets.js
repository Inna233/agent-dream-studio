'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');
const {
  ALLOWED_IMAGE_EXTS,
  MIME_BY_EXT,
  DEFAULT_COMPOSITION,
  clamp,
  safeJsonRead,
  writeJsonAtomic,
  isContainedPath,
  slugify,
  probeImageDimensions,
} = require('./palette');

const REALESRGAN_BIN = process.platform === 'win32' ? 'realesrgan-ncnn-vulkan.exe' : 'realesrgan-ncnn-vulkan';

function resolveRealEsrgan(cfg, themeRoot) {
  const candidates = [];
  const pushClean = (val, resolveRel = false) => {
    if (typeof val !== 'string') return;
    const stripped = val.trim().replace(/^["']+|["']+$/g, '');
    if (!stripped) return;
    candidates.push(resolveRel && themeRoot && !path.isAbsolute(stripped) ? path.resolve(themeRoot, stripped) : stripped);
  };
  if (cfg) pushClean(cfg.realesrganDir, true);
  pushClean(process.env.DREAM_STUDIO_REALESRGAN_DIR);
  pushClean(process.env.REALESRGAN_DIR);
  if (themeRoot) {
    candidates.push(path.join(themeRoot, 'tools', 'realesrgan'));
    candidates.push(path.join(path.dirname(themeRoot), 'tools', 'realesrgan'));
  }
  const pathEnv = process.env.PATH || process.env.Path || '';
  for (const seg of pathEnv.split(path.delimiter)) {
    pushClean(seg);
  }
  for (const dir of candidates) {
    const exe = path.basename(dir).toLowerCase() === REALESRGAN_BIN.toLowerCase()
      ? dir
      : path.join(dir, REALESRGAN_BIN);
    try {
      if (fs.existsSync(exe) && fs.statSync(exe).isFile()) {
        return { exe, cwd: path.dirname(exe) };
      }
    } catch {
      // Ignore inaccessible path entries
    }
  }
  return null;
}

const DEFAULT_CONFIG = {
  schemaVersion: 1,
  enabled: true,
  activePreset: 'xiaoke-nocturne-4k-v1',
  showCornerTrigger: true,
  cdpPort: 19222,
  titlesPath: '',
  galleryRoots: [],
  realesrganDir: '',
  overrides: {},
};

function createPresetManager({ themeRoot, engineVersion = '1.0.0' }) {
  const configPath = path.join(themeRoot, 'config.json');
  const presetsDir = path.join(themeRoot, 'presets');
  const addPresetScript = path.join(themeRoot, 'scripts', 'add-preset.py');
  const wallpaperCache = new Map(); // presetDir+file+mtime -> { hash, mime, base64 }
  const thumbCache = new Map(); // presetDir+file+mtime -> dataUrl
  let lastInternalConfigWriteAt = 0;

  function loadConfig() {
    const raw = safeJsonRead(configPath, {});
    return {
      ...DEFAULT_CONFIG,
      ...(raw && typeof raw === 'object' ? raw : {}),
      cdpPort: Number.isInteger(raw?.cdpPort) && raw.cdpPort >= 1024 && raw.cdpPort <= 65535
        ? raw.cdpPort
        : DEFAULT_CONFIG.cdpPort,
      titlesPath:
        typeof raw?.titlesPath === 'string' ? raw.titlesPath : DEFAULT_CONFIG.titlesPath,
      realesrganDir:
        typeof raw?.realesrganDir === 'string' ? raw.realesrganDir : DEFAULT_CONFIG.realesrganDir,
      overrides:
        raw && typeof raw.overrides === 'object' && raw.overrides !== null && !Array.isArray(raw.overrides)
          ? raw.overrides
          : {},
      galleryRoots: Array.isArray(raw?.galleryRoots)
        ? raw.galleryRoots
        : [...DEFAULT_CONFIG.galleryRoots],
    };
  }

  function saveConfig(next) {
    const cur = loadConfig();
    const patch = next && typeof next === 'object' ? next : {};
    const merged = {
      schemaVersion: 1,
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : cur.enabled,
      activePreset: String(patch.activePreset || cur.activePreset || DEFAULT_CONFIG.activePreset),
      showCornerTrigger:
        typeof patch.showCornerTrigger === 'boolean'
          ? patch.showCornerTrigger
          : cur.showCornerTrigger !== false,
      cdpPort:
        Number.isInteger(patch.cdpPort) && patch.cdpPort >= 1024 && patch.cdpPort <= 65535
          ? patch.cdpPort
          : cur.cdpPort,
      titlesPath: typeof patch.titlesPath === 'string' ? patch.titlesPath : cur.titlesPath,
      galleryRoots: Array.isArray(patch.galleryRoots) ? patch.galleryRoots : cur.galleryRoots,
      realesrganDir:
        typeof patch.realesrganDir === 'string' ? patch.realesrganDir : cur.realesrganDir,
      overrides:
        patch.overrides && typeof patch.overrides === 'object' && !Array.isArray(patch.overrides)
          ? patch.overrides
          : cur.overrides,
    };
    lastInternalConfigWriteAt = Date.now();
    writeJsonAtomic(configPath, merged);
    return merged;
  }

  function readThumbDataUrl(filePath, mtimeMs) {
    const key = `${filePath}|${mtimeMs}`;
    if (thumbCache.has(key)) return thumbCache.get(key);
    try {
      const ext = path.extname(filePath).toLowerCase();
      const mime = MIME_BY_EXT[ext] || 'image/webp';
      const dataUrl = `data:${mime};base64,${fs.readFileSync(filePath).toString('base64')}`;
      thumbCache.set(key, dataUrl);
      if (thumbCache.size > 64) {
        const firstKey = thumbCache.keys().next().value;
        thumbCache.delete(firstKey);
      }
      return dataUrl;
    } catch {
      return '';
    }
  }

  function loadPresets() {
    const result = [];
    if (!fs.existsSync(presetsDir)) return result;
    const dirs = fs.readdirSync(presetsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    for (const dir of dirs) {
      const dirPath = path.join(presetsDir, dir.name);
      const manifestPath = path.join(dirPath, 'theme.json');
      const raw = safeJsonRead(manifestPath, null);
      if (!raw || typeof raw !== 'object') continue;
      const id = String(raw.id || dir.name);
      const wallFile = String(raw.wallpaper || 'wallpaper.webp');
      const wallPath = path.join(dirPath, wallFile);
      if (!isContainedPath(dirPath, wallPath) || !fs.existsSync(wallPath)) continue;
      const wallStat = fs.statSync(wallPath);
      const thumbCandidate = raw.thumbnail ? path.join(dirPath, raw.thumbnail) : '';
      const thumbFile =
        raw.thumbnail && isContainedPath(dirPath, thumbCandidate) && fs.existsSync(thumbCandidate)
          ? raw.thumbnail
          : wallFile;
      const thumbPath = path.join(dirPath, thumbFile);
      const thumbStat = fs.statSync(thumbPath);
      const customCssPath = path.join(dirPath, 'custom.css');
      const customCss = fs.existsSync(customCssPath) ? fs.readFileSync(customCssPath, 'utf8') : '';
      const wallHash = crypto
        .createHash('sha1')
        .update(`${id}|${wallFile}|${wallStat.size}|${Math.floor(wallStat.mtimeMs)}`)
        .digest('hex')
        .slice(0, 16);

      result.push({
        id,
        dirName: dir.name,
        dirPath,
        name: String(raw.name || id),
        subtitle: String(raw.subtitle || ''),
        mode: raw.mode === 'light' ? 'light' : 'dark',
        wallpaper: wallFile,
        wallpaperPath: wallPath,
        wallpaperHash: wallHash,
        wallpaperMtimeMs: Math.floor(wallStat.mtimeMs),
        thumbnail: thumbFile,
        thumbPath,
        thumbDataUrl: readThumbDataUrl(thumbPath, Math.floor(thumbStat.mtimeMs)),
        sourceArtwork: raw.sourceArtwork || '',
        composition: { ...DEFAULT_COMPOSITION, ...(raw.composition || {}) },
        palette: raw.palette || {},
        syntax: raw.syntax || {},
        customCss,
      });
    }

    result.sort((a, b) => {
      if (a.id === 'xiaoke-nocturne-4k-v1') return -1;
      if (b.id === 'xiaoke-nocturne-4k-v1') return 1;
      return a.name.localeCompare(b.name, 'zh-CN');
    });
    return result;
  }

  function resolveEffectiveState() {
    const config = loadConfig();
    const presets = loadPresets();
    let active = presets.find((p) => p.id === config.activePreset) || presets[0] || null;
    if (active) {
      const ov = config.overrides[active.id] || {};
      active = {
        ...active,
        effectiveComposition: {
          focusX: clamp(ov.focusX ?? active.composition.focusX, 0, 100, 50),
          focusY: clamp(ov.focusY ?? active.composition.focusY, 0, 100, 32),
          brightness: clamp(ov.brightness ?? active.composition.brightness, 0.35, 1.35, 0.94),
          saturation: clamp(ov.saturation ?? active.composition.saturation, 0.4, 1.5, 1.04),
          homeScrim: clamp(ov.homeScrim ?? active.composition.homeScrim, 0, 0.85, 0.24),
          chatScrim: clamp(ov.chatScrim ?? active.composition.chatScrim, 0.15, 0.92, 0.68),
          sidebarOpacity: clamp(
            ov.sidebarOpacity ?? active.composition.sidebarOpacity,
            0.30,
            0.98,
            0.78,
          ),
          cardOpacity: clamp(ov.cardOpacity ?? active.composition.cardOpacity, 0.35, 0.98, 0.80),
          safeSide: ['left', 'right', 'center'].includes(ov.safeSide ?? active.composition.safeSide)
            ? ov.safeSide ?? active.composition.safeSide
            : 'center',
        },
      };
    }
    return { config, presets, active, version: engineVersion };
  }

  function getWallpaperPayload(preset) {
    if (!preset || !preset.wallpaperPath || !fs.existsSync(preset.wallpaperPath)) return null;
    const key = `${preset.wallpaperPath}|${preset.wallpaperMtimeMs}`;
    if (wallpaperCache.has(key)) return wallpaperCache.get(key);
    const ext = path.extname(preset.wallpaperPath).toLowerCase();
    const mime = MIME_BY_EXT[ext] || 'image/webp';
    const base64 = fs.readFileSync(preset.wallpaperPath).toString('base64');
    const payload = {
      presetId: preset.id,
      hash: preset.wallpaperHash,
      mime,
      base64,
    };
    wallpaperCache.set(key, payload);
    if (wallpaperCache.size > 12) {
      const firstKey = wallpaperCache.keys().next().value;
      wallpaperCache.delete(firstKey);
    }
    return payload;
  }

  function tryUpscaleWithRealEsrgan(sourcePath, tool) {
    return new Promise((resolve) => {
      if (!tool || !fs.existsSync(tool.exe)) {
        resolve(null);
        return;
      }
      const outTmp = path.join(os.tmpdir(), `codex-dream-upscale-${process.pid}-${Date.now()}.png`);
      execFile(
        tool.exe,
        ['-i', sourcePath, '-o', outTmp, '-n', 'realesrgan-x4plus-anime', '-f', 'png'],
        { cwd: tool.cwd, timeout: 60000, windowsHide: true },
        (err) => {
          if (err || !fs.existsSync(outTmp)) {
            try {
              fs.rmSync(outTmp, { force: true });
            } catch {}
            resolve(null);
            return;
          }
          resolve(outTmp);
        },
      );
    });
  }

  function runAddPresetPython(args) {
    return new Promise((resolve, reject) => {
      execFile(
        'uv',
        ['run', '--no-project', '--with', 'pillow', 'python', addPresetScript, ...args],
        {
          cwd: themeRoot,
          env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
          timeout: 60000,
          windowsHide: true,
          maxBuffer: 4 * 1024 * 1024,
        },
        (err, stdout, stderr) => {
          if (err) {
            reject(new Error((stderr || err.message || 'add-preset.py failed').trim()));
            return;
          }
          const lines = String(stdout || '')
            .trim()
            .split(/\r?\n/)
            .filter(Boolean);
          const lastLine = lines[lines.length - 1] || '';
          try {
            resolve(JSON.parse(lastLine));
          } catch {
            reject(new Error(`Unexpected add-preset.py output: ${lastLine.slice(0, 200)}`));
          }
        },
      );
    });
  }

  async function createPresetFromImage({ sourcePath, name, mode = 'dark', focus = null, safe = 'center' }) {
    if (!sourcePath || !fs.existsSync(sourcePath)) {
      throw new Error('Source image file not found');
    }
    const ext = path.extname(sourcePath).toLowerCase();
    if (!ALLOWED_IMAGE_EXTS.has(ext)) {
      throw new Error(`Unsupported image extension: ${ext}`);
    }

    const cleanName = String(name || path.basename(sourcePath, ext))
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 64);

    const asciiCandidate = cleanName.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    let id =
      asciiCandidate.length >= 3
        ? slugify(asciiCandidate)
        : slugify(path.basename(sourcePath, ext));
    let presetDir = path.join(presetsDir, id);
    if (fs.existsSync(presetDir)) {
      id = `${id}-${Date.now().toString(36).slice(-4)}`;
      presetDir = path.join(presetsDir, id);
    }

    const dims = probeImageDimensions(sourcePath);
    const maxEdge = Math.max(dims.width || 0, dims.height || 0);
    let effectivePath = sourcePath;
    let upscaledTmp = null;

    // Automatically upscale low-res artwork (< 1600px long edge) if optional Real-ESRGAN is available
    const esrgan = resolveRealEsrgan(loadConfig(), themeRoot);
    if (maxEdge > 0 && maxEdge < 1600 && esrgan) {
      upscaledTmp = await tryUpscaleWithRealEsrgan(sourcePath, esrgan);
      if (upscaledTmp) {
        effectivePath = upscaledTmp;
      }
    }

    const focusX =
      Array.isArray(focus) && Number.isFinite(Number(focus[0]))
        ? clamp(focus[0], 0, 100, DEFAULT_COMPOSITION.focusX)
        : DEFAULT_COMPOSITION.focusX;
    const focusY =
      Array.isArray(focus) && Number.isFinite(Number(focus[1]))
        ? clamp(focus[1], 0, 100, DEFAULT_COMPOSITION.focusY)
        : dims.height > dims.width && dims.width > 0
          ? 24
          : DEFAULT_COMPOSITION.focusY;
    const resolvedMode = mode === 'light' ? 'light' : 'dark';
    const resolvedSafe = ['left', 'center', 'right'].includes(safe) ? safe : 'center';

    try {
      const pyArgs = [
        effectivePath,
        '--id',
        id,
        '--name',
        cleanName || id,
        '--mode',
        resolvedMode,
        '--safe',
        resolvedSafe,
        '--focus-x',
        String(Math.round(focusX)),
        '--focus-y',
        String(Math.round(focusY)),
        '--presets-dir',
        presetsDir,
        '--source-artwork',
        sourcePath,
        '--subtitle',
        upscaledTmp ? `${path.basename(sourcePath)} (4K Upscaled)` : path.basename(sourcePath),
        '--json',
      ];
      return await runAddPresetPython(pyArgs);
    } finally {
      if (upscaledTmp) {
        try {
          fs.rmSync(upscaledTmp, { force: true });
        } catch {}
      }
    }
  }

  function deletePreset(targetId) {
    const id = String(targetId || '');
    const presets = loadPresets();
    if (presets.length <= 1) {
      throw new Error('Cannot delete the last preset');
    }
    const found = presets.find((p) => p.id === id);
    if (!found) {
      throw new Error('Preset not found');
    }
    if (!isContainedPath(presetsDir, found.dirPath)) {
      throw new Error('Invalid preset path');
    }
    fs.rmSync(found.dirPath, { recursive: true, force: true });
    const cur = loadConfig();
    if (cur.activePreset === id) {
      const remaining = loadPresets();
      cur.activePreset = remaining[0]?.id || DEFAULT_CONFIG.activePreset;
    }
    delete cur.overrides[id];
    saveConfig(cur);
    return { ok: true, activePreset: cur.activePreset };
  }

  function getLastInternalConfigWriteAt() {
    return lastInternalConfigWriteAt;
  }

  function serializeStateForClient(state) {
    return {
      version: state.version,
      config: state.config,
      activeId: state.active?.id || null,
      activeWallpaperHash: state.active?.wallpaperHash || null,
      effectiveComposition: state.active?.effectiveComposition || DEFAULT_COMPOSITION,
      presets: state.presets.map((p) => ({
        id: p.id,
        name: p.name,
        subtitle: p.subtitle,
        mode: p.mode,
        wallpaperHash: p.wallpaperHash,
        thumbUrl: p.thumbDataUrl,
        composition: p.composition,
        palette: p.palette,
      })),
    };
  }

  return {
    configPath,
    presetsDir,
    loadConfig,
    saveConfig,
    loadPresets,
    resolveEffectiveState,
    getWallpaperPayload,
    createPresetFromImage,
    deletePreset,
    getLastInternalConfigWriteAt,
    serializeStateForClient,
  };
}

module.exports = {
  createPresetManager,
  DEFAULT_CONFIG,
  resolveRealEsrgan,
};

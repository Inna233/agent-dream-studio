'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const {
  ALLOWED_IMAGE_EXTS,
  MIME_BY_EXT,
  safeJsonRead,
  probeImageDimensions,
  tierFromDims,
  orientationFromDims,
} = require('./palette');

const CHAR_LABELS = {
  claude: 'Claude 娘',
  chatgpt: 'ChatGPT 娘',
  gemini: 'Gemini 娘',
  deepseek: 'DeepSeek 娘',
};

const CAT_RANK = { wallpapers: 0, portraits: 1, stickers: 2 };
const TIER_RANK = { '4K': 0, '2.5K': 1, '2K': 2, '1.5K': 3, '1K': 4, '': 5 };

function computeLookbookThumbKey(relLibraryPath) {
  return crypto
    .createHash('sha256')
    .update(String(relLibraryPath || '').replace(/\\/g, '/').toLowerCase())
    .digest('hex')
    .slice(0, 16);
}

/**
 * Create a read-only gallery manager for local artwork folders configured via galleryRoots.
 * NEVER mutates source folders; reuses prebuilt library/.thumbs/ when present
 * and writes fallback thumbnails strictly inside codex-theme/cache/thumbs/.
 */
function createGalleryManager({ themeRoot }) {
  const thumbsCacheDir = path.join(themeRoot, 'cache', 'thumbs');
  const galleryIndex = new Map();

  function resolveSharedThumbPath(rootDir, relLibraryPath, category) {
    const libDir = path.dirname(rootDir);
    if (path.basename(libDir).toLowerCase() !== 'library') return null;
    const thumbsDir = path.join(libDir, '.thumbs');
    if (!fs.existsSync(thumbsDir)) return null;
    const key = computeLookbookThumbKey(relLibraryPath);
    const ext = category === 'stickers' ? '.png' : '.jpg';
    const candidate = path.join(thumbsDir, `${key}${ext}`);
    if (fs.existsSync(candidate)) return candidate;
    const alt = path.join(thumbsDir, `${key}${ext === '.jpg' ? '.png' : '.jpg'}`);
    if (fs.existsSync(alt)) return alt;
    return null;
  }

  function scanGallery(cfg) {
    galleryIndex.clear();
    const titlesMap =
      cfg?.titlesPath && fs.existsSync(cfg.titlesPath) ? safeJsonRead(cfg.titlesPath, {}) : {};
    const roots = Array.isArray(cfg?.galleryRoots) ? cfg.galleryRoots : [];
    const items = [];
    const seenReal = new Set();
    const seenTitleCat = new Set();

    function walk(dir, rootLabel, depth) {
      if (depth > 4 || !fs.existsSync(dir)) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (
          entry.name.startsWith('.') ||
          entry.name === '_v1_retired' ||
          entry.name === 'originals' ||
          entry.name === 'node_modules'
        ) {
          continue;
        }
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, rootLabel, depth + 1);
          continue;
        }
        const ext = path.extname(entry.name).toLowerCase();
        if (!ALLOWED_IMAGE_EXTS.has(ext)) continue;
        const real = path.resolve(full);
        const realKey = real.toLowerCase();
        if (seenReal.has(realKey)) continue;
        seenReal.add(realKey);

        let st;
        try {
          st = fs.statSync(real);
        } catch {
          continue;
        }
        if (st.size < 4096 || st.size > 40 * 1024 * 1024) continue;

        const id = crypto.createHash('sha256').update(realKey).digest('hex').slice(0, 16);
        const parentIsLib = path.basename(path.dirname(rootLabel)).toLowerCase() === 'library';
        const relFromLib = path.relative(path.dirname(rootLabel), real).replace(/\\/g, '/');
        const relPath = parentIsLib ? `library/${relFromLib}` : path.relative(rootLabel, real).replace(/\\/g, '/');
        const rawGroup = path.basename(path.dirname(real));
        const group = rawGroup.toLowerCase();
        const rootBase = path.basename(rootLabel).toLowerCase();
        const category =
          rootBase === 'portraits'
            ? 'portraits'
            : rootBase === 'stickers'
              ? 'stickers'
              : 'wallpapers';
        const stem = entry.name.replace(/\.[^.]+$/, '');
        const meta = (titlesMap && titlesMap[stem]) || {};
        const { width, height } = probeImageDimensions(real);
        const orientation = orientationFromDims(width, height, category === 'portraits');
        const resolutionTier =
          tierFromDims(width, height) ||
          (/4k|3840/i.test(stem) ? '4K' : /2560|2k/i.test(stem) ? '2K' : '');
        const focus = Array.isArray(meta.focus) && meta.focus.length === 2 ? meta.focus : null;
        const groupLabel = CHAR_LABELS[group] || rawGroup;
        const title = meta.title || `${groupLabel} · ${stem.replace(/[-_]+/g, ' ')}`;
        const sharedThumbPath = resolveSharedThumbPath(rootLabel, `library/${relFromLib}`, category);

        items.push({
          id,
          title,
          name: stem,
          fileName: entry.name,
          group,
          character: group,
          groupLabel,
          characterLabel: groupLabel,
          persona: meta.persona || groupLabel,
          series: meta.series || (category === 'stickers' ? '网站贴图' : '图库'),
          tags: Array.isArray(meta.tags) ? meta.tags : [],
          category,
          orientation,
          resolutionTier,
          width,
          height,
          themeMode: meta.themeMode === 'light' ? 'light' : 'dark',
          focus,
          relPath,
          path: relPath,
          absPath: real,
          sharedThumbPath,
          sizeMB: Number((st.size / 1048576).toFixed(2)),
          mtimeMs: Math.floor(st.mtimeMs),
        });
      }
    }

    for (const rootDir of roots) {
      if (typeof rootDir === 'string' && fs.existsSync(rootDir)) {
        walk(rootDir, rootDir, 0);
      }
    }

    // Sort highest-resolution first so deduplication prefers 4K > 2.5K > 2K > 1K
    items.sort((a, b) => {
      const cDiff = (CAT_RANK[a.category] ?? 9) - (CAT_RANK[b.category] ?? 9);
      if (cDiff !== 0) return cDiff;
      const tDiff = (TIER_RANK[a.resolutionTier] ?? 9) - (TIER_RANK[b.resolutionTier] ?? 9);
      if (tDiff !== 0) return tDiff;
      const areaDiff = b.width * b.height - a.width * a.height;
      if (areaDiff !== 0) return areaDiff;
      const gDiff = a.group.localeCompare(b.group);
      if (gDiff !== 0) return gDiff;
      return a.title.localeCompare(b.title, 'zh-CN');
    });

    // Deduplicate identical Chinese title within the same category/group (retaining highest-res)
    const deduped = [];
    for (const it of items) {
      const dedupKey = `${it.category}::${it.group}::${it.title.trim().toLowerCase()}`;
      if (seenTitleCat.has(dedupKey)) continue;
      seenTitleCat.add(dedupKey);
      galleryIndex.set(it.id, {
        id: it.id,
        fullPath: it.absPath,
        sharedThumbPath: it.sharedThumbPath,
        size: Math.round(it.sizeMB * 1048576),
        mtimeMs: it.mtimeMs,
        focus: it.focus,
        title: it.title,
      });
      deduped.push({
        id: it.id,
        title: it.title,
        name: it.name,
        fileName: it.fileName,
        group: it.group,
        character: it.character,
        groupLabel: it.groupLabel,
        characterLabel: it.characterLabel,
        persona: it.persona,
        series: it.series,
        tags: it.tags,
        category: it.category,
        orientation: it.orientation,
        resolutionTier: it.resolutionTier,
        width: it.width,
        height: it.height,
        themeMode: it.themeMode,
        focus: it.focus,
        relPath: it.relPath,
        sizeMB: it.sizeMB,
        mtimeMs: it.mtimeMs,
      });
    }

    pruneOrphanThumbs(new Set(galleryIndex.keys()));
    return deduped;
  }

  function pruneOrphanThumbs(validIds) {
    try {
      if (!fs.existsSync(thumbsCacheDir)) return;
      for (const entry of fs.readdirSync(thumbsCacheDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const stem = entry.name.replace(/\.[^.]+$/, '');
        if (!validIds.has(stem)) {
          try {
            fs.rmSync(path.join(thumbsCacheDir, entry.name), { force: true });
          } catch {}
        }
      }
    } catch {
      // Non-fatal
    }
  }

  function generateFallbackThumb(sourcePath, outPath) {
    return new Promise((resolve) => {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      const pyCode = [
        'import sys',
        'from PIL import Image',
        'src, dst = sys.argv[1], sys.argv[2]',
        'img = Image.open(src).convert("RGB")',
        'img.thumbnail((360, 360), Image.Resampling.LANCZOS)',
        'img.save(dst, "JPEG", quality=82, optimize=True)',
      ].join('; ');
      execFile(
        'uv',
        ['run', '--no-project', '--with', 'pillow', 'python', '-c', pyCode, sourcePath, outPath],
        {
          env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
          timeout: 15000,
          windowsHide: true,
        },
        (err) => {
          if (!err && fs.existsSync(outPath)) {
            resolve(outPath);
          } else {
            resolve(null);
          }
        },
      );
    });
  }

  async function getThumbDataUrl(id, cfg) {
    let entry = galleryIndex.get(id);
    if (!entry && cfg) {
      scanGallery(cfg);
      entry = galleryIndex.get(id);
    }
    if (!entry || !fs.existsSync(entry.fullPath)) return null;

    // Priority 1: Read-only reuse of prebuilt library/.thumbs/<sha256_16>.jpg (0ms, zero writes!)
    if (entry.sharedThumbPath && fs.existsSync(entry.sharedThumbPath)) {
      try {
        const st = fs.statSync(entry.sharedThumbPath);
        if (st.size > 256 && st.mtimeMs >= entry.mtimeMs - 2000) {
          const ext = path.extname(entry.sharedThumbPath).toLowerCase();
          const mime = MIME_BY_EXT[ext] || 'image/jpeg';
          return `data:${mime};base64,${fs.readFileSync(entry.sharedThumbPath).toString('base64')}`;
        }
      } catch {}
    }

    // Priority 2: Cached thumb inside codex-theme/cache/thumbs/
    const cachedPath = path.join(thumbsCacheDir, `${entry.id}.jpg`);
    if (fs.existsSync(cachedPath)) {
      try {
        const st = fs.statSync(cachedPath);
        if (st.size > 256 && st.mtimeMs >= entry.mtimeMs) {
          return `data:image/jpeg;base64,${fs.readFileSync(cachedPath).toString('base64')}`;
        }
      } catch {}
    }

    // Priority 3: Generate resized JPEG thumb into codex-theme/cache/thumbs/
    const generated = await generateFallbackThumb(entry.fullPath, cachedPath);
    if (generated && fs.existsSync(generated)) {
      return `data:image/jpeg;base64,${fs.readFileSync(generated).toString('base64')}`;
    }

    // Last resort: if source is small (<1.5MB), inline directly
    try {
      const st = fs.statSync(entry.fullPath);
      if (st.size <= 1.5 * 1024 * 1024) {
        const ext = path.extname(entry.fullPath).toLowerCase();
        const mime = MIME_BY_EXT[ext] || 'image/jpeg';
        return `data:${mime};base64,${fs.readFileSync(entry.fullPath).toString('base64')}`;
      }
    } catch {}
    return null;
  }

  function getEntry(id) {
    return galleryIndex.get(id) || null;
  }

  return {
    scanGallery,
    getThumbDataUrl,
    getEntry,
    computeLookbookThumbKey,
  };
}

module.exports = {
  createGalleryManager,
  computeLookbookThumbKey,
  CHAR_LABELS,
};

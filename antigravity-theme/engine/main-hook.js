'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');
const electron = require('electron');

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

const SCHEME = 'agy-theme';
const HOST = 'local';
const ENGINE_VERSION = '1.0.0';
const ALLOWED_IMAGE_EXTS = new Set(['.webp', '.png', '.jpg', '.jpeg']);
const MIME_BY_EXT = {
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

const DEFAULT_CONFIG = {
  schemaVersion: 1,
  enabled: true,
  activePreset: 'xiaoke-nocturne-4k-v1',
  showCornerTrigger: true,
  titlesPath: '',
  galleryRoots: [],
  realesrganDir: '',
  overrides: {},
};

const CHAR_LABELS = {
  claude: 'Claude 娘',
  chatgpt: 'ChatGPT 娘',
  gemini: 'Gemini 娘',
  deepseek: 'DeepSeek 娘',
};

function probeImageDimensions(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(64);
    const n = fs.readSync(fd, head, 0, 64, 0);
    if (n >= 24 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) && head.toString('ascii', 12, 16) === 'IHDR') {
      return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
    }
    if (n >= 30 && head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WEBP') {
      const chunk = head.toString('ascii', 12, 16);
      if (chunk === 'VP8X' && n >= 30) {
        const w = 1 + (head[24] | (head[25] << 8) | (head[26] << 16));
        const h = 1 + (head[27] | (head[28] << 8) | (head[29] << 16));
        return { width: w, height: h };
      }
      if (chunk === 'VP8L' && n >= 25) {
        const bits = head.readUInt32LE(21);
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
      }
      if (chunk === 'VP8 ' && n >= 30) {
        return { width: head.readUInt16LE(26) & 0x3fff, height: head.readUInt16LE(28) & 0x3fff };
      }
    }
    if (n >= 2 && head[0] === 0xff && head[1] === 0xd8) {
      const stat = fs.fstatSync(fd);
      const maxRead = Math.min(stat.size, 131072);
      const buf = Buffer.alloc(maxRead);
      const got = fs.readSync(fd, buf, 0, maxRead, 0);
      let pos = 2;
      while (pos + 4 < got) {
        if (buf[pos] !== 0xff) { pos += 1; continue; }
        while (pos < got && buf[pos] === 0xff) pos += 1;
        if (pos >= got) break;
        const marker = buf[pos++];
        if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) continue;
        if (pos + 2 > got) break;
        const segLen = buf.readUInt16BE(pos);
        if (segLen < 2) break;
        if (
          (marker >= 0xc0 && marker <= 0xc3) ||
          (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) ||
          (marker >= 0xcd && marker <= 0xcf)
        ) {
          if (pos + 7 <= got) {
            return { width: buf.readUInt16BE(pos + 5), height: buf.readUInt16BE(pos + 3) };
          }
          break;
        }
        pos += segLen;
      }
    }
  } catch {
    // Fallback to zero dims
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
  return { width: 0, height: 0 };
}

function tierFromDims(w, h) {
  const m = Math.max(w || 0, h || 0);
  if (m >= 3600) return '4K';
  if (m >= 2500) return '2.5K';
  if (m >= 1900) return '2K';
  if (m >= 1400) return '1.5K';
  return m > 0 ? '1K' : '';
}

function orientationFromDims(w, h, fallbackPortrait = false) {
  if (w > 0 && h > 0) {
    if (w > h * 1.1) return 'landscape';
    if (h > w * 1.1) return 'portrait';
    return 'square';
  }
  return fallbackPortrait ? 'portrait' : 'landscape';
}

const DEFAULT_COMPOSITION = {
  focusX: 50,
  focusY: 32,
  brightness: 0.94,
  saturation: 1.04,
  homeScrim: 0.24,
  chatScrim: 0.68,
  sidebarOpacity: 0.78,
  cardOpacity: 0.80,
  safeSide: 'center',
};

function clamp(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function safeJsonRead(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

function isContainedPath(parentDir, targetPath) {
  const resolvedParent = path.resolve(parentDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedParent, resolvedTarget);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function hexToRgb(hex) {
  if (typeof hex !== 'string') return null;
  const clean = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null;
  return {
    r: parseInt(clean.slice(0, 2), 16),
    g: parseInt(clean.slice(2, 4), 16),
    b: parseInt(clean.slice(4, 6), 16),
  };
}

function rgbToHex(r, g, b) {
  const f = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `#${f(r)}${f(g)}${f(b)}`;
}

function rgbToHsl(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return { h: h * 60, s, l };
}

function hslToRgb(h, s, l) {
  const hn = (((h % 360) + 360) % 360) / 360;
  if (s === 0) {
    const v = Math.round(l * 255);
    return { r: v, g: v, b: v };
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue2rgb = (t) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  return {
    r: Math.round(hue2rgb(hn + 1 / 3) * 255),
    g: Math.round(hue2rgb(hn) * 255),
    b: Math.round(hue2rgb(hn - 1 / 3) * 255),
  };
}

function relativeLuminance(r, g, b) {
  const conv = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * conv(r) + 0.7152 * conv(g) + 0.0722 * conv(b);
}

function rgbaStr(hex, alpha, fallback = '13, 9, 20') {
  const rgb = hexToRgb(hex);
  const a = clamp(alpha, 0, 1, 0.8);
  if (!rgb) return `rgba(${fallback}, ${a})`;
  return `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${a.toFixed(3)})`;
}

function rgbTriple(hex, fallback = '13 9 20') {
  const rgb = hexToRgb(hex);
  if (!rgb) return fallback;
  return `${rgb.r} ${rgb.g} ${rgb.b}`;
}

function isCoolHue(h) {
  const deg = ((h % 360) + 360) % 360;
  return deg >= 165 && deg <= 325;
}

function extractPaletteFromNativeImage(img, mode = 'dark') {
  const sample = img.resize({ width: 96, height: 64, quality: 'good' });
  const bitmap = sample.toBitmap(); // BGRA on Windows/macOS/Linux
  const BIN_COUNT = 36; // 10-degree fine hue resolution
  const buckets = new Array(BIN_COUNT).fill(null).map(() => ({
    weight: 0,
    cosSum: 0,
    sinSum: 0,
    sSum: 0,
    lSum: 0,
  }));
  let darkR = 0;
  let darkG = 0;
  let darkB = 0;
  let darkCount = 0;
  let allR = 0;
  let allG = 0;
  let allB = 0;
  let totalPixels = 0;

  for (let i = 0; i + 3 < bitmap.length; i += 4) {
    const b = bitmap[i];
    const g = bitmap[i + 1];
    const r = bitmap[i + 2];
    const a = bitmap[i + 3];
    if (a < 128) continue;
    totalPixels += 1;
    allR += r;
    allG += g;
    allB += b;
    const { h, s, l } = rgbToHsl(r, g, b);
    if (l < 0.30) {
      darkR += r;
      darkG += g;
      darkB += b;
      darkCount += 1;
    }
    // Strongly favor luminous, saturated signature highlights over muddy shadow areas
    if (s >= 0.28 && l >= 0.22 && l <= 0.86) {
      const idx = Math.floor(((h % 360) + 360) % 360 / (360 / BIN_COUNT)) % BIN_COUNT;
      const chromaWeight = s * s * (1 - Math.abs(2 * l - 1) * 0.72);
      const rad = (h * Math.PI) / 180;
      const bk = buckets[idx];
      bk.weight += chromaWeight;
      bk.cosSum += Math.cos(rad) * chromaWeight;
      bk.sinSum += Math.sin(rad) * chromaWeight;
      bk.sSum += s * chromaWeight;
      bk.lSum += l * chromaWeight;
    }
  }

  // Smooth circular 3-bin neighborhood so split peaks consolidate cleanly
  const smoothed = buckets.map((bk, idx) => {
    const prev = buckets[(idx - 1 + BIN_COUNT) % BIN_COUNT];
    const next = buckets[(idx + 1) % BIN_COUNT];
    const totalW = bk.weight + 0.45 * (prev.weight + next.weight);
    const cosSum = bk.cosSum + 0.45 * (prev.cosSum + next.cosSum);
    const sinSum = bk.sinSum + 0.45 * (prev.sinSum + next.sinSum);
    const sSum = bk.sSum + 0.45 * (prev.sSum + next.sSum);
    const hue = totalW > 0 ? ((Math.atan2(sinSum, cosSum) * 180) / Math.PI + 360) % 360 : idx * 10;
    const sat = totalW > 0 ? sSum / totalW : 0.72;
    return { idx, weight: totalW, hue, sat };
  }).filter((b) => b.weight > 0).sort((a, b) => b.weight - a.weight);

  let primaryHue = 32;
  let primarySat = 0.82;
  if (smoothed.length > 0) {
    primaryHue = smoothed[0].hue;
    primarySat = Math.max(0.68, Math.min(0.92, smoothed[0].sat * 1.12));
  }

  const coolMood = isCoolHue(primaryHue);
  // Warm palettes fall back to champagne-gold (+26deg) instead of random magenta; cool palettes pair with orchid-pink (-54deg)
  let secondaryHue = coolMood ? (primaryHue + 306) % 360 : (primaryHue + 26) % 360;
  let secondarySat = Math.max(0.64, primarySat * 0.94);
  for (let i = 1; i < smoothed.length; i += 1) {
    const cand = smoothed[i];
    const diff = Math.min(Math.abs(cand.hue - primaryHue), 360 - Math.abs(cand.hue - primaryHue));
    if (diff >= 34 && cand.weight >= smoothed[0].weight * 0.12) {
      secondaryHue = cand.hue;
      secondarySat = Math.max(0.62, Math.min(0.90, cand.sat * 1.08));
      break;
    }
  }

  const baseSrcR = darkCount > 30 ? darkR / darkCount : (totalPixels ? allR / totalPixels : 16);
  const baseSrcG = darkCount > 30 ? darkG / darkCount : (totalPixels ? allG / totalPixels : 14);
  const baseSrcB = darkCount > 30 ? darkB / darkCount : (totalPixels ? allB / totalPixels : 28);
  const baseHsl = rgbToHsl(baseSrcR, baseSrcG, baseSrcB);
  const baseHue = baseHsl.s > 0.08 ? baseHsl.h : primaryHue;

  const isLight = mode === 'light';
  const primRgb = hslToRgb(primaryHue, primarySat, isLight ? 0.44 : 0.69);
  const secRgb = hslToRgb(secondaryHue, secondarySat, isLight ? 0.48 : 0.67);
  // Harmonious cyan/sky accent for keywords instead of blindly rotating +185deg into neon yellow
  const coolAccentHue = coolMood ? 196 : 206;
  const coolRgb = hslToRgb(coolAccentHue, 0.88, isLight ? 0.42 : 0.72);
  const primaryHex = rgbToHex(primRgb.r, primRgb.g, primRgb.b);
  const secHex = rgbToHex(secRgb.r, secRgb.g, secRgb.b);
  const coolHex = rgbToHex(coolRgb.r, coolRgb.g, coolRgb.b);

  const primLum = relativeLuminance(primRgb.r, primRgb.g, primRgb.b);
  const primaryForeground = primLum > 0.32 ? (coolMood ? '#090e1c' : '#170e0a') : '#f8f9ff';

  const highlightTint = coolMood ? '220, 234, 255' : '255, 234, 214';

  if (isLight) {
    const bg = hslToRgb(baseHue, 0.24, 0.94);
    const shell = hslToRgb(baseHue, 0.26, 0.91);
    const card = hslToRgb(baseHue, 0.28, 0.97);
    const raised = hslToRgb(baseHue, 0.20, 0.985);
    const well = hslToRgb(baseHue, 0.24, 0.89);
    const selected = hslToRgb(primaryHue, 0.36, 0.88);
    const fg = hslToRgb(baseHue, 0.20, 0.16);
    const fg2 = hslToRgb(baseHue, 0.16, 0.30);
    const muted = hslToRgb(baseHue, 0.14, 0.44);
    return {
      palette: {
        background: rgbToHex(bg.r, bg.g, bg.b),
        shell: rgbToHex(shell.r, shell.g, shell.b),
        sidebar: rgbToHex(shell.r, shell.g, shell.b),
        card: rgbToHex(card.r, card.g, card.b),
        onyxFrame: rgbToHex(shell.r, shell.g, shell.b),
        onyxWell: rgbToHex(well.r, well.g, well.b),
        onyxRaised: rgbToHex(raised.r, raised.g, raised.b),
        onyxSelected: rgbToHex(selected.r, selected.g, selected.b),
        onyxKey: rgbToHex(raised.r, raised.g, raised.b),
        foreground: rgbToHex(fg.r, fg.g, fg.b),
        secondaryForeground: rgbToHex(fg2.r, fg2.g, fg2.b),
        mutedForeground: rgbToHex(muted.r, muted.g, muted.b),
        placeholder: rgbToHex(muted.r, muted.g, muted.b),
        primary: primaryHex,
        primaryForeground,
        accentSecondary: secHex,
        accentCool: coolHex,
        link: primaryHex,
        border: rgbaStr(primaryHex, 0.22),
        cardBorder: rgbaStr(primaryHex, 0.18),
        cardEdge: rgbaStr(primaryHex, 0.24),
        glassBorder: rgbaStr(primaryHex, 0.22),
        glassHighlight: 'rgba(255, 255, 255, 0.72)',
        homeGlow: rgbaStr(primaryHex, 0.18),
        sashLine: rgbaStr(primaryHex, 0.46),
        sashGlow: rgbaStr(secHex, 0.22),
        codeForeground: primaryHex,
      },
      syntax: {
        defaultFg: '#24222c',
        comment: '#756f82',
        punctuation: '#5c556a',
        property: secHex,
        deleted: '#c42b4f',
        inserted: '#2c7e52',
        tag: '#b33663',
        constant: '#7a49b5',
        number: '#7a49b5',
        string: '#2c7e52',
        attrName: '#8f5222',
        builtin: primaryHex,
        operator: '#4c4658',
        variable: '#24222c',
        attrValue: '#2c7e52',
        keyword: '#2368b8',
        function: primaryHex,
        className: '#9a5b1e',
        regex: '#b85418',
      },
    };
  }

  const bg = hslToRgb(baseHue, 0.34, 0.06);
  const shell = hslToRgb(baseHue, 0.32, 0.088);
  const sidebar = hslToRgb(baseHue, 0.32, 0.095);
  const card = hslToRgb(baseHue, 0.30, 0.125);
  const raised = hslToRgb(baseHue, 0.28, 0.148);
  const well = hslToRgb(baseHue, 0.34, 0.072);
  const selected = hslToRgb(primaryHue, 0.32, 0.185);
  const key = hslToRgb(baseHue, 0.26, 0.185);
  const fg = hslToRgb(coolMood ? baseHue : primaryHue, 0.34, 0.95);
  const fg2 = hslToRgb(baseHue, 0.22, 0.82);
  const muted = hslToRgb(baseHue, 0.18, 0.63);
  const placeholder = hslToRgb(baseHue, 0.15, 0.49);
  const linkRgb = hslToRgb(primaryHue, Math.min(0.95, primarySat), 0.76);
  const fnRgb = hslToRgb(primaryHue, 0.90, 0.75);
  const clsRgb = coolMood
    ? hslToRgb(258, 0.88, 0.81)
    : hslToRgb((primaryHue + 16) % 360, 0.88, 0.77);

  return {
    palette: {
      background: rgbToHex(bg.r, bg.g, bg.b),
      shell: rgbToHex(shell.r, shell.g, shell.b),
      sidebar: rgbToHex(sidebar.r, sidebar.g, sidebar.b),
      card: rgbToHex(card.r, card.g, card.b),
      onyxFrame: rgbToHex(shell.r, shell.g, shell.b),
      onyxWell: rgbToHex(well.r, well.g, well.b),
      onyxRaised: rgbToHex(raised.r, raised.g, raised.b),
      onyxSelected: rgbToHex(selected.r, selected.g, selected.b),
      onyxKey: rgbToHex(key.r, key.g, key.b),
      foreground: rgbToHex(fg.r, fg.g, fg.b),
      secondaryForeground: rgbToHex(fg2.r, fg2.g, fg2.b),
      mutedForeground: rgbToHex(muted.r, muted.g, muted.b),
      placeholder: rgbToHex(placeholder.r, placeholder.g, placeholder.b),
      primary: primaryHex,
      primaryForeground,
      accentSecondary: secHex,
      accentCool: coolHex,
      link: rgbToHex(linkRgb.r, linkRgb.g, linkRgb.b),
      border: rgbaStr(primaryHex, 0.18),
      cardBorder: `rgba(${highlightTint}, 0.11)`,
      cardEdge: rgbaStr(primaryHex, 0.22),
      glassBorder: rgbaStr(primaryHex, 0.21),
      glassHighlight: `rgba(${highlightTint}, 0.09)`,
      homeGlow: rgbaStr(primaryHex, 0.21),
      sashLine: rgbaStr(primaryHex, 0.52),
      sashGlow: rgbaStr(secHex, 0.26),
      codeForeground: rgbToHex(fnRgb.r, fnRgb.g, fnRgb.b),
    },
    syntax: {
      defaultFg: rgbToHex(fg.r, fg.g, fg.b),
      comment: rgbToHex(muted.r, muted.g, muted.b),
      punctuation: coolMood ? '#c5d0ec' : '#d8c7d4',
      property: secHex,
      deleted: '#ff6b8b',
      inserted: coolMood ? '#8ee6b8' : '#a8df8e',
      tag: secHex,
      constant: coolMood ? '#f7ca72' : '#c59bff',
      number: coolMood ? '#f7ca72' : '#c59bff',
      string: coolMood ? '#8ee6b8' : '#a8df8e',
      attrName: secHex,
      builtin: rgbToHex(fnRgb.r, fnRgb.g, fnRgb.b),
      operator: coolMood ? '#cbd5f0' : '#e3c8d8',
      variable: rgbToHex(fg.r, fg.g, fg.b),
      attrValue: coolMood ? '#8ee6b8' : '#a8df8e',
      keyword: coolHex,
      function: rgbToHex(fnRgb.r, fnRgb.g, fnRgb.b),
      className: rgbToHex(clsRgb.r, clsRgb.g, clsRgb.b),
      regex: primaryHex,
    },
  };
}

function slugify(str) {
  const base = String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return base || `theme-${Date.now().toString(36)}`;
}

function isHubUrl(url) {
  return typeof url === 'string' && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(url);
}

function initThemeHook({ themeRoot, shimDir }) {
  const { app, protocol, session, nativeImage, dialog } = electron;

  const configPath = path.join(themeRoot, 'config.json');
  const presetsDir = path.join(themeRoot, 'presets');
  const cacheDir = path.join(themeRoot, 'cache');
  const thumbsCacheDir = path.join(cacheDir, 'thumbs');
  const coreCssPath = path.join(themeRoot, 'engine', 'theme-core.css');
  const studioUiPath = path.join(themeRoot, 'engine', 'studio-ui.js');
  const statusFilePath = path.join(cacheDir, 'runtime-status.json');

  const privilegeConfig = {
    scheme: SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      bypassCSP: true,
    },
  };

  let schemeRegistered = false;
  const origRegisterSchemes = protocol.registerSchemesAsPrivileged.bind(protocol);
  protocol.registerSchemesAsPrivileged = (customSchemes) => {
    const list = Array.isArray(customSchemes) ? [...customSchemes] : [];
    if (!list.some((item) => item && item.scheme === SCHEME)) {
      list.push(privilegeConfig);
    }
    schemeRegistered = true;
    return origRegisterSchemes(list);
  };

  function ensureSchemeRegistered() {
    if (!schemeRegistered && !app.isReady()) {
      schemeRegistered = true;
      origRegisterSchemes([privilegeConfig]);
    }
  }

  const galleryIndex = new Map();
  const hubContentsMap = new Map(); // webContents.id -> { wc, cssKey }
  const wcApplyQueues = new Map(); // webContents.id -> Promise<void>
  const activeWatchers = [];
  let lastInternalConfigWriteAt = 0;

  function loadConfig() {
    const raw = safeJsonRead(configPath, {});
    return {
      ...DEFAULT_CONFIG,
      ...(raw && typeof raw === 'object' ? raw : {}),
      titlesPath: typeof raw?.titlesPath === 'string' ? raw.titlesPath : DEFAULT_CONFIG.titlesPath,
      realesrganDir: typeof raw?.realesrganDir === 'string' ? raw.realesrganDir : DEFAULT_CONFIG.realesrganDir,
      overrides: raw && typeof raw.overrides === 'object' && raw.overrides !== null && !Array.isArray(raw.overrides)
        ? raw.overrides
        : {},
      galleryRoots: Array.isArray(raw?.galleryRoots) ? raw.galleryRoots : [...DEFAULT_CONFIG.galleryRoots],
    };
  }

  function saveConfig(next) {
    const cur = loadConfig();
    const patch = next && typeof next === 'object' ? next : {};
    const merged = {
      schemaVersion: 1,
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : cur.enabled,
      activePreset: String(patch.activePreset || cur.activePreset || DEFAULT_CONFIG.activePreset),
      showCornerTrigger: typeof patch.showCornerTrigger === 'boolean' ? patch.showCornerTrigger : cur.showCornerTrigger !== false,
      titlesPath: typeof patch.titlesPath === 'string' ? patch.titlesPath : cur.titlesPath,
      galleryRoots: Array.isArray(patch.galleryRoots) ? patch.galleryRoots : cur.galleryRoots,
      realesrganDir: typeof patch.realesrganDir === 'string' ? patch.realesrganDir : cur.realesrganDir,
      overrides: patch.overrides && typeof patch.overrides === 'object' && !Array.isArray(patch.overrides)
        ? patch.overrides
        : cur.overrides,
    };
    lastInternalConfigWriteAt = Date.now();
    writeJsonAtomic(configPath, merged);
    return merged;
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
      const thumbFile = raw.thumbnail && fs.existsSync(path.join(dirPath, raw.thumbnail))
        ? raw.thumbnail
        : wallFile;
      const thumbPath = path.join(dirPath, thumbFile);
      const thumbStat = fs.statSync(thumbPath);
      const customCssPath = path.join(dirPath, 'custom.css');
      const customCss = fs.existsSync(customCssPath) ? fs.readFileSync(customCssPath, 'utf8') : '';
      result.push({
        id,
        dirName: dir.name,
        dirPath,
        name: String(raw.name || id),
        subtitle: String(raw.subtitle || ''),
        mode: raw.mode === 'light' ? 'light' : 'dark',
        wallpaper: wallFile,
        thumbnail: thumbFile,
        sourceArtwork: raw.sourceArtwork || '',
        wallpaperUrl: `${SCHEME}://${HOST}/preset/${encodeURIComponent(dir.name)}/${encodeURIComponent(wallFile)}?v=${Math.floor(wallStat.mtimeMs)}`,
        thumbUrl: `${SCHEME}://${HOST}/preset/${encodeURIComponent(dir.name)}/${encodeURIComponent(thumbFile)}?v=${Math.floor(thumbStat.mtimeMs)}`,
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
          sidebarOpacity: clamp(ov.sidebarOpacity ?? active.composition.sidebarOpacity, 0.30, 0.98, 0.78),
          cardOpacity: clamp(ov.cardOpacity ?? active.composition.cardOpacity, 0.35, 0.98, 0.80),
          safeSide: ['left', 'right', 'center'].includes(ov.safeSide ?? active.composition.safeSide)
            ? (ov.safeSide ?? active.composition.safeSide)
            : 'center',
        },
      };
    }
    return { config, presets, active, version: ENGINE_VERSION };
  }

  function buildDynamicVarsCss(state) {
    const { config, active } = state;
    if (!config.enabled || !active) {
      return '/* Antigravity Dream Studio paused */\n';
    }
    const c = active.effectiveComposition;
    const p = active.palette || {};
    const s = active.syntax || {};
    const isLight = active.mode === 'light';
    const bgHex = p.background || (isLight ? '#f4ede4' : '#0d0914');
    const shellHex = p.shell || (isLight ? '#ece2d6' : '#120d1b');
    const sidebarHex = p.sidebar || shellHex;
    const cardHex = p.card || (isLight ? '#faf5ee' : '#191326');
    const onyxRaised = p.onyxRaised || cardHex;
    const onyxFrame = p.onyxFrame || shellHex;
    const onyxWell = p.onyxWell || bgHex;
    const onyxSelected = p.onyxSelected || (isLight ? 'rgba(166, 78, 50, 0.14)' : 'rgba(240, 148, 70, 0.16)');
    const onyxKey = p.onyxKey || onyxRaised;
    const primary = p.primary || '#f09446';
    const primaryFg = p.primaryForeground || '#170e0a';
    const secAccent = p.accentSecondary || '#e35d9f';
    const coolAccent = p.accentCool || '#62b6ff';

    const fgHex = p.foreground || (isLight ? '#2a211b' : '#f5ede4');
    const bgRgb = rgbTriple(bgHex, isLight ? '244 237 228' : '13 9 20');
    const shellRgb = rgbTriple(shellHex, isLight ? '236 226 214' : '18 13 27');
    const sidebarRgb = rgbTriple(sidebarHex, shellRgb);
    const cardRgb = rgbTriple(cardHex, isLight ? '250 245 238' : '25 19 38');
    const fgRgb = rgbTriple(fgHex, isLight ? '42 33 27' : '245 237 228');
    const primaryRgb = rgbTriple(primary, '240 148 70');
    const secRgb = rgbTriple(secAccent, '227 93 159');

    const cardEdge = p.cardEdge || rgbaStr(primary, 0.20);
    const sashLine = p.sashLine || rgbaStr(primary, 0.50);
    const sashGlow = p.sashGlow || rgbaStr(secAccent, 0.24);
    const synDefaultFg = s.defaultFg || (isLight ? '#24222c' : '#f3eae0');
    const synComment = s.comment || (isLight ? '#756f82' : '#8c7a99');
    const synPunctuation = s.punctuation || (isLight ? '#5c556a' : (s.operator || '#d5c7da'));
    const synProperty = s.property || secAccent;
    const synDeleted = s.deleted || (isLight ? '#c42b4f' : '#ff6b8b');
    const synString = s.string || (isLight ? '#2c7e52' : '#a8df8e');
    const synInserted = s.inserted || synString;
    const synTag = s.tag || (isLight ? '#b33663' : secAccent);
    const synNumber = s.number || (isLight ? '#7a49b5' : '#c59bff');
    const synConstant = s.constant || synNumber;
    const synAttrName = s.attrName || (isLight ? '#8f5222' : synProperty);
    const synFunction = s.function || primary;
    const synBuiltin = s.builtin || synFunction;
    const synOperator = s.operator || (isLight ? '#4c4658' : '#e3c8d8');
    const synVariable = s.variable || synDefaultFg;
    const synAttrValue = s.attrValue || synString;
    const synKeyword = s.keyword || (isLight ? '#2368b8' : coolAccent);
    const synClassName = s.className || (isLight ? '#9a5b1e' : '#ffd08a');
    const synRegex = s.regex || (isLight ? '#b85418' : primary);

    return `
:root[data-agy-dream="active"],
body[data-agy-dream="active"] {
  color-scheme: ${isLight ? 'light' : 'dark'} !important;
  --dream-wallpaper: url("${active.wallpaperUrl}");
  --dream-focus-x: ${c.focusX}%;
  --dream-focus-y: ${c.focusY}%;
  --dream-brightness: ${c.brightness};
  --dream-saturation: ${c.saturation};
  --dream-home-scrim: ${c.homeScrim};
  --dream-chat-scrim: ${c.chatScrim};
  --dream-sidebar-alpha: ${c.sidebarOpacity};
  --dream-card-alpha: ${c.cardOpacity};
  --dream-bg-rgb: ${bgRgb};
  --dream-shell-rgb: ${shellRgb};
  --dream-sidebar-rgb: ${sidebarRgb};
  --dream-card-rgb: ${cardRgb};
  --dream-fg-rgb: ${fgRgb};
  --dream-primary-rgb: ${primaryRgb};
  --dream-secondary-rgb: ${secRgb};
  --dream-accent-secondary: ${secAccent};
  --dream-accent-cool: ${coolAccent};
  --dream-mode: ${isLight ? 'light' : 'dark'};

  /* Antigravity 2.41.x native semantic tokens */
  --background: ${bgHex} !important;
  --body-background: ${bgHex} !important;
  --content: ${bgHex} !important;
  --shell: ${shellHex} !important;
  --shell-canvas: ${shellHex} !important;
  --sidebar: ${sidebarHex} !important;
  --sidebar-secondary: ${isLight ? `rgba(${fgRgb.replace(/ /g, ', ')}, 0.08)` : `rgba(${primaryRgb.replace(/ /g, ', ')}, 0.14)`} !important;
  --sidebar-muted: ${isLight ? `rgba(${fgRgb.replace(/ /g, ', ')}, 0.045)` : `rgba(${fgRgb.replace(/ /g, ', ')}, 0.06)`} !important;
  --card: ${cardHex} !important;
  --glass: rgb(var(--dream-card-rgb) / clamp(0.38, calc(var(--dream-card-alpha) + 0.04), 0.96)) !important;
  --glass-border: ${p.glassBorder || rgbaStr(primary, 0.18)} !important;
  --glass-highlight: ${p.glassHighlight || (isLight ? 'rgba(255, 255, 255, 0.72)' : `rgba(${fgRgb.replace(/ /g, ', ')}, 0.08)`)} !important;
  --border: ${p.border || rgbaStr(primary, 0.16)} !important;
  --card-border: ${p.cardBorder || (isLight ? rgbaStr(primary, 0.18) : `rgba(${fgRgb.replace(/ /g, ', ')}, 0.11)`)} !important;
  --card-edge: ${cardEdge} !important;
  --secondary: ${isLight ? `rgba(${fgRgb.replace(/ /g, ', ')}, 0.07)` : `rgba(${fgRgb.replace(/ /g, ', ')}, 0.085)`} !important;
  --muted: ${isLight ? `rgba(${fgRgb.replace(/ /g, ', ')}, 0.05)` : `rgba(${fgRgb.replace(/ /g, ', ')}, 0.055)`} !important;
  --foreground: ${p.foreground || (isLight ? '#2a211b' : '#f5ede4')} !important;
  --secondary-foreground: ${p.secondaryForeground || (isLight ? '#534337' : '#d2c4d8')} !important;
  --muted-foreground: ${p.mutedForeground || (isLight ? '#7a6555' : '#9c8da8')} !important;
  --placeholder: ${p.placeholder || (isLight ? '#8e7767' : '#786985')} !important;
  --primary: ${primary} !important;
  --primary-foreground: ${primaryFg} !important;
  --cta: ${primary} !important;
  --cta-foreground: ${primaryFg} !important;
  --link: ${p.link || primary} !important;
  --home-glow: ${p.homeGlow || rgbaStr(primary, 0.18)} !important;
  --sash-line: ${sashLine} !important;
  --sash-glow: ${sashGlow} !important;
  --onyx-frame: rgb(var(--dream-shell-rgb) / clamp(0.45, calc(var(--dream-card-alpha) + 0.06), 0.95)) !important;
  --onyx-well: ${onyxWell} !important;
  --onyx-raised: rgb(var(--dream-card-rgb) / clamp(0.48, calc(var(--dream-card-alpha) + 0.10), 0.96)) !important;
  --onyx-selected: ${onyxSelected} !important;
  --onyx-key: ${onyxKey} !important;
  --code-foreground: ${p.codeForeground || primary} !important;
  --scrim: rgba(${bgRgb.replace(/ /g, ', ')}, ${isLight ? '0.32' : '0.68'}) !important;
}

/* Override local custom property shadowing on .dark .agy-shell / .agy-inset-shell */
body[data-agy-dream="active"] .agy-shell,
body[data-agy-dream="active"] .agy-inset-shell {
  --shell-canvas: ${shellHex} !important;
  --card-edge: ${cardEdge} !important;
  --sash-line: ${sashLine} !important;
  --sash-glow: ${sashGlow} !important;
}

/* Complete Prism syntax palette (all 19 --syntax-* tokens used by Antigravity jetbox.css) */
:root[data-agy-dream="active"],
body[data-agy-dream="active"],
body[data-agy-dream="active"] .theme-dark,
body[data-agy-dream="active"] .theme-light {
  --syntax-default-fg: ${synDefaultFg} !important;
  --syntax-comment: ${synComment} !important;
  --syntax-punctuation: ${synPunctuation} !important;
  --syntax-property: ${synProperty} !important;
  --syntax-deleted: ${synDeleted} !important;
  --syntax-inserted: ${synInserted} !important;
  --syntax-tag: ${synTag} !important;
  --syntax-constant: ${synConstant} !important;
  --syntax-number: ${synNumber} !important;
  --syntax-string: ${synString} !important;
  --syntax-attr-name: ${synAttrName} !important;
  --syntax-builtin: ${synBuiltin} !important;
  --syntax-operator: ${synOperator} !important;
  --syntax-variable: ${synVariable} !important;
  --syntax-attr-value: ${synAttrValue} !important;
  --syntax-keyword: ${synKeyword} !important;
  --syntax-function: ${synFunction} !important;
  --syntax-class-name: ${synClassName} !important;
  --syntax-regex: ${synRegex} !important;
}
`;
  }

  function buildFullCss(state) {
    const core = fs.existsSync(coreCssPath) ? fs.readFileSync(coreCssPath, 'utf8') : '';
    const dynamicVars = buildDynamicVarsCss(state);
    const presetCustom = state.config.enabled && state.active?.customCss ? `\n${state.active.customCss}\n` : '';
    return `${dynamicVars}\n${core}\n${presetCustom}`;
  }

  function scanLiveRoots(roots, titlesMap, { updateGalleryIndex = true } = {}) {
    if (updateGalleryIndex) galleryIndex.clear();
    const items = [];
    const seenReal = new Set();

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
        const displayRelPath = parentIsLib ? `library/${relFromLib}` : path.relative(rootLabel, real).replace(/\\/g, '/');
        const rawGroup = path.basename(path.dirname(real));
        const group = rawGroup.toLowerCase();
        const rootBase = path.basename(rootLabel).toLowerCase();
        const category = rootBase === 'portraits' ? 'portraits' : (rootBase === 'stickers' ? 'stickers' : 'wallpapers');
        const stem = entry.name.replace(/\.[^.]+$/, '');
        const meta = (titlesMap && titlesMap[stem]) || {};
        const { width, height } = probeImageDimensions(real);
        const orientation = orientationFromDims(width, height, category === 'portraits');
        const resolutionTier = tierFromDims(width, height) || (/4k|3840/i.test(stem) ? '4K' : (/2560|2k/i.test(stem) ? '2K' : ''));
        const focus = Array.isArray(meta.focus) && meta.focus.length === 2 ? meta.focus : null;
        const groupLabel = CHAR_LABELS[group] || rawGroup;
        const title = meta.title || `${groupLabel} · ${stem.replace(/[-_]+/g, ' ')}`;

        if (updateGalleryIndex) {
          galleryIndex.set(id, { id, fullPath: real, size: st.size, mtimeMs: st.mtimeMs, focus, title });
        }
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
          relPath: displayRelPath,
          path: displayRelPath,
          absPath: real,
          sizeMB: Number((st.size / 1048576).toFixed(2)),
          mtimeMs: Math.floor(st.mtimeMs),
          thumbUrl: `${SCHEME}://${HOST}/gallery-thumb/${id}?v=${Math.floor(st.mtimeMs)}`,
        });
      }
    }

    for (const rootDir of roots || []) {
      if (typeof rootDir === 'string' && fs.existsSync(rootDir)) {
        walk(rootDir, rootDir, 0);
      }
    }

    const catRank = { wallpapers: 0, portraits: 1, stickers: 2 };
    const tierRank = { '4K': 0, '2.5K': 1, '2K': 2, '1.5K': 3, '1K': 4, '': 5 };
    items.sort((a, b) => {
      const cDiff = (catRank[a.category] ?? 9) - (catRank[b.category] ?? 9);
      if (cDiff !== 0) return cDiff;
      const tDiff = (tierRank[a.resolutionTier] ?? 9) - (tierRank[b.resolutionTier] ?? 9);
      if (tDiff !== 0) return tDiff;
      const gDiff = a.group.localeCompare(b.group);
      if (gDiff !== 0) return gDiff;
      return a.title.localeCompare(b.title, 'zh-CN');
    });
    return items;
  }

  function pruneOrphanGalleryThumbs(validIds) {
    try {
      if (!fs.existsSync(thumbsCacheDir)) return;
      const keep = validIds instanceof Set ? validIds : new Set(validIds || []);
      for (const entry of fs.readdirSync(thumbsCacheDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const stem = entry.name.replace(/\.[^.]+$/, '');
        if (!keep.has(stem)) {
          try { fs.rmSync(path.join(thumbsCacheDir, entry.name), { force: true }); } catch {}
        }
      }
    } catch {
      // Non-fatal cache prune
    }
  }

  function scanGallery(cfgOrRoots) {
    const cfg = Array.isArray(cfgOrRoots) ? { ...loadConfig(), galleryRoots: cfgOrRoots } : (cfgOrRoots || loadConfig());
    const titlesMap = cfg.titlesPath && fs.existsSync(cfg.titlesPath) ? safeJsonRead(cfg.titlesPath, {}) : {};
    const items = scanLiveRoots(cfg.galleryRoots, titlesMap, { updateGalleryIndex: true });
    pruneOrphanGalleryThumbs(new Set(galleryIndex.keys()));
    return items;
  }

  function getLibraryRootDir(cfg) {
    const first = (cfg.galleryRoots || [])[0];
    if (!first) return null;
    const parent = path.dirname(first);
    if (path.basename(parent).toLowerCase() !== 'library' || !fs.existsSync(parent)) return null;
    // Only sync Lookbook index/thumbs if the folder is already a Lookbook-managed library (.index.js or .thumbs/)
    const isManaged =
      fs.existsSync(path.join(parent, '.index.js')) ||
      fs.existsSync(path.join(parent, '.thumbs'));
    return isManaged ? parent : null;
  }

  function fitThumbDims(w, h, maxW, maxH) {
    if (!w || !h) return { width: maxW, height: 0 };
    const scale = Math.min(1, maxW / w, maxH / h);
    return {
      width: Math.max(1, Math.round(w * scale)),
      height: Math.max(1, Math.round(h * scale)),
    };
  }

  function ensureLookbookThumb(thumbsDir, item) {
    try {
      const key = crypto.createHash('sha256').update(String(item.path || '').toLowerCase()).digest('hex').slice(0, 16);
      const isSticker = item.category === 'stickers';
      const isPortrait = item.category === 'portraits' || item.orientation === 'portrait';
      const ext = isSticker ? '.png' : '.jpg';
      const fileName = `${key}${ext}`;
      const outPath = path.join(thumbsDir, fileName);
      const maxW = isSticker ? 440 : (isPortrait ? 500 : 600);
      const maxH = isSticker ? 440 : (isPortrait ? 680 : 600);

      if (fs.existsSync(outPath)) {
        const st = fs.statSync(outPath);
        if (st.mtimeMs >= (item.mtimeMs || 0) && st.size > 256) {
          const d = probeImageDimensions(outPath);
          return {
            fileName,
            thumb: `library/.thumbs/${fileName}`,
            thumbWidth: d.width || fitThumbDims(item.width, item.height, maxW, maxH).width,
            thumbHeight: d.height || fitThumbDims(item.width, item.height, maxW, maxH).height,
          };
        }
      }

      const img = nativeImage.createFromPath(item.absPath);
      if (img.isEmpty()) return null;
      const sz = img.getSize();
      const target = fitThumbDims(sz.width || item.width, sz.height || item.height, maxW, maxH);
      const needsResize = sz.width > target.width || sz.height > target.height;
      const resized = needsResize
        ? img.resize({ width: target.width, height: target.height, quality: 'good' })
        : img;
      const buf = isSticker ? resized.toPNG() : resized.toJPEG(84);
      const tmp = `${outPath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, outPath);
      const outSz = resized.getSize();
      return {
        fileName,
        thumb: `library/.thumbs/${fileName}`,
        thumbWidth: outSz.width || target.width,
        thumbHeight: outSz.height || target.height,
      };
    } catch {
      return null;
    }
  }

  let lookbookSyncInFlight = false;
  let lookbookSyncPendingCfg = null;

  function syncLookbookIndex(cfg) {
    if (lookbookSyncInFlight) {
      lookbookSyncPendingCfg = cfg || loadConfig();
      return;
    }
    lookbookSyncInFlight = true;
    try {
      const resolvedCfg = cfg || loadConfig();
      const libDir = getLibraryRootDir(resolvedCfg);
      if (!libDir) return;
      const titlesMap = resolvedCfg.titlesPath && fs.existsSync(resolvedCfg.titlesPath)
        ? safeJsonRead(resolvedCfg.titlesPath, {})
        : {};
      const allRoots = ['wallpapers', 'portraits', 'stickers']
        .map((sub) => path.join(libDir, sub))
        .filter((d) => fs.existsSync(d));
      const thumbsDir = path.join(libDir, '.thumbs');
      fs.mkdirSync(thumbsDir, { recursive: true });
      const validThumbFiles = new Set();

      const allItems = scanLiveRoots(allRoots, titlesMap, { updateGalleryIndex: false }).map((it) => {
        const thumbInfo = ensureLookbookThumb(thumbsDir, it);
        if (thumbInfo?.fileName) validThumbFiles.add(thumbInfo.fileName);
        return {
          id: it.id,
          title: it.title,
          character: it.character,
          characterLabel: it.characterLabel,
          persona: it.persona,
          category: it.category,
          series: it.series,
          tags: it.tags,
          orientation: it.orientation,
          resolutionTier: it.resolutionTier,
          width: it.width,
          height: it.height,
          sizeMB: it.sizeMB,
          path: it.path,
          absPath: it.absPath,
          ...(thumbInfo
            ? {
                thumb: thumbInfo.thumb,
                thumbWidth: thumbInfo.thumbWidth,
                thumbHeight: thumbInfo.thumbHeight,
              }
            : {}),
        };
      });

      // Prune orphan lookbook thumbnails when source artwork is deleted or renamed
      try {
        for (const entry of fs.readdirSync(thumbsDir, { withFileTypes: true })) {
          if (!entry.isFile()) continue;
          if (!validThumbFiles.has(entry.name)) {
            try { fs.rmSync(path.join(thumbsDir, entry.name), { force: true }); } catch {}
          }
        }
      } catch {}

      const outPath = path.join(libDir, '.index.js');
      const tmp = `${outPath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, `window.__AI_ART_LIBRARY_ITEMS__ = ${JSON.stringify(allItems)};\n`, 'utf8');
      fs.renameSync(tmp, outPath);
    } catch {
      // Non-fatal background lookbook sync
    } finally {
      lookbookSyncInFlight = false;
      if (lookbookSyncPendingCfg) {
        const nextCfg = lookbookSyncPendingCfg;
        lookbookSyncPendingCfg = null;
        syncLookbookIndex(nextCfg);
      }
    }
  }

  function ensureGalleryThumb(entry) {
    fs.mkdirSync(thumbsCacheDir, { recursive: true });
    const outPath = path.join(thumbsCacheDir, `${entry.id}.jpg`);
    if (fs.existsSync(outPath)) {
      const st = fs.statSync(outPath);
      if (st.mtimeMs >= entry.mtimeMs && st.size > 1024) {
        return fs.readFileSync(outPath);
      }
    }
    const img = nativeImage.createFromPath(entry.fullPath);
    if (img.isEmpty()) {
      return fs.readFileSync(entry.fullPath);
    }
    const resized = img.resize({ width: 320, quality: 'good' });
    const jpg = resized.toJPEG(82);
    fs.writeFileSync(outPath, jpg);
    return jpg;
  }

  function tryUpscaleWithRealEsrgan(sourcePath, tool) {
    return new Promise((resolve) => {
      if (!tool || !fs.existsSync(tool.exe)) {
        resolve(null);
        return;
      }
      const outTmp = path.join(os.tmpdir(), `agy-upscale-${process.pid}-${Date.now()}.png`);
      execFile(
        tool.exe,
        ['-i', sourcePath, '-o', outTmp, '-n', 'realesrgan-x4plus-anime', '-f', 'png'],
        { cwd: tool.cwd, timeout: 45000, windowsHide: true },
        (err) => {
          if (err || !fs.existsSync(outTmp)) {
            try { fs.rmSync(outTmp, { force: true }); } catch {}
            resolve(null);
            return;
          }
          resolve(outTmp);
        },
      );
    });
  }

  async function createPresetFromImage({ sourcePath, name, mode, focus }) {
    if (!sourcePath || !fs.existsSync(sourcePath)) {
      throw new Error('Source image file not found');
    }
    const ext = path.extname(sourcePath).toLowerCase();
    if (!ALLOWED_IMAGE_EXTS.has(ext)) {
      throw new Error(`Unsupported image extension: ${ext}`);
    }
    let img = nativeImage.createFromPath(sourcePath);
    if (img.isEmpty()) {
      throw new Error('Failed to decode source image');
    }
    let size = img.getSize();
    let upscaledTmp = null;
    let effectivePath = sourcePath;

    // Automatically upscale low-res artwork (< 1600px long edge) if optional Real-ESRGAN is available
    const esrgan = resolveRealEsrgan(loadConfig(), themeRoot);
    if (Math.max(size.width, size.height) > 0 && Math.max(size.width, size.height) < 1600 && esrgan) {
      upscaledTmp = await tryUpscaleWithRealEsrgan(sourcePath, esrgan);
      if (upscaledTmp) {
        const upImg = nativeImage.createFromPath(upscaledTmp);
        if (!upImg.isEmpty()) {
          img = upImg;
          size = upImg.getSize();
          effectivePath = upscaledTmp;
        }
      }
    }

    const cleanName = String(name || path.basename(sourcePath, ext))
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 64);

    // Use readable ASCII filename stem as folder slug fallback when display title is Chinese
    const asciiCandidate = cleanName.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    let id = asciiCandidate.length >= 3 ? slugify(asciiCandidate) : slugify(path.basename(sourcePath, ext));
    let presetDir = path.join(presetsDir, id);
    if (fs.existsSync(presetDir)) {
      id = `${id}-${Date.now().toString(36).slice(-4)}`;
      presetDir = path.join(presetsDir, id);
    }
    fs.mkdirSync(presetDir, { recursive: true });

    // Preserve quality: NEVER double-compress an already <= 2560px source file!
    let wallFile = 'wallpaper.jpg';
    const effExt = path.extname(effectivePath).toLowerCase();
    const effStat = fs.statSync(effectivePath);
    if (size.width <= 2560 && effStat.size <= 5 * 1024 * 1024) {
      wallFile = `wallpaper${effExt === '.jpeg' ? '.jpg' : effExt}`;
      fs.copyFileSync(effectivePath, path.join(presetDir, wallFile));
    } else {
      const targetWall = size.width > 2560 ? img.resize({ width: 2560, quality: 'best' }) : img;
      fs.writeFileSync(path.join(presetDir, wallFile), targetWall.toJPEG(95));
    }
    const thumbImg = size.width > 480 ? img.resize({ width: 480, quality: 'good' }) : img;
    fs.writeFileSync(path.join(presetDir, 'thumb.jpg'), thumbImg.toJPEG(86));

    const resolvedMode = mode === 'light' ? 'light' : 'dark';
    const { palette, syntax } = extractPaletteFromNativeImage(img, resolvedMode);

    if (upscaledTmp) {
      try { fs.rmSync(upscaledTmp, { force: true }); } catch {}
    }

    const focusX = Array.isArray(focus) && Number.isFinite(Number(focus[0]))
      ? clamp(focus[0], 0, 100, DEFAULT_COMPOSITION.focusX)
      : DEFAULT_COMPOSITION.focusX;
    const focusY = Array.isArray(focus) && Number.isFinite(Number(focus[1]))
      ? clamp(focus[1], 0, 100, DEFAULT_COMPOSITION.focusY)
      : (size.height > size.width ? 24 : DEFAULT_COMPOSITION.focusY);

    const manifest = {
      schemaVersion: 1,
      id,
      name: cleanName || id,
      subtitle: upscaledTmp ? `${path.basename(sourcePath)} (4K Upscaled)` : path.basename(sourcePath),
      mode: resolvedMode,
      wallpaper: wallFile,
      thumbnail: 'thumb.jpg',
      sourceArtwork: sourcePath,
      composition: {
        ...DEFAULT_COMPOSITION,
        focusX,
        focusY,
        homeScrim: resolvedMode === 'light' ? 0.18 : 0.22,
        chatScrim: resolvedMode === 'light' ? 0.62 : 0.66,
        sidebarOpacity: resolvedMode === 'light' ? 0.84 : 0.78,
        cardOpacity: resolvedMode === 'light' ? 0.86 : 0.80,
      },
      palette,
      syntax,
    };
    writeJsonAtomic(path.join(presetDir, 'theme.json'), manifest);
    return manifest;
  }

  function writeRuntimeStatus() {
    try {
      const state = resolveEffectiveState();
      writeJsonAtomic(statusFilePath, {
        engineVersion: ENGINE_VERSION,
        appVersion: app.getVersion(),
        isPackaged: app.isPackaged,
        schemeRegistered,
        themeRoot,
        shimDir,
        enabled: state.config.enabled,
        activePreset: state.active?.id || null,
        presetCount: state.presets.length,
        injectedTargets: [...hubContentsMap.keys()],
        updatedAt: new Date().toISOString(),
      });
    } catch {
      // Non-fatal diagnostics write.
    }
  }

  async function applyToWebContentsNow(wc, { injectScript = false } = {}) {
    if (!wc || wc.isDestroyed()) return;
    const url = wc.getURL();
    if (!isHubUrl(url)) return;

    const state = resolveEffectiveState();
    const css = buildFullCss(state);
    const entry = hubContentsMap.get(wc.id) || { wc, cssKey: null };

    try {
      const newKey = await wc.insertCSS(css, { cssOrigin: 'user' });
      if (wc.isDestroyed()) return;
      const prevKey = entry.cssKey;
      entry.cssKey = newKey;
      hubContentsMap.set(wc.id, entry);
      if (prevKey && prevKey !== newKey) {
        await wc.removeInsertedCSS(prevKey).catch(() => {});
      }

      // Sync active/mode/safe attributes & native dark/light classes immediately without flicker
      const activeFlag = Boolean(state.config.enabled && state.active);
      const modeVal = state.active?.mode || 'dark';
      const safeSide = state.active?.effectiveComposition?.safeSide || 'center';
      await wc.executeJavaScript(
        `(() => {
          const active = ${JSON.stringify(activeFlag)};
          const mode = ${JSON.stringify(modeVal)};
          const safeSide = ${JSON.stringify(safeSide)};
          const html = document.documentElement;
          const body = document.body;
          const THEME_CLASSES = ['dark', 'light', 'dark-theme', 'theme-dark', 'theme-light'];
          const DREAM_VARS = [
            '--dream-focus-x', '--dream-focus-y', '--dream-brightness', '--dream-saturation',
            '--dream-home-scrim', '--dream-chat-scrim', '--dream-sidebar-alpha', '--dream-card-alpha',
          ];
          const snapKey = '__AGY_DREAM_ORIG_THEME__';
          window.__AGY_DREAM_SYNCING_CLASSES__ = true;
          try {
          if (active) {
            if (!window[snapKey]) {
              const snap = (el) => {
                if (!el) return null;
                const rec = {};
                for (const cls of THEME_CLASSES) rec[cls] = el.classList.contains(cls);
                return rec;
              };
              const hasAny = THEME_CLASSES.some((cls) => html?.classList.contains(cls) || body?.classList.contains(cls));
              if (hasAny) {
                window[snapKey] = { html: snap(html), body: snap(body) };
              }
            }
            const isLight = mode === 'light';
            for (const el of [html, body]) {
              if (!el) continue;
              el.setAttribute('data-agy-dream', 'active');
              el.setAttribute('data-agy-dream-mode', mode);
              el.setAttribute('data-agy-dream-safe', safeSide);
              el.classList.toggle('dark', !isLight);
              el.classList.toggle('theme-dark', !isLight);
              el.classList.toggle('light', isLight);
              el.classList.toggle('theme-light', isLight);
              if (el === body) el.classList.toggle('dark-theme', !isLight);
            }
          } else {
            const orig = window[snapKey];
            for (const [el, rec] of [[html, orig?.html], [body, orig?.body]]) {
              if (!el) continue;
              el.removeAttribute('data-agy-dream');
              el.removeAttribute('data-agy-dream-mode');
              el.removeAttribute('data-agy-dream-safe');
              el.removeAttribute('data-agy-dream-peek');
              el.removeAttribute('data-agy-dream-peek-transition');
              for (const v of DREAM_VARS) el.style.removeProperty(v);
              if (rec) {
                for (const cls of THEME_CLASSES) el.classList.toggle(cls, Boolean(rec[cls]));
              }
            }
            delete window[snapKey];
          }
          } finally {
            window.__AGY_DREAM_SYNCING_CLASSES__ = false;
          }
          if (window.__AGY_DREAM_STUDIO__ && typeof window.__AGY_DREAM_STUDIO__.syncState === 'function') {
            window.__AGY_DREAM_STUDIO__.syncState(${JSON.stringify({
              config: state.config,
              presets: state.presets.map((p) => ({
                id: p.id,
                name: p.name,
                subtitle: p.subtitle,
                mode: p.mode,
                wallpaperUrl: p.wallpaperUrl,
                thumbUrl: p.thumbUrl,
                composition: p.composition,
                palette: p.palette,
              })),
              activeId: state.active?.id || null,
              effectiveComposition: state.active?.effectiveComposition || DEFAULT_COMPOSITION,
            })});
          }
        })();`,
        true,
      ).catch(() => {});

      if (injectScript && !wc.isDestroyed() && fs.existsSync(studioUiPath)) {
        const uiCode = fs.readFileSync(studioUiPath, 'utf8');
        await wc.executeJavaScript(uiCode, true).catch((err) => {
          console.error('[agy-theme] studio-ui injection error:', err);
        });
      }
      writeRuntimeStatus();
    } catch (err) {
      console.error('[agy-theme] applyToWebContents error:', err);
    }
  }

  function applyToWebContents(wc, { injectScript = false } = {}) {
    if (!wc || wc.isDestroyed()) return Promise.resolve();
    const id = wc.id;
    const prev = wcApplyQueues.get(id) || Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() => applyToWebContentsNow(wc, { injectScript }));
    const settled = next.finally(() => {
      if (wcApplyQueues.get(id) === settled) {
        wcApplyQueues.delete(id);
      }
    });
    wcApplyQueues.set(id, settled);
    return settled;
  }

  function broadcastRefresh({ reinjectScript = false } = {}) {
    for (const [id, entry] of hubContentsMap.entries()) {
      if (!entry.wc || entry.wc.isDestroyed()) {
        hubContentsMap.delete(id);
        continue;
      }
      void applyToWebContents(entry.wc, { injectScript: reinjectScript });
    }
  }

  function jsonResponse(data, status = 200) {
    return new Response(JSON.stringify(data), {
      status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
      },
    });
  }

  function checkMutationOrigin(request) {
    const origin = request.headers.get('origin') || request.headers.get('referer') || '';
    if (!origin) return true; // Electron same-session fetch without origin header
    return /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(origin);
  }

  function registerProtocolHandler() {
    session.defaultSession.protocol.handle(SCHEME, async (request) => {
      try {
        const url = new URL(request.url);
        if (url.hostname !== HOST) {
          return new Response('Forbidden host', { status: 403 });
        }
        const segments = url.pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s));

        if (request.method === 'OPTIONS') {
          return new Response(null, {
            status: 204,
            headers: {
              'Access-Control-Allow-Origin': '*',
              'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
              'Access-Control-Allow-Headers': 'Content-Type',
            },
          });
        }

        // GET /preset/<dirName>/<fileName>
        if (request.method === 'GET' && segments[0] === 'preset' && segments.length === 3) {
          const [, dirName, fileName] = segments;
          const filePath = path.join(presetsDir, dirName, fileName);
          if (!isContainedPath(presetsDir, filePath) || !fs.existsSync(filePath)) {
            return new Response('Not Found', { status: 404 });
          }
          const ext = path.extname(filePath).toLowerCase();
          if (!ALLOWED_IMAGE_EXTS.has(ext) && ext !== '.css') {
            return new Response('Forbidden type', { status: 403 });
          }
          const bytes = fs.readFileSync(filePath);
          return new Response(bytes, {
            status: 200,
            headers: {
              'Content-Type': MIME_BY_EXT[ext] || 'application/octet-stream',
              'Cache-Control': 'no-cache',
            },
          });
        }

        // GET /gallery-thumb/<id>
        if (request.method === 'GET' && segments[0] === 'gallery-thumb' && segments.length === 2) {
          const id = segments[1];
          let entry = galleryIndex.get(id);
          if (!entry) {
            scanGallery(loadConfig());
            entry = galleryIndex.get(id);
          }
          if (!entry || !fs.existsSync(entry.fullPath)) {
            return new Response('Not Found', { status: 404 });
          }
          const bytes = ensureGalleryThumb(entry);
          return new Response(bytes, {
            status: 200,
            headers: {
              'Content-Type': 'image/jpeg',
              'Cache-Control': 'max-age=3600',
            },
          });
        }

        // GET /api/state
        if (request.method === 'GET' && segments[0] === 'api' && segments[1] === 'state') {
          const state = resolveEffectiveState();
          return jsonResponse({
            version: ENGINE_VERSION,
            appVersion: app.getVersion(),
            config: state.config,
            activeId: state.active?.id || null,
            effectiveComposition: state.active?.effectiveComposition || DEFAULT_COMPOSITION,
            presets: state.presets.map((p) => ({
              id: p.id,
              name: p.name,
              subtitle: p.subtitle,
              mode: p.mode,
              wallpaperUrl: p.wallpaperUrl,
              thumbUrl: p.thumbUrl,
              composition: p.composition,
              palette: p.palette,
            })),
          });
        }

        // GET /api/gallery
        if (request.method === 'GET' && segments[0] === 'api' && segments[1] === 'gallery') {
          const cfg = loadConfig();
          const items = scanGallery(cfg);
          syncLookbookIndex(cfg);
          return jsonResponse({ roots: cfg.galleryRoots, items });
        }

        // Mutating POST endpoints
        if (request.method === 'POST' && segments[0] === 'api') {
          if (!checkMutationOrigin(request)) {
            return jsonResponse({ error: 'Forbidden origin' }, 403);
          }
          let body = {};
          try {
            const txt = await request.text();
            body = txt ? JSON.parse(txt) : {};
          } catch {
            return jsonResponse({ error: 'Invalid JSON body' }, 400);
          }

          if (segments[1] === 'config') {
            const cur = loadConfig();
            const next = { ...cur };
            if (typeof body.enabled === 'boolean') next.enabled = body.enabled;
            if (typeof body.activePreset === 'string' && body.activePreset) {
              next.activePreset = body.activePreset;
            }
            if (typeof body.showCornerTrigger === 'boolean') {
              next.showCornerTrigger = body.showCornerTrigger;
            }
            if (body.override && typeof body.override === 'object' && typeof body.presetId === 'string') {
              const prevOv = cur.overrides[body.presetId] || {};
              next.overrides = {
                ...cur.overrides,
                [body.presetId]: { ...prevOv, ...body.override },
              };
            }
            if (body.resetPresetId && typeof body.resetPresetId === 'string') {
              const copy = { ...cur.overrides };
              delete copy[body.resetPresetId];
              next.overrides = copy;
            }
            saveConfig(next);
            broadcastRefresh();
            const state = resolveEffectiveState();
            return jsonResponse({
              ok: true,
              config: state.config,
              activeId: state.active?.id || null,
              effectiveComposition: state.active?.effectiveComposition || DEFAULT_COMPOSITION,
            });
          }

          if (segments[1] === 'create-preset') {
            let sourcePath = null;
            let focus = null;
            if (typeof body.galleryId === 'string') {
              let entry = galleryIndex.get(body.galleryId);
              if (!entry) {
                scanGallery(loadConfig());
                entry = galleryIndex.get(body.galleryId);
              }
              if (!entry) return jsonResponse({ error: 'Gallery image not found' }, 404);
              sourcePath = entry.fullPath;
              focus = entry.focus || null;
            }
            if (!sourcePath) return jsonResponse({ error: 'Missing galleryId' }, 400);
            const manifest = await createPresetFromImage({
              sourcePath,
              name: body.name,
              mode: body.mode,
              focus,
            });
            const cur = loadConfig();
            cur.activePreset = manifest.id;
            cur.enabled = true;
            saveConfig(cur);
            broadcastRefresh();
            return jsonResponse({ ok: true, preset: manifest });
          }

          if (segments[1] === 'import-file') {
            const picked = await dialog.showOpenDialog({
              title: '选择壁纸画作 (PNG / JPG / WebP)',
              properties: ['openFile'],
              filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
            });
            if (picked.canceled || !picked.filePaths?.[0]) {
              return jsonResponse({ ok: false, canceled: true });
            }
            const filePath = picked.filePaths[0];
            const manifest = await createPresetFromImage({
              sourcePath: filePath,
              name: body.name || path.basename(filePath, path.extname(filePath)),
              mode: body.mode || 'dark',
            });
            const cur = loadConfig();
            cur.activePreset = manifest.id;
            cur.enabled = true;
            saveConfig(cur);
            broadcastRefresh();
            return jsonResponse({ ok: true, preset: manifest });
          }

          if (segments[1] === 'add-gallery-root') {
            let folderPath = '';
            if (typeof body.folderPath === 'string' && body.folderPath.trim()) {
              folderPath = path.resolve(body.folderPath.trim());
            } else {
              const picked = await dialog.showOpenDialog({
                title: '选择本地壁纸文件夹',
                properties: ['openDirectory'],
              });
              if (picked.canceled || !picked.filePaths?.[0]) {
                return jsonResponse({ ok: false, canceled: true });
              }
              folderPath = path.resolve(picked.filePaths[0]);
            }
            if (!fs.existsSync(folderPath) || !fs.statSync(folderPath).isDirectory()) {
              return jsonResponse({ error: 'Selected folder does not exist' }, 400);
            }
            const cur = loadConfig();
            const existing = Array.isArray(cur.galleryRoots) ? cur.galleryRoots : [];
            const normTarget = folderPath.toLowerCase();
            if (!existing.some((r) => path.resolve(String(r)).toLowerCase() === normTarget)) {
              cur.galleryRoots = [...existing, folderPath];
              saveConfig(cur);
              broadcastRefresh();
            }
            return jsonResponse({ ok: true, added: folderPath, galleryRoots: cur.galleryRoots });
          }

          if (segments[1] === 'remove-gallery-root') {
            const rawTarget = typeof body.rootPath === 'string' ? body.rootPath.trim() : '';
            if (!rawTarget) {
              return jsonResponse({ error: 'Missing rootPath' }, 400);
            }
            const normTarget = path.resolve(rawTarget).toLowerCase();
            const cur = loadConfig();
            const existing = Array.isArray(cur.galleryRoots) ? cur.galleryRoots : [];
            cur.galleryRoots = existing.filter(
              (r) => String(r).toLowerCase() !== rawTarget.toLowerCase() && path.resolve(String(r)).toLowerCase() !== normTarget,
            );
            saveConfig(cur);
            broadcastRefresh();
            return jsonResponse({ ok: true, galleryRoots: cur.galleryRoots });
          }

          if (segments[1] === 'delete-preset') {
            const targetId = String(body.presetId || '');
            const presets = loadPresets();
            if (presets.length <= 1) {
              return jsonResponse({ error: 'Cannot delete the last preset' }, 400);
            }
            const found = presets.find((p) => p.id === targetId);
            if (!found) return jsonResponse({ error: 'Preset not found' }, 404);
            if (!isContainedPath(presetsDir, found.dirPath)) {
              return jsonResponse({ error: 'Invalid preset path' }, 400);
            }
            fs.rmSync(found.dirPath, { recursive: true, force: true });
            const cur = loadConfig();
            if (cur.activePreset === targetId) {
              const remaining = loadPresets();
              cur.activePreset = remaining[0]?.id || DEFAULT_CONFIG.activePreset;
            }
            delete cur.overrides[targetId];
            saveConfig(cur);
            broadcastRefresh();
            return jsonResponse({ ok: true });
          }
        }

        return new Response('Not Found', { status: 404 });
      } catch (err) {
        console.error('[agy-theme] protocol error:', err);
        return jsonResponse({ error: err?.message || 'Internal error' }, 500);
      }
    });
  }

  function setupWatchers() {
    let timer = null;
    let pendingReinject = false;
    const trigger = (reinjectScript = false) => {
      pendingReinject = pendingReinject || reinjectScript;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        const shouldReinject = pendingReinject;
        pendingReinject = false;
        timer = null;
        broadcastRefresh({ reinjectScript: shouldReinject });
      }, 160);
    };

    function addWatcher(targetDir, options, listener) {
      try {
        if (!targetDir || !fs.existsSync(targetDir)) return;
        const watcher = options ? fs.watch(targetDir, options, listener) : fs.watch(targetDir, listener);
        watcher.on('error', () => {
          // Swallow transient Windows EPERM/ENOENT watcher errors so Electron main process never crashes.
        });
        activeWatchers.push(watcher);
      } catch {
        // Ignore watcher errors on read-only or unavailable FS.
      }
    }

    // Watch parent directories (not individual files) so Windows atomic renameSync saves never detach fs.watch
    addWatcher(themeRoot, null, (_ev, fileName) => {
      if (!fileName) return;
      const base = path.basename(String(fileName)).toLowerCase();
      if (base === 'config.json') {
        if (Date.now() - lastInternalConfigWriteAt < 450) return;
        trigger(false);
      }
    });

    addWatcher(path.join(themeRoot, 'engine'), null, (_ev, fileName) => {
      if (!fileName) return;
      const base = path.basename(String(fileName)).toLowerCase();
      if (base === 'theme-core.css') trigger(false);
      else if (base === 'studio-ui.js') trigger(true);
    });

    addWatcher(presetsDir, { recursive: true }, (_ev, fileName) => {
      if (fileName && String(fileName).toLowerCase().endsWith('.tmp')) return;
      trigger(false);
    });

    // Auto-sync lookbook library/.index.js, library/.thumbs/ & cache/thumbs orphan pruning whenever library/ changes
    let libTimer = null;
    const libDir = getLibraryRootDir(loadConfig());
    addWatcher(libDir, { recursive: true }, (_ev, fileName) => {
      if (fileName) {
        const norm = String(fileName).replace(/\\/g, '/').toLowerCase();
        if (
          norm.includes('.index.js') ||
          norm === '.thumbs' ||
          norm.startsWith('.thumbs/') ||
          norm.includes('/.thumbs/') ||
          norm.endsWith('.tmp')
        ) {
          return;
        }
      }
      if (libTimer) clearTimeout(libTimer);
      libTimer = setTimeout(() => {
        libTimer = null;
        const cfg = loadConfig();
        scanGallery(cfg);
        syncLookbookIndex(cfg);
      }, 500);
    });
  }

  app.on('web-contents-created', (_event, wc) => {
    try {
      // Strictly isolate to the local Hub defaultSession and top-level/WCV views (never browser tabs, MCP apps, SSH)
      if (wc.session !== session.defaultSession) return;
      const wcType = typeof wc.getType === 'function' ? wc.getType() : '';
      if (wcType === 'webview' || wcType === 'backgroundPage') return;

      const onReady = () => {
        if (wc.isDestroyed()) return;
        const url = wc.getURL();
        if (!isHubUrl(url)) return;
        void applyToWebContents(wc, { injectScript: true });
      };

      wc.on('dom-ready', onReady);
      wc.on('destroyed', () => {
        hubContentsMap.delete(wc.id);
        wcApplyQueues.delete(wc.id);
      });
    } catch (err) {
      console.error('[agy-theme] web-contents-created listener error:', err);
    }
  });

  app.whenReady().then(() => {
    try {
      registerProtocolHandler();
      setupWatchers();
      const cfg = loadConfig();
      scanGallery(cfg);
      syncLookbookIndex(cfg);
      writeRuntimeStatus();
    } catch (err) {
      console.error('[agy-theme] whenReady init error:', err);
    }
  });

  return { ensureSchemeRegistered };
}

module.exports = {
  initThemeHook,
  extractPaletteFromNativeImage,
  ENGINE_VERSION,
};

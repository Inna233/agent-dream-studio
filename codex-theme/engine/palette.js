'use strict';

const fs = require('fs');
const path = require('path');

const ALLOWED_IMAGE_EXTS = new Set(['.webp', '.png', '.jpg', '.jpeg']);
const MIME_BY_EXT = {
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
};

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
    if (!filePath || !fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

function isContainedPath(parentDir, targetPath) {
  const resolvedParent = path.resolve(parentDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedParent, resolvedTarget);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function slugify(str) {
  const base = String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return base || `theme-${Date.now().toString(36)}`;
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
  return 0.2126 * conv(r) + 0.7152 * conv(g) + 0.722 * conv(b);
}

function rgbaStr(hex, alpha, fallback = '13, 9, 20') {
  const rgb = hexToRgb(hex);
  const a = clamp(alpha, 0, 1, 0.8);
  if (!rgb) return `rgba(${fallback}, ${a.toFixed(3)})`;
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

/**
 * 36-bin circular-smoothed HSL palette extractor matching Antigravity Dream Studio.
 * @param {Uint8Array|Buffer} pixels - Raw pixel bytes (RGBA or BGRA)
 * @param {'dark'|'light'} mode - Target palette mode
 * @param {{ bgra?: boolean }} [opts]
 */
function extractPaletteFromPixels(pixels, mode = 'dark', opts = {}) {
  const bgra = Boolean(opts.bgra);
  const BIN_COUNT = 36;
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

  if (pixels && pixels.length >= 4) {
    for (let i = 0; i + 3 < pixels.length; i += 4) {
      const r = bgra ? pixels[i + 2] : pixels[i];
      const g = pixels[i + 1];
      const b = bgra ? pixels[i] : pixels[i + 2];
      const a = pixels[i + 3];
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
      if (s >= 0.28 && l >= 0.22 && l <= 0.86) {
        const idx = Math.floor((((h % 360) + 360) % 360) / (360 / BIN_COUNT)) % BIN_COUNT;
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
  }

  const smoothed = buckets
    .map((bk, idx) => {
      const prev = buckets[(idx - 1 + BIN_COUNT) % BIN_COUNT];
      const next = buckets[(idx + 1) % BIN_COUNT];
      const totalW = bk.weight + 0.45 * (prev.weight + next.weight);
      const cosSum = bk.cosSum + 0.45 * (prev.cosSum + next.cosSum);
      const sinSum = bk.sinSum + 0.45 * (prev.sinSum + next.sinSum);
      const sSum = bk.sSum + 0.45 * (prev.sSum + next.sSum);
      const hue = totalW > 0 ? ((Math.atan2(sinSum, cosSum) * 180) / Math.PI + 360) % 360 : idx * 10;
      const sat = totalW > 0 ? sSum / totalW : 0.72;
      return { idx, weight: totalW, hue, sat };
    })
    .filter((b) => b.weight > 0)
    .sort((a, b) => b.weight - a.weight);

  let primaryHue = 32;
  let primarySat = 0.82;
  if (smoothed.length > 0) {
    primaryHue = smoothed[0].hue;
    primarySat = Math.max(0.68, Math.min(0.92, smoothed[0].sat * 1.12));
  }

  const coolMood = isCoolHue(primaryHue);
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

function probeImageDimensions(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(64);
    const n = fs.readSync(fd, head, 0, 64, 0);
    if (
      n >= 24 &&
      head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) &&
      head.toString('ascii', 12, 16) === 'IHDR'
    ) {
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
        if (buf[pos] !== 0xff) {
          pos += 1;
          continue;
        }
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

module.exports = {
  ALLOWED_IMAGE_EXTS,
  MIME_BY_EXT,
  DEFAULT_COMPOSITION,
  clamp,
  safeJsonRead,
  writeJsonAtomic,
  isContainedPath,
  slugify,
  hexToRgb,
  rgbToHex,
  rgbToHsl,
  hslToRgb,
  relativeLuminance,
  rgbaStr,
  rgbTriple,
  isCoolHue,
  extractPaletteFromPixels,
  probeImageDimensions,
  tierFromDims,
  orientationFromDims,
};

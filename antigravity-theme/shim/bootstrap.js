'use strict';

/**
 * Antigravity Dream Studio - Zero-Touch Electron Bootstrap Shim
 *
 * Placed in <antigravity>\resources\app\bootstrap.js alongside a synced package.json.
 * Stock app.asar is preserved bit-for-bit untouched as resources\app-orig.asar.
 * Uninstalling removes resources\app\ and renames app-orig.asar back to app.asar.
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_THEME_ROOT = '';

function isValidAppAsar(asarPath) {
  try {
    return fs.existsSync(asarPath) && fs.existsSync(path.join(asarPath, 'dist', 'main.js'));
  } catch {
    return false;
  }
}

function resolveOrigAsarDir() {
  const stock = path.join(__dirname, '..', 'app.asar');
  const renamed = path.join(__dirname, '..', 'app-orig.asar');
  // Prefer fresh stock app.asar if an official Antigravity auto-update wrote one alongside app-orig.asar.
  if (isValidAppAsar(stock)) return stock;
  if (isValidAppAsar(renamed)) return renamed;
  if (fs.existsSync(stock)) return stock;
  return renamed;
}

function resolveThemeRoot() {
  if (process.env.AGY_THEME_ROOT && fs.existsSync(process.env.AGY_THEME_ROOT)) {
    return process.env.AGY_THEME_ROOT;
  }
  const pointerFile = path.join(__dirname, 'theme-root.json');
  try {
    if (fs.existsSync(pointerFile)) {
      const parsed = JSON.parse(fs.readFileSync(pointerFile, 'utf8'));
      if (parsed && typeof parsed.themeRoot === 'string' && fs.existsSync(parsed.themeRoot)) {
        return parsed.themeRoot;
      }
    }
  } catch {
    // Fall back to default theme root below.
  }
  return DEFAULT_THEME_ROOT;
}

function syncShimPackageVersion(origAsarDir) {
  try {
    const asarPkgPath = path.join(origAsarDir, 'package.json');
    const localPkgPath = path.join(__dirname, 'package.json');
    if (!fs.existsSync(asarPkgPath) || !fs.existsSync(localPkgPath)) return;
    const asarPkg = JSON.parse(fs.readFileSync(asarPkgPath, 'utf8'));
    const localPkg = JSON.parse(fs.readFileSync(localPkgPath, 'utf8'));
    if (asarPkg.version && localPkg.version !== asarPkg.version) {
      localPkg.version = asarPkg.version;
      if (asarPkg.productName) localPkg.productName = asarPkg.productName;
      if (asarPkg.name) localPkg.name = asarPkg.name;
      fs.writeFileSync(localPkgPath, JSON.stringify(localPkg, null, 2) + '\n', 'utf8');
    }
  } catch {
    // Non-fatal: continue booting stock Antigravity.
  }
}

const origAsarDir = resolveOrigAsarDir();
syncShimPackageVersion(origAsarDir);

let hookInstance = null;
try {
  const themeRoot = resolveThemeRoot();
  const mainHookPath = themeRoot ? path.join(themeRoot, 'engine', 'main-hook.js') : '';
  if (mainHookPath && fs.existsSync(mainHookPath)) {
    const { initThemeHook } = require(mainHookPath);
    if (typeof initThemeHook === 'function') {
      hookInstance = initThemeHook({ themeRoot, shimDir: __dirname });
    }
  }
} catch (err) {
  try {
    console.error('[agy-theme] Failed to initialize theme hook; continuing with stock UI:', err);
  } catch {
    // Ignore console errors during early startup.
  }
}

// Always boot the untouched stock Antigravity main entry point.
require(path.join(origAsarDir, 'dist', 'main.js'));

// Fallback in case registerSchemesAsPrivileged was not invoked synchronously by main.js.
try {
  hookInstance?.ensureSchemeRegistered?.();
} catch {
  // Non-fatal.
}

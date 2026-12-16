'use strict';

const fs = require('fs');
const path = require('path');
const { rgbaStr, rgbTriple } = require('./palette');

/**
 * Build the dynamic CSS custom properties block calibrated to Codex Desktop's
 * real webview.asar token system (all 37 --color-token-* + --app-color-* +
 * --color-surface* + --color-codex-* + --syntax1..5).
 */
function buildDynamicVarsCss(state) {
  const { config, active } = state || {};
  if (!config?.enabled || !active) {
    return '/* Codex Dream Studio paused */\n';
  }

  const c = active.effectiveComposition || active.composition || {};
  const p = active.palette || {};
  const s = active.syntax || {};
  const isLight = active.mode === 'light';

  const bgHex = p.background || (isLight ? '#f4ede4' : '#0d0914');
  const shellHex = p.shell || (isLight ? '#ece2d6' : '#120d1b');
  const sidebarHex = p.sidebar || shellHex;
  const cardHex = p.card || (isLight ? '#faf5ee' : '#191326');
  const raisedHex = p.onyxRaised || cardHex;
  const selectedHex =
    p.onyxSelected || (isLight ? 'rgba(166, 78, 50, 0.14)' : 'rgba(240, 148, 70, 0.18)');
  const primary = p.primary || '#f09446';
  const primaryFg = p.primaryForeground || (isLight ? '#ffffff' : '#170e0a');
  const secAccent = p.accentSecondary || '#e35d9f';
  const coolAccent = p.accentCool || '#62b6ff';
  const linkHex = p.link || primary;

  const fgHex = p.foreground || (isLight ? '#2a211b' : '#f5ede4');
  const fg2Hex = p.secondaryForeground || (isLight ? '#534337' : '#d2c4d8');
  const mutedHex = p.mutedForeground || (isLight ? '#7a6555' : '#9c8da8');
  const placeholderHex = p.placeholder || (isLight ? '#8e7767' : '#786985');

  const bgRgb = rgbTriple(bgHex, isLight ? '244 237 228' : '13 9 20');
  const shellRgb = rgbTriple(shellHex, isLight ? '236 226 214' : '18 13 27');
  const sidebarRgb = rgbTriple(sidebarHex, shellRgb);
  const cardRgb = rgbTriple(cardHex, isLight ? '250 245 238' : '25 19 38');
  const fgRgb = rgbTriple(fgHex, isLight ? '42 33 27' : '245 237 228');
  const primaryRgb = rgbTriple(primary, '240 148 70');
  const secRgb = rgbTriple(secAccent, '227 93 159');

  const borderStr = p.border || rgbaStr(primary, isLight ? 0.22 : 0.18);
  const cardBorder =
    p.cardBorder || (isLight ? rgbaStr(primary, 0.16) : `rgba(${fgRgb.replace(/ /g, ', ')}, 0.11)`);
  const cardEdge = p.cardEdge || rgbaStr(primary, 0.24);
  const glassBorder = p.glassBorder || rgbaStr(primary, 0.22);
  const glassHighlight =
    p.glassHighlight ||
    (isLight ? 'rgba(255, 255, 255, 0.72)' : `rgba(${fgRgb.replace(/ /g, ', ')}, 0.09)`);

  const synKeyword = s.keyword || (isLight ? '#2368b8' : coolAccent);
  const synString = s.string || (isLight ? '#2c7e52' : '#8ee6b8');
  const synFunction = s.function || primary;
  const synProperty = s.property || secAccent;
  const synNumber = s.number || (isLight ? '#7a49b5' : '#c59bff');
  const synComment = s.comment || mutedHex;
  const synDefaultFg = s.defaultFg || fgHex;

  const focusX = Number.isFinite(Number(c.focusX)) ? c.focusX : 50;
  const focusY = Number.isFinite(Number(c.focusY)) ? c.focusY : 32;
  const brightness = Number.isFinite(Number(c.brightness)) ? c.brightness : 0.94;
  const saturation = Number.isFinite(Number(c.saturation)) ? c.saturation : 1.04;
  const homeScrim = Number.isFinite(Number(c.homeScrim)) ? c.homeScrim : 0.24;
  const chatScrim = Number.isFinite(Number(c.chatScrim)) ? c.chatScrim : 0.68;
  const sidebarOpacity = Number.isFinite(Number(c.sidebarOpacity)) ? c.sidebarOpacity : 0.78;
  const cardOpacity = Number.isFinite(Number(c.cardOpacity)) ? c.cardOpacity : 0.80;

  return `/* Codex Dream Studio — Dynamic Semantic Palette (${active.id}, ${isLight ? 'light' : 'dark'}) */
:root[data-codex-dream="active"],
:root[data-codex-dream="active"] [data-theme],
body[data-codex-dream="active"] {
  color-scheme: ${isLight ? 'light' : 'dark'} !important;

  /* Dream Studio core runtime tokens */
  --dream-focus-x: ${focusX}%;
  --dream-focus-y: ${focusY}%;
  --dream-brightness: ${brightness};
  --dream-saturation: ${saturation};
  --dream-home-scrim: ${homeScrim};
  --dream-chat-scrim: ${chatScrim};
  --dream-sidebar-alpha: ${sidebarOpacity};
  --dream-card-alpha: ${cardOpacity};
  --dream-bg: ${bgHex};
  --dream-shell: ${shellHex};
  --dream-sidebar: ${sidebarHex};
  --dream-card: ${cardHex};
  --dream-raised: ${raisedHex};
  --dream-selected: ${selectedHex};
  --dream-fg: ${fgHex};
  --dream-fg-secondary: ${fg2Hex};
  --dream-fg-muted: ${mutedHex};
  --dream-placeholder: ${placeholderHex};
  --dream-primary: ${primary};
  --dream-primary-fg: ${primaryFg};
  --dream-accent-secondary: ${secAccent};
  --dream-accent-cool: ${coolAccent};
  --dream-link: ${linkHex};
  --dream-border: ${borderStr};
  --dream-card-border: ${cardBorder};
  --dream-card-edge: ${cardEdge};
  --dream-glass-border: ${glassBorder};
  --dream-glass-highlight: ${glassHighlight};
  --dream-code-fg: ${p.codeForeground || synFunction};
  --dream-bg-rgb: ${bgRgb};
  --dream-shell-rgb: ${shellRgb};
  --dream-sidebar-rgb: ${sidebarRgb};
  --dream-card-rgb: ${cardRgb};
  --dream-fg-rgb: ${fgRgb};
  --dream-primary-rgb: ${primaryRgb};
  --dream-secondary-rgb: ${secRgb};

  /* All 37 Codex Desktop --color-token-* semantic variables (verified from webview.asar) */
  --color-token-bg-primary: ${bgHex} !important;
  --color-token-bg-secondary: color-mix(in srgb, ${shellHex} 92%, transparent) !important;
  --color-token-bg-tertiary: color-mix(in srgb, ${cardHex} 86%, transparent) !important;
  --color-token-bg-fog: rgb(${fgRgb} / ${isLight ? '0.035' : '0.04'}) !important;
  --color-token-main-surface-primary: ${bgHex} !important;
  --color-token-side-bar-background: ${sidebarHex} !important;
  --color-token-foreground: ${fgHex} !important;
  --color-token-text-primary: ${fgHex} !important;
  --color-token-text-secondary: ${fg2Hex} !important;
  --color-token-text-tertiary: ${mutedHex} !important;
  --color-token-description-foreground: ${mutedHex} !important;
  --color-token-border: ${borderStr} !important;
  --color-token-border-default: ${borderStr} !important;
  --color-token-border-heavy: ${cardEdge} !important;
  --color-token-border-light: ${cardBorder} !important;
  --color-token-input-border: ${glassBorder} !important;
  --color-token-focus-border: ${primary} !important;
  --color-token-interactive-border-focus: ${primary} !important;
  --color-token-interactive-bg-secondary-hover: rgb(${primaryRgb} / ${isLight ? '0.11' : '0.14'}) !important;
  --color-token-interactive-bg-secondary-selected: rgb(${primaryRgb} / ${isLight ? '0.18' : '0.20'}) !important;
  --color-token-interactive-label-accent-default: ${primary} !important;
  --color-token-list-hover-background: rgb(${primaryRgb} / ${isLight ? '0.09' : '0.11'}) !important;
  --color-token-dropdown-background: ${cardHex} !important;
  --color-token-dropdown-border: ${glassBorder} !important;
  --color-token-dropdown-foreground: ${fgHex} !important;
  --color-token-diff-surface: color-mix(in srgb, ${bgHex} 90%, ${cardHex}) !important;
  --color-token-text-code-block-background: rgb(${bgRgb} / ${isLight ? '0.92' : '0.88'}) !important;
  --color-token-text-link-foreground: ${linkHex} !important;
  --color-token-text-inverted-static: ${primaryFg} !important;
  --color-token-on-accent: ${primaryFg} !important;
  --color-token-theme-blue-text: ${coolAccent} !important;
  --color-token-charts-blue: ${coolAccent} !important;
  --color-token-editor-find-match-background: rgb(${primaryRgb} / 0.28) !important;
  --color-token-editor-warning-foreground: ${isLight ? '#b45309' : '#fbbf24'} !important;
  --color-token-scrollbar-slider-background: rgb(${primaryRgb} / 0.24) !important;
  --color-token-scrollbar-slider-hover-background: rgb(${primaryRgb} / 0.44) !important;
  --color-token-scrollbar-slider-active-background: rgb(${primaryRgb} / 0.62) !important;

  /* Underlying Codex AppShell / Surface / Text / Border / Accent / Diff / Terminal tokens */
  --app-color-background-surface: ${bgHex} !important;
  --app-color-background-surface-under: ${shellHex} !important;
  --app-color-background-shell: ${shellHex} !important;
  --app-color-background-card: ${cardHex} !important;
  --app-color-background-elevated-primary: ${cardHex} !important;
  --app-color-background-elevated-primary-opaque: ${cardHex} !important;
  --app-color-background-elevated-secondary: rgb(${cardRgb} / ${isLight ? '0.88' : '0.86'}) !important;
  --app-color-background-elevated-secondary-opaque: ${raisedHex} !important;
  --app-color-background-editor-opaque: ${shellHex} !important;
  --app-color-background-application-menu: ${shellHex} !important;
  --app-color-background-control: rgb(${cardRgb} / ${isLight ? '0.84' : '0.82'}) !important;
  --app-color-text-foreground: ${fgHex} !important;
  --app-color-text-secondary: ${fg2Hex} !important;
  --app-color-text-foreground-tertiary: ${mutedHex} !important;
  --app-color-text-accent: ${linkHex} !important;
  --app-color-icon-accent: ${primary} !important;
  --app-color-border: ${borderStr} !important;
  --app-color-border-heavy: ${cardEdge} !important;
  --app-color-border-light: ${cardBorder} !important;

  --color-surface: ${bgHex} !important;
  --color-surface-default: ${bgHex} !important;
  --color-surface-primary: ${bgHex} !important;
  --color-surface-canvas: ${bgHex} !important;
  --color-surface-card: ${cardHex} !important;
  --color-surface-secondary: ${shellHex} !important;
  --color-surface-tertiary: ${shellHex} !important;
  --color-surface-elevated: ${cardHex} !important;
  --color-surface-elevated-secondary: ${raisedHex} !important;
  --color-background-control-opaque: ${cardHex} !important;
  --color-background-composer-surface: rgb(${cardRgb} / clamp(0.46, calc(var(--dream-card-alpha, 0.80) - 0.22), 0.86)) !important;
  --color-background-composer-action-bar: rgb(${shellRgb} / clamp(0.50, calc(var(--dream-card-alpha, 0.80) - 0.16), 0.88)) !important;
  --color-background-composer-primary: ${primary} !important;
  --color-background-user-message: color-mix(in srgb, rgb(${cardRgb} / clamp(0.68, var(--dream-card-alpha, 0.80), 0.94)) 82%, ${primary} 18%) !important;
  --color-background-user-message-compact: rgb(${cardRgb} / clamp(0.60, var(--dream-card-alpha, 0.80), 0.94)) !important;
  --user-message-background-luminance: initial !important;
  --color-text: ${fgHex} !important;
  --color-text-default: ${fgHex} !important;
  --color-text-primary: ${fgHex} !important;
  --color-text-foreground: ${fgHex} !important;
  --color-text-prose: ${fgHex} !important;
  --color-text-emphasis: ${fgHex} !important;
  --color-text-user-message: ${fgHex} !important;
  --color-text-secondary: ${fg2Hex} !important;
  --color-text-tertiary: ${mutedHex} !important;
  --color-border: ${borderStr} !important;
  --color-border-overlay: ${glassBorder} !important;
  --color-border-subtle: ${cardBorder} !important;
  --color-border-strong: ${cardEdge} !important;
  --color-ring: ${primary} !important;

  /* Win10 Electron application-menu & data-appearance-preset="codex" harmonization */
  --codex-titlebar-tint: rgb(${shellRgb} / clamp(0.36, calc(var(--dream-sidebar-alpha, 0.78) - 0.14), 0.88)) !important;
  --app-shell-sidebar-docked-background: rgb(${sidebarRgb} / var(--dream-sidebar-alpha, 0.78)) !important;
  --app-shell-page-window-fill: transparent !important;
  --wallpaper-sidebar-text: ${fgHex} !important;

  --codex-theme-accent-color: ${primary} !important;
  --codex-theme-accent-text: ${linkHex} !important;
  --codex-theme-accent-icon: ${primary} !important;
  --codex-theme-accent-background-subtle: rgb(${primaryRgb} / 0.14) !important;
  --codex-theme-accent-background-hover: rgb(${primaryRgb} / 0.22) !important;
  --codex-theme-accent-background-pressed: rgb(${primaryRgb} / 0.30) !important;

  /* Code Diff & Xterm Terminal readability tokens */
  --color-codex-diff-surface: rgb(${bgRgb} / ${isLight ? '0.94' : '0.90'}) !important;
  --codex-diffs-surface: rgb(${bgRgb} / ${isLight ? '0.94' : '0.90'}) !important;
  --color-codex-terminal-background: rgb(${bgRgb} / ${isLight ? '0.94' : '0.90'}) !important;
  --color-codex-terminal-foreground: ${synDefaultFg} !important;
  --color-codex-terminal-selection: rgb(${primaryRgb} / 0.30) !important;
  --color-codex-terminal-selection-inactive: rgb(${primaryRgb} / 0.16) !important;

  /* Syntax highlight accents */
  --syntax1: ${synKeyword} !important;
  --syntax2: ${synString} !important;
  --syntax3: ${synFunction} !important;
  --syntax4: ${synProperty} !important;
  --syntax5: ${synNumber} !important;
  --dream-syntax-comment: ${synComment};
}
`;
}

function loadCoreCss(themeRoot) {
  const corePath = path.join(themeRoot, 'engine', 'theme-core.css');
  return fs.existsSync(corePath) ? fs.readFileSync(corePath, 'utf8') : '';
}

function buildFullCssBundle(themeRoot, state) {
  const dynamicVars = buildDynamicVarsCss(state);
  const core = loadCoreCss(themeRoot);
  const presetCustom =
    state?.config?.enabled && state?.active?.customCss ? `\n${state.active.customCss}\n` : '';
  return {
    varsCss: dynamicVars,
    coreCss: `${core}\n${presetCustom}`,
  };
}

module.exports = {
  buildDynamicVarsCss,
  loadCoreCss,
  buildFullCssBundle,
};

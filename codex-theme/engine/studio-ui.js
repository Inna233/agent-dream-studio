(() => {
  'use strict';

  const HOST_ID = 'codex-dream-studio-host';
  const SNAP_KEY = '__CODEX_DREAM_ORIG_THEME__';
  const RPC_BINDING = '__CODEX_DREAM_RPC__';

  // Clean up any previous hot-reloaded instance
  if (window.__CODEX_DREAM_STUDIO__ && typeof window.__CODEX_DREAM_STUDIO__.destroy === 'function') {
    try {
      window.__CODEX_DREAM_STUDIO__.destroy();
    } catch {
      // ignore
    }
  }

  // Promise-based RPC client over CDP Runtime.addBinding (100% native CSP-compliant, zero HTTP port)
  let rpcSeq = 0;
  const rpcPending = new Map();

  window.__CODEX_DREAM_RPC_RESOLVE__ = (msg) => {
    if (!msg || !msg.reqId) return;
    const entry = rpcPending.get(msg.reqId);
    if (!entry) return;
    rpcPending.delete(msg.reqId);
    if (entry.timer) clearTimeout(entry.timer);
    if (msg.ok) {
      entry.resolve(msg.data);
    } else {
      entry.reject(new Error(msg.error || 'RPC error'));
    }
  };

  function rpcCall(method, params = {}, timeoutMs = 45000) {
    return new Promise((resolve, reject) => {
      if (typeof window[RPC_BINDING] !== 'function') {
        reject(new Error('CDP RPC bridge unavailable'));
        return;
      }
      const reqId = `cdx_${++rpcSeq}_${Date.now().toString(36)}`;
      const timer = setTimeout(() => {
        if (rpcPending.has(reqId)) {
          rpcPending.delete(reqId);
          reject(new Error(`RPC timeout: ${method}`));
        }
      }, timeoutMs);
      rpcPending.set(reqId, { resolve, reject, timer });
      try {
        window[RPC_BINDING](JSON.stringify({ reqId, method, params }));
      } catch (err) {
        clearTimeout(timer);
        rpcPending.delete(reqId);
        reject(err);
      }
    });
  }

  const state = {
    config: { enabled: true, activePreset: '', showCornerTrigger: true, overrides: {} },
    presets: [],
    activeId: null,
    activeWallpaperHash: null,
    effectiveComposition: {
      focusX: 50,
      focusY: 32,
      brightness: 0.94,
      saturation: 1.05,
      homeScrim: 0.24,
      chatScrim: 0.68,
      sidebarOpacity: 0.78,
      cardOpacity: 0.80,
      safeSide: 'center',
    },
    drawerOpen: false,
    peek: false,
    tab: 'tune', // 'tune' | 'gallery'
    galleryLoaded: false,
    galleryLoading: false,
    galleryError: '',
    galleryRoots: [],
    addingFolder: false,
    galleryItems: [],
    galleryCategory: 'all', // 'all' | 'wallpapers' | 'portraits'
    galleryGroup: 'all',
    galleryQuery: '',
    selectedGalleryItem: null,
    createMode: 'dark',
    createName: '',
    busyMessage: '',
    toastText: '',
  };

  const thumbUrlCache = new Map(); // gallery item id -> dataUrl
  const thumbInFlight = new Set();
  const thumbFailed = new Set(); // gallery item ids that returned null (prevent infinite retry loop)
  let importingFile = false;

  let currentWallpaperHash = null;
  let currentWallpaperBlobUrl = null;
  let wallpaperRequestId = 0;

  let saveTimer = null;
  let toastTimer = null;
  let peekTransitionTimer = null;
  let pointerReleaseTimer = null;
  let isInteracting = false;
  let isPointerDown = false;
  let isComposing = false;
  let deferredRender = false;
  let lastRenderedTab = state.tab;
  let activeThemeMode = 'dark';
  let isThemeActive = false;
  let themeAttrObserver = null;

  const THEME_CLASSES = ['dark', 'light'];
  const DREAM_VARS = [
    '--dream-focus-x',
    '--dream-focus-y',
    '--dream-brightness',
    '--dream-saturation',
    '--dream-home-scrim',
    '--dream-chat-scrim',
    '--dream-sidebar-alpha',
    '--dream-card-alpha',
  ];

  let host = null;
  let shadow = null;

  function isUserInteracting() {
    if (isInteracting || isPointerDown || isComposing) return true;
    const ae = shadow ? shadow.activeElement : null;
    if (ae && typeof ae.matches === 'function') {
      if (ae.closest('.hidden')) return false;
      return ae.matches('input[data-slider], [data-role="gallery-search"], [data-role="create-name"]');
    }
    return false;
  }

  function flushDeferredRenderIfIdle() {
    if (deferredRender && !isUserInteracting()) {
      deferredRender = false;
      render();
    }
  }

  function snapshotElementTheme(el) {
    if (!el) return null;
    const classes = {};
    for (const cls of THEME_CLASSES) classes[cls] = el.classList.contains(cls);
    return {
      hasDataTheme: el.hasAttribute('data-theme'),
      dataTheme: el.getAttribute('data-theme'),
      classes,
    };
  }

  function applyThemeAttrsNow(mode) {
    const html = document.documentElement;
    const body = document.body;
    const targetMode = mode === 'light' ? 'light' : 'dark';
    const isLight = targetMode === 'light';
    window.__CODEX_DREAM_SYNCING_THEME__ = true;
    try {
      if (html) {
        html.setAttribute('data-theme', targetMode);
        html.classList.toggle('dark', !isLight);
        html.classList.toggle('light', isLight);
      }
      if (body && body.hasAttribute('data-theme')) {
        body.setAttribute('data-theme', targetMode);
      }
      if (themeAttrObserver) themeAttrObserver.takeRecords();
    } finally {
      window.__CODEX_DREAM_SYNCING_THEME__ = false;
    }
  }

  function ensureThemeAttrObserver() {
    if (themeAttrObserver || typeof MutationObserver !== 'function') return;
    themeAttrObserver = new MutationObserver((records) => {
      if (!isThemeActive || window.__CODEX_DREAM_SYNCING_THEME__) return;
      const html = document.documentElement;
      const body = document.body;
      const targetMode = activeThemeMode === 'light' ? 'light' : 'dark';
      const isLight = targetMode === 'light';
      const htmlDrift =
        html &&
        (html.getAttribute('data-theme') !== targetMode ||
          html.classList.contains('dark') !== !isLight ||
          html.classList.contains('light') !== isLight);
      const bodyDrift = body && body.hasAttribute('data-theme') && body.getAttribute('data-theme') !== targetMode;
      if (!htmlDrift && !bodyDrift) return;

      const prevSnap = window[SNAP_KEY] || {};
      const mutatedDataThemeHtml = records.some((r) => r.target === html && r.attributeName === 'data-theme');
      const mutatedClassHtml = records.some((r) => r.target === html && r.attributeName === 'class');
      const mutatedDataThemeBody = records.some((r) => r.target === body && r.attributeName === 'data-theme');
      const mutatedClassBody = records.some((r) => r.target === body && r.attributeName === 'class');
      const mergeSnap = (el, prev, dtChanged, clsChanged) => {
        if (!el) return prev || null;
        if (!prev) return snapshotElementTheme(el);
        return {
          hasDataTheme: dtChanged ? el.hasAttribute('data-theme') : prev.hasDataTheme,
          dataTheme: dtChanged ? el.getAttribute('data-theme') : prev.dataTheme,
          classes: clsChanged
            ? {
                dark: el.classList.contains('dark'),
                light: el.classList.contains('light'),
              }
            : prev.classes,
        };
      };
      window[SNAP_KEY] = {
        html: mergeSnap(html, prevSnap.html, mutatedDataThemeHtml, mutatedClassHtml),
        body: mergeSnap(body, prevSnap.body, mutatedDataThemeBody, mutatedClassBody),
      };
      applyThemeAttrsNow(targetMode);
    });
    if (document.documentElement) {
      themeAttrObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme', 'class'],
      });
    }
    if (document.body) {
      themeAttrObserver.observe(document.body, {
        attributes: true,
        attributeFilter: ['data-theme', 'class'],
      });
    }
  }

  function syncNativeThemeAttrs(active, mode) {
    const html = document.documentElement;
    const body = document.body;
    isThemeActive = Boolean(active);
    activeThemeMode = mode === 'light' ? 'light' : 'dark';
    if (active) {
      if (!window[SNAP_KEY]) {
        window[SNAP_KEY] = {
          html: snapshotElementTheme(html),
          body: snapshotElementTheme(body),
        };
      }
      ensureThemeAttrObserver();
      applyThemeAttrsNow(activeThemeMode);
    } else {
      window.__CODEX_DREAM_SYNCING_THEME__ = true;
      try {
        const orig = window[SNAP_KEY];
        for (const [el, rec] of [
          [html, orig?.html],
          [body, orig?.body],
        ]) {
          if (!el || !rec) continue;
          if (rec.hasDataTheme) el.setAttribute('data-theme', rec.dataTheme ?? '');
          else el.removeAttribute('data-theme');
          for (const cls of THEME_CLASSES) {
            el.classList.toggle(cls, Boolean(rec.classes?.[cls]));
          }
        }
        delete window[SNAP_KEY];
        if (themeAttrObserver) themeAttrObserver.takeRecords();
      } finally {
        window.__CODEX_DREAM_SYNCING_THEME__ = false;
      }
    }
  }

  function setRootAttr(name, value) {
    for (const el of [document.documentElement, document.body]) {
      if (!el) continue;
      if (value === null || value === undefined || value === false) {
        el.removeAttribute(name);
      } else {
        el.setAttribute(name, String(value));
      }
    }
  }

  function setLiveCssVar(name, value) {
    document.documentElement.style.setProperty(name, value);
    if (document.body) {
      document.body.style.setProperty(name, value);
    }
  }

  function clearLiveCssVars() {
    for (const v of [...DREAM_VARS, '--dream-wallpaper']) {
      document.documentElement.style.removeProperty(v);
      if (document.body) document.body.style.removeProperty(v);
    }
  }

  function releaseWallpaperBlob() {
    if (currentWallpaperBlobUrl) {
      try {
        URL.revokeObjectURL(currentWallpaperBlobUrl);
      } catch {}
      currentWallpaperBlobUrl = null;
    }
    currentWallpaperHash = null;
  }

  function applyWallpaperPayload(payload) {
    if (!payload || !payload.base64) return;
    if (payload.hash && payload.hash === currentWallpaperHash && currentWallpaperBlobUrl) {
      setLiveCssVar('--dream-wallpaper', `url("${currentWallpaperBlobUrl}")`);
      return;
    }
    try {
      const bin = atob(payload.base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      const blob = new Blob([bytes], { type: payload.mime || 'image/webp' });
      const nextUrl = URL.createObjectURL(blob);
      const oldUrl = currentWallpaperBlobUrl;
      currentWallpaperBlobUrl = nextUrl;
      currentWallpaperHash = payload.hash || null;
      setLiveCssVar('--dream-wallpaper', `url("${nextUrl}")`);
      if (oldUrl) {
        setTimeout(() => {
          try {
            URL.revokeObjectURL(oldUrl);
          } catch {}
        }, 400);
      }
    } catch {
      // Ignore malformed image payload
    }
  }

  async function ensureWallpaperLoaded(presetId, expectedHash) {
    if (!presetId) return;
    if (expectedHash && expectedHash === currentWallpaperHash && currentWallpaperBlobUrl) {
      setLiveCssVar('--dream-wallpaper', `url("${currentWallpaperBlobUrl}")`);
      return;
    }
    const reqSeq = ++wallpaperRequestId;
    try {
      const payload = await rpcCall('getWallpaper', { presetId }, 20000);
      if (reqSeq !== wallpaperRequestId) return;
      if (!state.config.enabled || state.activeId !== presetId) return;
      applyWallpaperPayload(payload);
    } catch {
      // Non-fatal
    }
  }

  function applyLiveComposition(comp) {
    setLiveCssVar('--dream-focus-x', `${comp.focusX}%`);
    setLiveCssVar('--dream-focus-y', `${comp.focusY}%`);
    setLiveCssVar('--dream-brightness', String(comp.brightness));
    setLiveCssVar('--dream-saturation', String(comp.saturation));
    setLiveCssVar('--dream-home-scrim', String(comp.homeScrim));
    setLiveCssVar('--dream-chat-scrim', String(comp.chatScrim));
    setLiveCssVar('--dream-sidebar-alpha', String(comp.sidebarOpacity));
    setLiveCssVar('--dream-card-alpha', String(comp.cardOpacity));
    setRootAttr('data-codex-dream-safe', comp.safeSide || 'center');
  }

  function setPeek(next) {
    if (!state.config.enabled) {
      if (next && !state.peek) {
        showToast('主题已关闭，按 Alt+T 开启后再使用 Peek');
      }
      if (!state.peek) return;
      state.peek = false;
    } else {
      state.peek = Boolean(next);
    }
    if (state.peek) {
      state.drawerOpen = false;
    }
    setRootAttr('data-codex-dream-peek-transition', 'true');
    if (peekTransitionTimer) clearTimeout(peekTransitionTimer);
    peekTransitionTimer = setTimeout(() => {
      peekTransitionTimer = null;
      setRootAttr('data-codex-dream-peek-transition', null);
    }, 320);
    setRootAttr('data-codex-dream-peek', state.peek ? 'true' : null);
    render();
  }

  function updateToastDom() {
    const toastEl = root.querySelector('.toast');
    if (toastEl) {
      toastEl.textContent = state.toastText || '';
      toastEl.classList.toggle('show', Boolean(state.toastText));
      return true;
    }
    return false;
  }

  function showToast(msg) {
    state.toastText = msg;
    if (toastTimer) clearTimeout(toastTimer);
    if (!updateToastDom()) {
      if (isUserInteracting()) deferredRender = true;
      else render();
    }
    toastTimer = setTimeout(() => {
      toastTimer = null;
      state.toastText = '';
      if (!updateToastDom()) {
        if (isUserInteracting()) deferredRender = true;
        else render();
      }
    }, 2400);
  }

  async function refreshState() {
    try {
      const data = await rpcCall('getState');
      syncState(data);
    } catch {
      // Ignore transient load error
    }
  }

  function syncState(data) {
    if (!data) return;
    if (data.config) {
      state.config = data.config;
      if (Array.isArray(data.config.galleryRoots)) {
        state.galleryRoots = data.config.galleryRoots;
      }
    }
    if (Array.isArray(data.presets)) state.presets = data.presets;
    if (data.activeId !== undefined) state.activeId = data.activeId;
    if (data.activeWallpaperHash !== undefined) state.activeWallpaperHash = data.activeWallpaperHash;
    if (data.effectiveComposition) {
      state.effectiveComposition = { ...state.effectiveComposition, ...data.effectiveComposition };
    }
    const active = Boolean(state.config.enabled && state.activeId);
    const activePreset = state.presets.find((p) => p.id === state.activeId);
    if (activePreset?.palette?.primary) {
      const pHex = activePreset.palette.primary;
      const isLightPreset = activePreset.mode === 'light';
      host.style.setProperty('--st-accent', pHex);
      host.style.setProperty('--st-accent-ink', activePreset.palette.primaryForeground || '#170e0a');
      // Guarantee crisp legibility of accent labels against the dark Studio drawer surface
      // even when the active theme is a Light preset whose primary/link color is dark.
      host.style.setProperty(
        '--st-accent-soft',
        isLightPreset
          ? `color-mix(in srgb, ${pHex} 48%, #ffffff)`
          : activePreset.palette.link || pHex,
      );
      host.style.setProperty(
        '--st-border',
        isLightPreset
          ? `color-mix(in srgb, ${pHex} 42%, rgba(255, 255, 255, 0.24))`
          : activePreset.palette.border || 'rgba(240, 148, 70, 0.22)',
      );
    }
    if (active) {
      const modeVal = activePreset?.mode || 'dark';
      setRootAttr('data-codex-dream', 'active');
      setRootAttr('data-codex-dream-mode', modeVal);
      syncNativeThemeAttrs(true, modeVal);
      applyLiveComposition(state.effectiveComposition);
      if (data.wallpaperPayload) {
        applyWallpaperPayload(data.wallpaperPayload);
      } else {
        void ensureWallpaperLoaded(state.activeId, state.activeWallpaperHash || activePreset?.wallpaperHash);
      }
    } else {
      wallpaperRequestId += 1;
      setRootAttr('data-codex-dream', null);
      setRootAttr('data-codex-dream-mode', null);
      setRootAttr('data-codex-dream-safe', null);
      setRootAttr('data-codex-dream-peek', null);
      setRootAttr('data-codex-dream-peek-transition', null);
      syncNativeThemeAttrs(false, 'dark');
      state.peek = false;
      clearLiveCssVars();
      releaseWallpaperBlob();
    }
    if (isUserInteracting()) {
      deferredRender = true;
    } else {
      render();
    }
  }

  function cancelPendingSave() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
  }

  function scheduleSaveOverride(partial, delayMs = 320) {
    if (!state.activeId) return;
    const targetPresetId = state.activeId;
    state.effectiveComposition = { ...state.effectiveComposition, ...partial };
    const overrideSnapshot = { ...state.effectiveComposition };
    applyLiveComposition(overrideSnapshot);
    cancelPendingSave();
    saveTimer = setTimeout(async () => {
      saveTimer = null;
      if (state.activeId !== targetPresetId) return;
      try {
        await rpcCall('setConfig', {
          presetId: targetPresetId,
          override: overrideSnapshot,
        });
      } catch {
        // ignore
      }
    }, delayMs);
  }

  async function hydrateVisibleGalleryThumbs() {
    const filtered = getFilteredGallery();
    const needed = [];
    for (const item of filtered) {
      if (!thumbUrlCache.has(item.id) && !thumbInFlight.has(item.id) && !thumbFailed.has(item.id)) {
        needed.push(item.id);
      }
      if (needed.length >= 24) break;
    }
    if (needed.length === 0) return;
    for (const id of needed) thumbInFlight.add(id);
    try {
      const resp = await rpcCall('getGalleryThumbs', { ids: needed }, 30000);
      const map = resp?.thumbs || {};
      for (const id of needed) {
        const dataUrl = map[id];
        if (dataUrl) {
          thumbUrlCache.set(id, dataUrl);
          const img = root.querySelector(`img[data-thumb-id="${id}"]`);
          if (img && img.src !== dataUrl) {
            img.src = dataUrl;
            img.classList.add('loaded');
          }
        } else {
          thumbFailed.add(id);
        }
      }
    } catch {
      for (const id of needed) thumbFailed.add(id);
    } finally {
      for (const id of needed) thumbInFlight.delete(id);
    }
    // Continue hydrating remaining items quietly while gallery tab is open
    if (state.tab === 'gallery' && state.drawerOpen) {
      const stillMissing = getFilteredGallery().some(
        (it) => !thumbUrlCache.has(it.id) && !thumbInFlight.has(it.id) && !thumbFailed.has(it.id),
      );
      if (stillMissing) {
        setTimeout(() => {
          if (state.tab === 'gallery' && state.drawerOpen) {
            void hydrateVisibleGalleryThumbs();
          }
        }, 60);
      }
    }
  }

  async function ensureGalleryLoaded(force = false) {
    if ((!force && state.galleryLoaded) || state.galleryLoading) return;
    if (force) thumbFailed.clear();
    const silent = state.galleryLoaded && state.galleryItems.length > 0;
    state.galleryLoading = !silent;
    state.galleryError = '';
    if (!silent) render();
    try {
      const data = await rpcCall('getGallery', {}, 25000);
      state.galleryItems = Array.isArray(data?.items) ? data.items : [];
      if (Array.isArray(data?.roots)) state.galleryRoots = data.roots;
      state.galleryLoaded = true;
      state.galleryError = '';
      if (
        state.selectedGalleryItem &&
        !state.galleryItems.some((i) => i.id === state.selectedGalleryItem.id)
      ) {
        state.selectedGalleryItem = null;
      }
    } catch (err) {
      state.galleryError = err?.message || '画廊读取失败';
      showToast(`画廊读取失败: ${state.galleryError}`);
    } finally {
      state.galleryLoading = false;
      if (isUserInteracting()) {
        updateGalleryResultsOnly();
        deferredRender = true;
      } else {
        render();
      }
      void hydrateVisibleGalleryThumbs();
    }
  }

  // Create Shadow DOM host
  const existingHost = document.getElementById(HOST_ID);
  if (existingHost) existingHost.remove();

  host = document.createElement('div');
  host.id = HOST_ID;
  host.style.cssText = 'position:fixed;inset:0;z-index:2147483640;pointer-events:none;';
  (document.body || document.documentElement).appendChild(host);

  shadow = host.attachShadow({ mode: 'open' });

  const styleEl = document.createElement('style');
  styleEl.textContent = `
    :host {
      all: initial;
      font-family: "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif;
      color: #f5ede4;
      --st-bg: rgba(16, 11, 24, 0.94);
      --st-surface: rgba(27, 19, 40, 0.92);
      --st-surface-hover: rgba(38, 27, 56, 0.96);
      --st-border: rgba(240, 148, 70, 0.22);
      --st-border-soft: rgba(255, 232, 214, 0.10);
      --st-accent: #f09446;
      --st-accent-ink: #170e0a;
      --st-accent-soft: #f8be7e;
      --st-text: #f5ede4;
      --st-muted: #a696b3;
      --st-ease: cubic-bezier(0.16, 1, 0.3, 1);
    }

    * { box-sizing: border-box; }

    .corner-dock {
      position: fixed;
      right: 12px;
      top: 50%;
      transform: translateY(-50%);
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 4px;
      padding: 5px 4px;
      border-radius: 999px;
      background: rgba(18, 12, 27, 0.78);
      border: 1px solid var(--st-border);
      box-shadow: 0 8px 24px -6px rgba(0, 0, 0, 0.55);
      backdrop-filter: blur(12px);
      pointer-events: auto;
      opacity: 0.62;
      transition: opacity 180ms var(--st-ease), transform 180ms var(--st-ease), border-color 180ms ease;
    }
    .corner-dock:hover {
      opacity: 1;
      border-color: color-mix(in srgb, var(--st-accent) 52%, transparent);
      transform: translateY(-50%) translateX(-2px);
    }
    .corner-dock.hidden { display: none; }

    .dock-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 28px;
      height: 28px;
      padding: 0;
      border: 0;
      border-radius: 999px;
      background: transparent;
      color: var(--st-text);
      font: 500 11.5px/1 inherit;
      cursor: pointer;
      transition: background-color 140ms ease, color 140ms ease;
    }
    .dock-btn:hover {
      background: color-mix(in srgb, var(--st-accent) 18%, transparent);
      color: var(--st-accent-soft);
    }
    .dock-btn svg {
      width: 13px;
      height: 13px;
      stroke: currentColor;
      fill: none;
      stroke-width: 1.8;
      stroke-linecap: round;
      stroke-linejoin: round;
    }

    .peek-pill {
      position: fixed;
      left: 50%;
      bottom: 20px;
      transform: translateX(-50%);
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 7px 16px;
      border-radius: 999px;
      background: rgba(15, 10, 23, 0.72);
      border: 1px solid color-mix(in srgb, var(--st-accent) 42%, transparent);
      color: var(--st-text);
      font: 500 12px/1 inherit;
      letter-spacing: 0.02em;
      cursor: pointer;
      pointer-events: auto;
      backdrop-filter: blur(10px);
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45);
      transition: background-color 160ms ease, transform 160ms var(--st-ease);
    }
    .peek-pill:hover {
      background: rgba(26, 18, 39, 0.92);
      transform: translateX(-50%) translateY(-1px);
    }
    .peek-pill.hidden { display: none; }
    .peek-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--st-accent);
      box-shadow: 0 0 8px var(--st-accent);
    }

    .backdrop {
      position: fixed;
      inset: 0;
      background: rgba(7, 4, 12, 0.36);
      opacity: 0;
      pointer-events: none;
      transition: opacity 220ms var(--st-ease);
    }
    .backdrop.open {
      opacity: 1;
      pointer-events: auto;
    }

    .drawer {
      position: fixed;
      top: 10px;
      right: 10px;
      bottom: 10px;
      width: min(384px, calc(100vw - 20px));
      display: flex;
      flex-direction: column;
      border-radius: 16px;
      background: var(--st-bg);
      border: 1px solid var(--st-border);
      box-shadow: -12px 16px 48px rgba(0, 0, 0, 0.65), inset 0 1px 0 rgba(255, 234, 214, 0.08);
      backdrop-filter: blur(22px) saturate(1.2);
      transform: translateX(calc(100% + 24px));
      opacity: 0;
      pointer-events: none;
      transition: transform 260ms var(--st-ease), opacity 200ms var(--st-ease);
      overflow: hidden;
    }
    .drawer.open {
      transform: translateX(0);
      opacity: 1;
      pointer-events: auto;
    }

    .drawer-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 14px 16px 12px;
      border-bottom: 1px solid var(--st-border-soft);
      gap: 10px;
    }
    .brand {
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 0;
    }
    .brand-title {
      font-size: 14px;
      font-weight: 650;
      letter-spacing: -0.01em;
      color: var(--st-text);
      display: flex;
      align-items: center;
      gap: 7px;
    }
    .brand-badge {
      font-size: 10px;
      font-weight: 600;
      padding: 2px 6px;
      border-radius: 999px;
      background: color-mix(in srgb, var(--st-accent) 18%, transparent);
      color: var(--st-accent-soft);
      letter-spacing: 0.03em;
    }
    .brand-sub {
      font-size: 11px;
      color: var(--st-muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .header-actions {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-shrink: 0;
    }

    .switch {
      position: relative;
      width: 38px;
      height: 21px;
      border-radius: 999px;
      border: 1px solid var(--st-border);
      background: rgba(255, 255, 255, 0.09);
      cursor: pointer;
      padding: 0;
      transition: background-color 180ms ease, border-color 180ms ease;
    }
    .switch.on {
      background: var(--st-accent);
      border-color: var(--st-accent);
    }
    .switch::after {
      content: "";
      position: absolute;
      top: 2px;
      left: 2px;
      width: 15px;
      height: 15px;
      border-radius: 50%;
      background: #fff;
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.35);
      transition: transform 180ms var(--st-ease);
    }
    .switch.on::after {
      transform: translateX(17px);
      background: var(--st-accent-ink);
    }

    .icon-btn {
      width: 28px;
      height: 28px;
      border-radius: 8px;
      border: 1px solid var(--st-border-soft);
      background: rgba(255, 255, 255, 0.04);
      color: var(--st-muted);
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 15px;
      transition: background-color 140ms ease, color 140ms ease;
    }
    .icon-btn:hover {
      background: rgba(255, 255, 255, 0.10);
      color: var(--st-text);
    }

    .tabs {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 6px;
      padding: 10px 14px;
      border-bottom: 1px solid var(--st-border-soft);
    }
    .tab-btn {
      height: 30px;
      border-radius: 9px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--st-muted);
      font: 550 12px/1 inherit;
      cursor: pointer;
      transition: background-color 140ms ease, color 140ms ease, border-color 140ms ease;
    }
    .tab-btn:hover {
      color: var(--st-text);
      background: rgba(255, 255, 255, 0.04);
    }
    .tab-btn.active {
      background: color-mix(in srgb, var(--st-accent) 18%, transparent);
      border-color: color-mix(in srgb, var(--st-accent) 36%, transparent);
      color: var(--st-accent-soft);
    }

    .drawer-body {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      padding: 14px 16px 18px;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }
    .drawer-body::-webkit-scrollbar { width: 6px; }
    .drawer-body::-webkit-scrollbar-thumb {
      background: color-mix(in srgb, var(--st-accent) 30%, transparent);
      border-radius: 999px;
    }

    .section-label {
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--st-muted);
      margin-bottom: 8px;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }

    .preset-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 9px;
    }
    .preset-card {
      position: relative;
      border-radius: 11px;
      overflow: hidden;
      border: 1px solid var(--st-border-soft);
      background: var(--st-surface);
      cursor: pointer;
      text-align: left;
      padding: 0;
      color: var(--st-text);
      transition: border-color 150ms ease, transform 150ms var(--st-ease);
    }
    .preset-card:hover {
      border-color: color-mix(in srgb, var(--st-accent) 48%, transparent);
      transform: translateY(-1px);
    }
    .preset-card.active {
      border-color: var(--st-accent);
      box-shadow: 0 0 0 1px color-mix(in srgb, var(--st-accent) 44%, transparent);
    }
    .preset-thumb {
      width: 100%;
      aspect-ratio: 16 / 10;
      object-fit: cover;
      display: block;
      background: #130e1c;
    }
    .preset-meta {
      padding: 7px 8px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
    }
    .preset-name {
      font-size: 11.5px;
      font-weight: 600;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .preset-mode {
      font-size: 9.5px;
      padding: 1px 5px;
      border-radius: 5px;
      background: rgba(255, 255, 255, 0.08);
      color: var(--st-muted);
      flex-shrink: 0;
    }
    .preset-del {
      position: absolute;
      top: 5px;
      right: 5px;
      width: 20px;
      height: 20px;
      border-radius: 999px;
      border: 0;
      background: rgba(12, 8, 20, 0.78);
      color: #f5ede4;
      font-size: 12px;
      cursor: pointer;
      opacity: 0;
      transition: opacity 120ms ease, background-color 120ms ease;
    }
    .preset-card:hover .preset-del { opacity: 1; }
    .preset-del:hover { background: rgba(220, 68, 86, 0.9); }

    .action-row {
      display: flex;
      gap: 8px;
    }
    .btn {
      flex: 1;
      height: 32px;
      border-radius: 9px;
      border: 1px solid var(--st-border-soft);
      background: var(--st-surface);
      color: var(--st-text);
      font: 550 11.5px/1 inherit;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      transition: background-color 140ms ease, border-color 140ms ease;
    }
    .btn:hover {
      background: var(--st-surface-hover);
      border-color: var(--st-border);
    }
    .btn.primary {
      background: var(--st-accent);
      border-color: var(--st-accent);
      color: var(--st-accent-ink);
      font-weight: 650;
    }
    .btn.primary:hover { filter: brightness(1.06); }
    .btn:disabled { opacity: 0.5; cursor: not-allowed; }

    .focal-pad {
      position: relative;
      width: 100%;
      aspect-ratio: 16 / 9;
      border-radius: 11px;
      overflow: hidden;
      border: 1px solid var(--st-border);
      background-size: cover;
      background-position: center;
      cursor: crosshair;
      user-select: none;
    }
    .focal-pad::after {
      content: "";
      position: absolute;
      inset: 0;
      background: linear-gradient(180deg, rgba(0, 0, 0, 0.08), rgba(0, 0, 0, 0.25));
      pointer-events: none;
    }
    .focal-pin {
      position: absolute;
      width: 18px;
      height: 18px;
      border-radius: 50%;
      border: 2px solid #fff;
      background: color-mix(in srgb, var(--st-accent) 88%, transparent);
      box-shadow: 0 0 0 3px rgba(13, 9, 20, 0.55), 0 0 12px var(--st-accent);
      transform: translate(-50%, -50%);
      pointer-events: none;
      z-index: 2;
    }
    .focal-coords {
      position: absolute;
      right: 8px;
      bottom: 6px;
      z-index: 2;
      font-size: 10.5px;
      font-variant-numeric: tabular-nums;
      padding: 2px 7px;
      border-radius: 6px;
      background: rgba(13, 9, 20, 0.78);
      color: var(--st-text);
      pointer-events: none;
    }

    .sliders {
      display: flex;
      flex-direction: column;
      gap: 11px;
    }
    .slider-row {
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    .slider-head {
      display: flex;
      justify-content: space-between;
      font-size: 12px;
      color: var(--st-text);
    }
    .slider-val {
      font-variant-numeric: tabular-nums;
      color: var(--st-accent-soft);
      font-size: 11.5px;
    }
    input[type="range"] {
      -webkit-appearance: none;
      appearance: none;
      width: 100%;
      height: 5px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.12);
      outline: none;
      cursor: pointer;
    }
    input[type="range"]::-webkit-slider-thumb {
      -webkit-appearance: none;
      appearance: none;
      width: 14px;
      height: 14px;
      border-radius: 50%;
      background: var(--st-accent);
      border: 2px solid #160f22;
      box-shadow: 0 0 0 1px color-mix(in srgb, var(--st-accent) 60%, transparent);
      cursor: pointer;
    }

    .seg {
      flex-shrink: 0;
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 4px;
      padding: 3px;
      border-radius: 9px;
      background: rgba(255, 255, 255, 0.05);
      border: 1px solid var(--st-border-soft);
    }
    .seg.two { grid-template-columns: 1fr 1fr; }
    .seg-btn {
      height: 26px;
      border: 0;
      border-radius: 7px;
      background: transparent;
      color: var(--st-muted);
      font: 550 11.5px/1 inherit;
      cursor: pointer;
    }
    .seg-btn.active {
      background: color-mix(in srgb, var(--st-accent) 22%, transparent);
      color: var(--st-accent-soft);
    }

    .search-input {
      flex-shrink: 0;
      width: 100%;
      height: 32px;
      padding: 0 11px;
      border-radius: 9px;
      border: 1px solid var(--st-border-soft);
      background: rgba(255, 255, 255, 0.05);
      color: var(--st-text);
      font: 12px/1 inherit;
      outline: none;
    }
    .search-input:focus { border-color: var(--st-accent); }
    .gallery-actions {
      flex-shrink: 0;
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 6px;
    }
    .folder-chips {
      flex-shrink: 0;
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
    }
    .folder-chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      max-width: 100%;
      padding: 3px 6px 3px 8px;
      border-radius: 7px;
      border: 1px solid var(--st-border-soft);
      background: rgba(255, 255, 255, 0.04);
      color: var(--st-muted);
      font: 500 10.5px/1.2 inherit;
    }
    .folder-chip-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 150px;
    }
    .folder-chip-rm {
      border: 0;
      background: transparent;
      color: var(--st-muted);
      font: 600 12px/1 inherit;
      cursor: pointer;
      padding: 0 2px;
      border-radius: 4px;
    }
    .folder-chip-rm:hover {
      color: #ff9ab0;
      background: rgba(255, 90, 120, 0.16);
    }
    .pill-row {
      flex-shrink: 0;
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .filter-pill {
      padding: 4px 10px;
      border-radius: 999px;
      border: 1px solid var(--st-border-soft);
      background: transparent;
      color: var(--st-muted);
      font: 500 11px/1.2 inherit;
      cursor: pointer;
    }
    .filter-pill.active {
      background: color-mix(in srgb, var(--st-accent) 20%, transparent);
      border-color: color-mix(in srgb, var(--st-accent) 44%, transparent);
      color: var(--st-accent-soft);
    }

    .gallery-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
    }
    .gallery-card {
      position: relative;
      border-radius: 10px;
      overflow: hidden;
      border: 1px solid var(--st-border-soft);
      background: var(--st-surface);
      padding: 0;
      cursor: pointer;
      color: var(--st-text);
      text-align: left;
      transition: border-color 140ms ease, transform 140ms var(--st-ease);
    }
    .gallery-card:hover {
      border-color: color-mix(in srgb, var(--st-accent) 55%, transparent);
      transform: translateY(-1px);
    }
    .gallery-card.selected {
      border-color: var(--st-accent);
      box-shadow: 0 0 0 1px var(--st-accent);
    }
    .g-stage {
      position: relative;
      width: 100%;
      aspect-ratio: 16 / 10;
      overflow: hidden;
      background: linear-gradient(135deg, #161124, #1e1630);
    }
    .gallery-card img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      object-position: 50% 24%;
      display: block;
      opacity: 0;
      transition: opacity 180ms ease;
    }
    .gallery-card img.loaded { opacity: 1; }
    .gallery-card.is-portrait img { object-position: 50% 18%; }
    .g-badges {
      position: absolute;
      top: 5px;
      left: 5px;
      display: flex;
      gap: 4px;
      pointer-events: none;
    }
    .g-badge {
      font-size: 9.5px;
      font-weight: 650;
      line-height: 1;
      padding: 3px 5px;
      border-radius: 5px;
      background: rgba(12, 9, 20, 0.82);
      color: #ede6f5;
      border: 1px solid rgba(255, 255, 255, 0.12);
    }
    .g-badge.k4 {
      color: #ffd992;
      border-color: rgba(255, 217, 146, 0.42);
    }
    .g-badge.portrait {
      color: #9ed2ff;
      border-color: rgba(158, 210, 255, 0.35);
    }
    .gallery-card .g-title {
      padding: 6px 7px 2px;
      font-size: 11px;
      font-weight: 550;
      color: var(--st-text);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .gallery-card .g-sub {
      padding: 0 7px 6px;
      font-size: 10px;
      color: var(--st-muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .creator-bar {
      padding: 12px 14px;
      border-top: 1px solid var(--st-border);
      background: rgba(22, 15, 34, 0.98);
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .creator-bar.hidden { display: none; }

    .footer-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding-top: 6px;
      border-top: 1px solid var(--st-border-soft);
      font-size: 11.5px;
      color: var(--st-muted);
    }
    .check-label {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      cursor: pointer;
      user-select: none;
    }
    .link-btn {
      border: 0;
      background: transparent;
      color: var(--st-accent-soft);
      font: 500 11.5px/1 inherit;
      cursor: pointer;
      padding: 4px 2px;
    }
    .link-btn:hover { text-decoration: underline; }

    .hotkey-hint {
      font-size: 10.5px;
      color: var(--st-muted);
      text-align: center;
      padding: 8px 14px;
      border-top: 1px solid var(--st-border-soft);
      background: rgba(11, 7, 18, 0.55);
    }
    kbd {
      font-family: ui-monospace, Consolas, monospace;
      font-size: 10px;
      padding: 1px 5px;
      border-radius: 4px;
      background: rgba(255, 255, 255, 0.09);
      border: 1px solid rgba(255, 255, 255, 0.12);
      color: var(--st-text);
    }

    .toast {
      position: fixed;
      right: 18px;
      top: 52px;
      padding: 8px 14px;
      border-radius: 10px;
      background: rgba(20, 14, 30, 0.96);
      border: 1px solid var(--st-accent);
      color: var(--st-text);
      font-size: 12px;
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.55);
      pointer-events: none;
      opacity: 0;
      transform: translateY(-6px);
      transition: opacity 160ms ease, transform 160ms var(--st-ease);
    }
    .toast.show { opacity: 1; transform: translateY(0); }

    @media (prefers-reduced-transparency: reduce) {
      .corner-dock, .peek-pill, .drawer, .toast {
        backdrop-filter: none;
        background: #100b18;
      }
      .corner-dock { opacity: 1; }
      .backdrop { background: rgba(7, 4, 12, 0.72); }
    }
  `;
  shadow.appendChild(styleEl);

  const root = document.createElement('div');
  shadow.appendChild(root);

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function isPortraitItem(item) {
    if (item?.orientation === 'portrait') return true;
    if (item?.orientation === 'landscape' || item?.orientation === 'square') return false;
    return item?.category === 'portraits';
  }

  function formatFolderChipLabel(rootPath) {
    const clean = String(rootPath || '').replace(/[\\/]+$/, '');
    const parts = clean.split(/[\\/]+/).filter(Boolean);
    if (parts.length <= 1) return clean || rootPath;
    return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  }

  function getFilteredGallery() {
    const q = state.galleryQuery.trim().toLowerCase();
    return state.galleryItems.filter((item) => {
      if (state.galleryCategory === 'wallpapers' && isPortraitItem(item)) return false;
      if (state.galleryCategory === 'portraits' && !isPortraitItem(item)) return false;
      if (state.galleryGroup !== 'all' && item.group !== state.galleryGroup) return false;
      if (q) {
        const hay = [
          item.title,
          item.name,
          item.group,
          item.groupLabel,
          item.persona,
          item.series,
          ...(item.tags || []),
          item.relPath,
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function renderGalleryResultsHtml() {
    try {
      if (state.galleryLoading) {
        return `<div style="color:var(--st-muted);font-size:12px;padding:12px 0;">正在加载本地图库...</div>`;
      }
      const allItems = Array.isArray(state.galleryItems) ? state.galleryItems : [];
      const filteredGallery = getFilteredGallery();
      if (filteredGallery.length === 0) {
        if (state.galleryError) {
          return `<div style="color:var(--st-muted);font-size:12px;padding:16px 8px;text-align:center;line-height:1.6;">
            <div>画廊读取失败：${escapeHtml(state.galleryError)}</div>
            <div style="margin-top:10px;"><button class="btn" data-act="tab-gallery">重新加载</button></div>
          </div>`;
        }
        if (!state.galleryLoaded) {
          return `<div style="color:var(--st-muted);font-size:12px;padding:12px 0;">正在加载本地图库...</div>`;
        }
        if (allItems.length === 0) {
          const hasRoots = Array.isArray(state.galleryRoots) && state.galleryRoots.length > 0;
          return `<div style="color:var(--st-muted);font-size:12px;padding:18px 8px;text-align:center;line-height:1.6;">
            <div>${hasRoots ? '当前壁纸目录中未扫描到图片（支持 PNG / JPG / WebP）' : '尚未挂载本地壁纸目录，点击下方一键选择文件夹'}</div>
            <div style="margin-top:10px;display:flex;gap:8px;justify-content:center;flex-wrap:wrap;">
              <button class="btn primary" data-act="add-gallery-root" ${state.addingFolder ? 'disabled' : ''}>+ 添加壁纸文件夹</button>
              <button class="btn" data-act="import-file" ${importingFile ? 'disabled' : ''}>导入单张图</button>
            </div>
          </div>`;
        }
        return `<div style="color:var(--st-muted);font-size:12px;padding:16px 8px;text-align:center;">未匹配到相关作品</div>`;
      }
      return `
      <div class="gallery-grid">
        ${filteredGallery
          .map((item) => {
            const isPort = isPortraitItem(item);
            const tier = item.resolutionTier || '';
            const subParts = [
              item.series,
              item.width && item.height ? `${item.width}×${item.height}` : '',
            ].filter(Boolean);
            const cachedSrc = thumbUrlCache.get(item.id) || '';
            return `
          <button class="gallery-card ${isPort ? 'is-portrait' : ''} ${state.selectedGalleryItem?.id === item.id ? 'selected' : ''}" data-act="pick-gallery" data-id="${escapeHtml(item.id)}" title="${escapeHtml(item.title || item.name)} · ${escapeHtml(item.relPath)}">
            <div class="g-stage">
              <img data-thumb-id="${escapeHtml(item.id)}" ${cachedSrc ? `src="${cachedSrc}" class="loaded"` : ''} alt="${escapeHtml(item.title || item.name)}" decoding="async" />
              <div class="g-badges">
                ${tier ? `<span class="g-badge ${tier === '4K' ? 'k4' : ''}">${escapeHtml(tier)}</span>` : ''}
                <span class="g-badge ${isPort ? 'portrait' : ''}">${isPort ? '竖屏' : '横屏'}</span>
              </div>
            </div>
            <div class="g-title">${escapeHtml(item.title || item.name)}</div>
            <div class="g-sub">${escapeHtml(subParts.join(' · ') || item.groupLabel || item.group)}</div>
          </button>`;
          })
          .join('')}
      </div>`;
    } catch (err) {
      console.error('[codex-dream-studio] renderGalleryResultsHtml failed:', err);
      return `<div style="color:var(--st-muted);font-size:12px;padding:16px 8px;text-align:center;">图库渲染异常，请切换标签页重试</div>`;
    }
  }

  function updateGalleryResultsOnly() {
    const container = root.querySelector('[data-role="gallery-results"]');
    if (container) {
      container.innerHTML = renderGalleryResultsHtml();
      void hydrateVisibleGalleryThumbs();
      return true;
    }
    return false;
  }

  function render() {
    try {
      renderInner();
    } catch (err) {
      console.error('[codex-dream-studio] render failed:', err);
      if (state.tab !== 'tune') {
        state.tab = 'tune';
        try {
          renderInner();
          return;
        } catch (err2) {
          console.error('[codex-dream-studio] fallback render failed:', err2);
        }
      }
      const drawer = root.querySelector('.drawer');
      const backdrop = root.querySelector('.backdrop');
      if (drawer) drawer.classList.toggle('open', Boolean(state.drawerOpen));
      if (backdrop) backdrop.classList.toggle('open', Boolean(state.drawerOpen));
    }
  }

  function renderInner() {
    const prevBodyScroll =
      lastRenderedTab === state.tab ? root.querySelector('.drawer-body')?.scrollTop || 0 : 0;
    lastRenderedTab = state.tab;
    const activePreset = state.presets.find((p) => p.id === state.activeId) || state.presets[0] || null;
    const c = state.effectiveComposition;
    const showDock = state.config.showCornerTrigger !== false && !state.peek && !state.drawerOpen;

    const groupMap = new Map();
    for (const item of state.galleryItems) {
      if (item.group && !groupMap.has(item.group)) {
        groupMap.set(item.group, item.groupLabel || item.group);
      }
    }
    const groups = [['all', '全部目录'], ...groupMap.entries()];
    const wallCount = state.galleryItems.filter((i) => !isPortraitItem(i)).length;
    const portCount = state.galleryItems.filter((i) => isPortraitItem(i)).length;

    root.innerHTML = `
      <div class="corner-dock ${showDock ? '' : 'hidden'}" data-testid="codex-dream-studio-dock">
        <button class="dock-btn" data-act="open-drawer" title="打开 Codex Dream Studio (Alt+T)" aria-label="打开 Codex Dream Studio">
          <svg viewBox="0 0 24 24"><path d="M12 3l2.2 6.2L20.5 11l-6.3 1.8L12 19l-2.2-6.2L3.5 11l6.3-1.8z"/></svg>
        </button>
        <button class="dock-btn" data-act="toggle-peek" title="纯享原画 Peek 模式 (Alt+P)" aria-label="切换 Peek 原画模式">
          <svg viewBox="0 0 24 24"><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z"/><circle cx="12" cy="12" r="2.6"/></svg>
        </button>
      </div>

      <button class="peek-pill ${state.peek ? '' : 'hidden'}" data-act="exit-peek">
        <span class="peek-dot"></span>
        <span>Peek 原画模式 · Alt+P 或 Esc 返回</span>
      </button>

      <div class="backdrop ${state.drawerOpen ? 'open' : ''}" data-act="close-drawer"></div>

      <aside class="drawer ${state.drawerOpen ? 'open' : ''}" aria-label="Codex Dream Studio">
        <div class="drawer-header">
          <div class="brand">
            <div class="brand-title">
              <span>Codex Dream Studio</span>
              <span class="brand-badge">${state.config.enabled ? 'ON' : 'OFF'}</span>
            </div>
            <div class="brand-sub">${escapeHtml(activePreset ? activePreset.name : '未选择预设')}</div>
          </div>
          <div class="header-actions">
            <button class="switch ${state.config.enabled ? 'on' : ''}" data-act="toggle-enabled" title="一键开关主题（关闭即恢复 Codex 原版）" aria-label="开关主题"></button>
            <button class="icon-btn" data-act="close-drawer" title="关闭 (Esc)">&times;</button>
          </div>
        </div>

        <div class="tabs">
          <button class="tab-btn ${state.tab === 'tune' ? 'active' : ''}" data-act="tab-tune">主题与调校</button>
          <button class="tab-btn ${state.tab === 'gallery' ? 'active' : ''}" data-act="tab-gallery">作品画廊 (${state.galleryItems.length || '浏览'})</button>
        </div>

        <div class="drawer-body">
          ${
            state.tab === 'tune'
              ? `
            <div>
              <div class="section-label">
                <span>已保存预设 (${state.presets.length})</span>
                <span>一键切换</span>
              </div>
              <div class="preset-grid">
                ${state.presets
                  .map(
                    (p) => `
                  <div class="preset-card ${p.id === state.activeId ? 'active' : ''}" data-act="select-preset" data-id="${escapeHtml(p.id)}" role="button" tabindex="0">
                    <img class="preset-thumb" src="${escapeHtml(p.thumbUrl || '')}" alt="${escapeHtml(p.name)}" />
                    <div class="preset-meta">
                      <span class="preset-name">${escapeHtml(p.name)}</span>
                      <span class="preset-mode">${p.mode === 'light' ? '浅' : '暗'}</span>
                    </div>
                    ${state.presets.length > 1 ? `<button class="preset-del" data-act="delete-preset" data-id="${escapeHtml(p.id)}" title="删除此预设">&times;</button>` : ''}
                  </div>
                `,
                  )
                  .join('')}
              </div>
            </div>

            <div class="action-row">
              <button class="btn" data-act="tab-gallery">从画廊挑图</button>
              <button class="btn" data-act="import-file" ${importingFile ? 'disabled' : ''}>${importingFile ? '正在导入...' : '导入本地图'}</button>
              <button class="btn" data-act="enter-peek">Peek 看原画</button>
            </div>

            <div>
              <div class="section-label">
                <span>画面焦点构图</span>
                <span>拖动光点实时平移</span>
              </div>
              <div class="focal-pad" data-role="focal-pad" style="background-image:url('${escapeHtml(activePreset?.thumbUrl || '')}')">
                <div class="focal-pin" style="left:${c.focusX}%;top:${c.focusY}%"></div>
                <div class="focal-coords">${Math.round(c.focusX)}% · ${Math.round(c.focusY)}%</div>
              </div>
            </div>

            <div>
              <div class="section-label"><span>阅读安全区方向</span></div>
              <div class="seg">
                <button class="seg-btn ${c.safeSide === 'left' ? 'active' : ''}" data-act="safe-side" data-val="left">偏左阅读</button>
                <button class="seg-btn ${c.safeSide === 'center' ? 'active' : ''}" data-act="safe-side" data-val="center">居中平衡</button>
                <button class="seg-btn ${c.safeSide === 'right' ? 'active' : ''}" data-act="safe-side" data-val="right">偏右阅读</button>
              </div>
            </div>

            <div class="sliders">
              <div class="slider-row">
                <div class="slider-head"><span>对话阅读遮罩</span><span class="slider-val" data-val-for="chatScrim">${Math.round(c.chatScrim * 100)}%</span></div>
                <input type="range" min="15" max="92" step="1" value="${Math.round(c.chatScrim * 100)}" data-slider="chatScrim" data-scale="100" />
              </div>
              <div class="slider-row">
                <div class="slider-head"><span>首页氛围遮罩</span><span class="slider-val" data-val-for="homeScrim">${Math.round(c.homeScrim * 100)}%</span></div>
                <input type="range" min="0" max="85" step="1" value="${Math.round(c.homeScrim * 100)}" data-slider="homeScrim" data-scale="100" />
              </div>
              <div class="slider-row">
                <div class="slider-head"><span>侧边栏不透明度</span><span class="slider-val" data-val-for="sidebarOpacity">${Math.round(c.sidebarOpacity * 100)}%</span></div>
                <input type="range" min="30" max="98" step="1" value="${Math.round(c.sidebarOpacity * 100)}" data-slider="sidebarOpacity" data-scale="100" />
              </div>
              <div class="slider-row">
                <div class="slider-head"><span>输入区与气泡不透明度</span><span class="slider-val" data-val-for="cardOpacity">${Math.round(c.cardOpacity * 100)}%</span></div>
                <input type="range" min="35" max="98" step="1" value="${Math.round(c.cardOpacity * 100)}" data-slider="cardOpacity" data-scale="100" />
              </div>
              <div class="slider-row">
                <div class="slider-head"><span>壁纸亮度</span><span class="slider-val" data-val-for="brightness">${Math.round(c.brightness * 100)}%</span></div>
                <input type="range" min="40" max="130" step="1" value="${Math.round(c.brightness * 100)}" data-slider="brightness" data-scale="100" />
              </div>
              <div class="slider-row">
                <div class="slider-head"><span>壁纸饱和度</span><span class="slider-val" data-val-for="saturation">${Math.round(c.saturation * 100)}%</span></div>
                <input type="range" min="50" max="145" step="1" value="${Math.round(c.saturation * 100)}" data-slider="saturation" data-scale="100" />
              </div>
            </div>

            <div class="footer-row">
              <label class="check-label">
                <input type="checkbox" data-act="toggle-dock" ${state.config.showCornerTrigger !== false ? 'checked' : ''} />
                <span>显示右侧悬浮入口按钮</span>
              </label>
              <button class="link-btn" data-act="reset-preset">恢复默认参数</button>
            </div>
          `
              : `
            <div class="gallery-actions">
              <button class="btn" data-act="add-gallery-root" ${state.addingFolder ? 'disabled' : ''}>${state.addingFolder ? '选择文件夹...' : '+ 添加壁纸文件夹'}</button>
              <button class="btn" data-act="import-file" ${importingFile ? 'disabled' : ''}>${importingFile ? '正在导入...' : '导入单张图'}</button>
            </div>
            ${
              state.galleryRoots.length > 0
                ? `
              <div class="folder-chips" data-role="gallery-folder-chips">
                ${state.galleryRoots
                  .map(
                    (r) => `
                  <span class="folder-chip" title="${escapeHtml(r)}">
                    <span class="folder-chip-name">${escapeHtml(formatFolderChipLabel(r))}</span>
                    <button class="folder-chip-rm" data-act="remove-gallery-root" data-path="${escapeHtml(r)}" title="移除此目录（不删除本地文件）" aria-label="移除目录">&times;</button>
                  </span>
                `,
                  )
                  .join('')}
              </div>
            `
                : ''
            }
            <input class="search-input" type="search" placeholder="搜索文件名 / 分类 / 关键词（如：4K、暗夜）..." value="${escapeHtml(state.galleryQuery)}" data-role="gallery-search" />
            <div class="seg">
              <button class="seg-btn ${state.galleryCategory === 'all' ? 'active' : ''}" data-act="gallery-cat" data-val="all">全部 (${state.galleryItems.length})</button>
              <button class="seg-btn ${state.galleryCategory === 'wallpapers' ? 'active' : ''}" data-act="gallery-cat" data-val="wallpapers">横屏 (${wallCount})</button>
              <button class="seg-btn ${state.galleryCategory === 'portraits' ? 'active' : ''}" data-act="gallery-cat" data-val="portraits">竖屏 (${portCount})</button>
            </div>
            <div class="pill-row">
              ${groups
                .map(
                  ([g, label]) => `
                <button class="filter-pill ${state.galleryGroup === g ? 'active' : ''}" data-act="gallery-group" data-val="${escapeHtml(g)}">${escapeHtml(label)}</button>
              `,
                )
                .join('')}
            </div>
            <div data-role="gallery-results">
              ${renderGalleryResultsHtml()}
            </div>
          `
          }
        </div>

        <div class="creator-bar ${state.tab === 'gallery' && state.selectedGalleryItem ? '' : 'hidden'}">
          <input class="search-input" type="text" placeholder="新主题名称" value="${escapeHtml(state.createName)}" data-role="create-name" />
          <div class="seg two">
            <button class="seg-btn ${state.createMode === 'dark' ? 'active' : ''}" data-act="create-mode" data-val="dark">暗夜基调 (Dark)</button>
            <button class="seg-btn ${state.createMode === 'light' ? 'active' : ''}" data-act="create-mode" data-val="light">浅色基调 (Light)</button>
          </div>
          <button class="btn primary" data-act="confirm-create" ${state.busyMessage ? 'disabled' : ''}>
            ${state.busyMessage ? escapeHtml(state.busyMessage) : '自动取色生成并应用主题'}
          </button>
        </div>

        <div class="hotkey-hint">
          快捷键: <kbd>Alt+T</kbd> 面板 &nbsp;·&nbsp; <kbd>Alt+P</kbd> Peek 原画 &nbsp;·&nbsp; <kbd>Esc</kbd> 关闭
        </div>
      </aside>

      <div class="toast ${state.toastText ? 'show' : ''}">${escapeHtml(state.toastText)}</div>
    `;

    if (prevBodyScroll > 0) {
      const nextBody = root.querySelector('.drawer-body');
      if (nextBody) nextBody.scrollTop = prevBodyScroll;
    }
    if (state.tab === 'gallery' && state.drawerOpen && state.galleryLoaded) {
      void hydrateVisibleGalleryThumbs();
    }
  }

  root.addEventListener('click', async (ev) => {
    const target = ev.target.closest('[data-act]');
    if (!target) return;
    const act = target.getAttribute('data-act');

    if (act === 'open-drawer') {
      state.drawerOpen = true;
      render();
      void refreshState();
      return;
    }
    if (act === 'close-drawer') {
      state.drawerOpen = false;
      render();
      return;
    }
    if (act === 'toggle-peek') {
      setPeek(!state.peek);
      return;
    }
    if (act === 'enter-peek') {
      setPeek(true);
      return;
    }
    if (act === 'exit-peek') {
      setPeek(false);
      return;
    }
    if (act === 'tab-tune') {
      state.tab = 'tune';
      render();
      return;
    }
    if (act === 'tab-gallery') {
      state.tab = 'gallery';
      if (!state.galleryLoaded && !state.galleryLoading) {
        void ensureGalleryLoaded(true);
      } else {
        render();
        void ensureGalleryLoaded(true);
      }
      return;
    }
    if (act === 'toggle-enabled') {
      const next = !state.config.enabled;
      if (!next) cancelPendingSave();
      try {
        await rpcCall('setConfig', { enabled: next });
        showToast(next ? '已开启 Codex Dream Studio 主题' : '已切换回 Codex 原版外观');
      } catch (err) {
        showToast(`切换失败: ${err.message}`);
      }
      return;
    }
    if (act === 'toggle-dock') {
      const checked = target.checked;
      state.config.showCornerTrigger = checked;
      await rpcCall('setConfig', { showCornerTrigger: checked }).catch(() => {});
      if (!checked) showToast('已隐藏悬浮入口，随时按 Alt+T 打开面板');
      return;
    }
    if (act === 'delete-preset') {
      ev.stopPropagation();
      cancelPendingSave();
      const id = target.getAttribute('data-id');
      try {
        await rpcCall('deletePreset', { presetId: id });
        showToast('已删除预设');
        await refreshState();
      } catch (err) {
        showToast(`删除失败: ${err.message}`);
      }
      return;
    }
    if (act === 'select-preset') {
      const id = target.getAttribute('data-id');
      if (!id) return;
      cancelPendingSave();
      try {
        await rpcCall('setConfig', { activePreset: id, enabled: true });
        await refreshState();
        showToast('已切换主题预设');
      } catch (err) {
        showToast(`切换失败: ${err.message}`);
      }
      return;
    }
    if (act === 'safe-side') {
      const val = target.getAttribute('data-val');
      if (val) {
        scheduleSaveOverride({ safeSide: val });
        render();
      }
      return;
    }
    if (act === 'reset-preset') {
      if (!state.activeId) return;
      cancelPendingSave();
      try {
        await rpcCall('setConfig', { resetPresetId: state.activeId });
        await refreshState();
        showToast('已恢复预设默认参数');
      } catch (err) {
        showToast(`重置失败: ${err.message}`);
      }
      return;
    }
    if (act === 'import-file') {
      if (importingFile) return;
      cancelPendingSave();
      importingFile = true;
      render();
      try {
        const activePreset = state.presets.find((p) => p.id === state.activeId);
        const res = await rpcCall(
          'importFile',
          { mode: activePreset?.mode === 'light' ? 'light' : 'dark' },
          180000,
        );
        if (res?.ok) {
          await refreshState();
          showToast(`已生成并应用: ${res.preset?.name || '新主题'}`);
        }
      } catch (err) {
        showToast(`导入失败: ${err.message}`);
      } finally {
        importingFile = false;
        render();
      }
      return;
    }
    if (act === 'add-gallery-root') {
      if (state.addingFolder) return;
      state.addingFolder = true;
      render();
      try {
        const res = await rpcCall('addGalleryRoot', {}, 180000);
        if (res?.ok) {
          if (Array.isArray(res.galleryRoots)) state.galleryRoots = res.galleryRoots;
          state.galleryGroup = 'all';
          state.galleryLoaded = false;
          showToast('已添加本地壁纸文件夹');
          void ensureGalleryLoaded(true);
        }
      } catch (err) {
        showToast(`添加文件夹失败: ${err.message}`);
      } finally {
        state.addingFolder = false;
        render();
      }
      return;
    }
    if (act === 'remove-gallery-root') {
      const rootPath = target.getAttribute('data-path');
      if (!rootPath) return;
      try {
        const res = await rpcCall('removeGalleryRoot', { rootPath });
        if (res?.ok) {
          if (Array.isArray(res.galleryRoots)) state.galleryRoots = res.galleryRoots;
          state.galleryGroup = 'all';
          state.selectedGalleryItem = null;
          state.galleryLoaded = false;
          showToast('已移除壁纸文件夹（本地文件未删）');
          void ensureGalleryLoaded(true);
        }
      } catch (err) {
        showToast(`移除失败: ${err.message}`);
      }
      return;
    }
    if (act === 'gallery-cat') {
      state.galleryCategory = target.getAttribute('data-val') || 'all';
      render();
      return;
    }
    if (act === 'gallery-group') {
      state.galleryGroup = target.getAttribute('data-val') || 'all';
      render();
      return;
    }
    if (act === 'pick-gallery') {
      const id = target.getAttribute('data-id');
      const item = state.galleryItems.find((i) => i.id === id) || null;
      state.selectedGalleryItem = item;
      if (item) {
        state.createName =
          item.title ||
          item.name.replace(/[-_]+/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase());
        state.createMode = item.themeMode === 'light' ? 'light' : 'dark';
      }
      render();
      return;
    }
    if (act === 'create-mode') {
      state.createMode = target.getAttribute('data-val') === 'light' ? 'light' : 'dark';
      render();
      return;
    }
    if (act === 'confirm-create') {
      if (!state.selectedGalleryItem || state.busyMessage) return;
      cancelPendingSave();
      state.busyMessage = '正在超分处理与 36-bin 自动取色...';
      render();
      try {
        const res = await rpcCall(
          'createPreset',
          {
            galleryId: state.selectedGalleryItem.id,
            name: state.createName || state.selectedGalleryItem.name,
            mode: state.createMode,
          },
          90000,
        );
        state.busyMessage = '';
        state.selectedGalleryItem = null;
        state.tab = 'tune';
        if (shadow?.activeElement && typeof shadow.activeElement.blur === 'function') {
          shadow.activeElement.blur();
        }
        render();
        await refreshState();
        showToast(`已生成并应用主题: ${res?.preset?.name || ''}`);
      } catch (err) {
        state.busyMessage = '';
        render();
        showToast(`生成失败: ${err.message}`);
      }
    }
  });

  // 60fps Live Slider updates & IME-safe partial gallery filtering
  root.addEventListener('compositionstart', (ev) => {
    if (ev.target?.matches?.('[data-role="gallery-search"], [data-role="create-name"]')) {
      isComposing = true;
    }
  });
  root.addEventListener('compositionend', (ev) => {
    isComposing = false;
    const el = ev.target;
    if (el?.matches?.('[data-role="gallery-search"]')) {
      state.galleryQuery = el.value;
      updateGalleryResultsOnly();
    } else if (el?.matches?.('[data-role="create-name"]')) {
      state.createName = el.value;
    }
  });

  root.addEventListener('focusout', () => {
    queueMicrotask(flushDeferredRenderIfIdle);
  });

  root.addEventListener('input', (ev) => {
    const el = ev.target;
    if (el.matches('input[data-slider]')) {
      const key = el.getAttribute('data-slider');
      const scale = Number(el.getAttribute('data-scale') || '1');
      const rawVal = Number(el.value);
      const val = scale === 1 ? rawVal : Number((rawVal / scale).toFixed(3));
      const readout = root.querySelector(`[data-val-for="${key}"]`);
      if (readout) readout.textContent = `${Math.round(rawVal)}%`;
      scheduleSaveOverride({ [key]: val });
      return;
    }
    if (el.matches('[data-role="gallery-search"]')) {
      state.galleryQuery = el.value;
      if (!isComposing && !ev.isComposing) {
        updateGalleryResultsOnly();
      }
      return;
    }
    if (el.matches('[data-role="create-name"]')) {
      state.createName = el.value;
    }
  });

  // Visual 2D Focal Point Pad dragging
  let draggingFocal = false;
  function updateFocalFromPointer(ev, pad) {
    const rect = pad.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const x = Math.round(Math.min(100, Math.max(0, ((ev.clientX - rect.left) / rect.width) * 100)));
    const y = Math.round(Math.min(100, Math.max(0, ((ev.clientY - rect.top) / rect.height) * 100)));
    const pin = pad.querySelector('.focal-pin');
    const coords = pad.querySelector('.focal-coords');
    if (pin) {
      pin.style.left = `${x}%`;
      pin.style.top = `${y}%`;
    }
    if (coords) coords.textContent = `${x}% · ${y}%`;
    scheduleSaveOverride({ focusX: x, focusY: y });
  }

  root.addEventListener('pointerdown', (ev) => {
    isPointerDown = true;
    if (pointerReleaseTimer) {
      clearTimeout(pointerReleaseTimer);
      pointerReleaseTimer = null;
    }
    if (ev.target.closest('input[data-slider]')) {
      isInteracting = true;
      return;
    }
    const pad = ev.target.closest('[data-role="focal-pad"]');
    if (!pad) return;
    isInteracting = true;
    draggingFocal = true;
    pad.setPointerCapture?.(ev.pointerId);
    updateFocalFromPointer(ev, pad);
  });
  root.addEventListener('pointermove', (ev) => {
    if (!draggingFocal) return;
    const pad = root.querySelector('[data-role="focal-pad"]');
    if (pad) updateFocalFromPointer(ev, pad);
  });
  const onPointerEnd = () => {
    if (draggingFocal || isInteracting || isPointerDown) {
      draggingFocal = false;
      isInteracting = false;
      if (pointerReleaseTimer) clearTimeout(pointerReleaseTimer);
      pointerReleaseTimer = setTimeout(() => {
        pointerReleaseTimer = null;
        isPointerDown = false;
        flushDeferredRenderIfIdle();
      }, 0);
    }
  };
  window.addEventListener('pointerup', onPointerEnd, true);
  window.addEventListener('pointercancel', onPointerEnd, true);

  root.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      const card = ev.target.closest('.preset-card[data-act="select-preset"]');
      if (card) {
        ev.preventDefault();
        card.click();
      }
    }
  });

  // Global keyboard shortcuts (Alt+P Peek, Alt+T Dream Studio, Escape non-leaking)
  function onKeyDown(ev) {
    if (ev.isComposing || isComposing || ev.keyCode === 229) return;
    if (ev.altKey && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey) {
      const code = ev.code;
      if (code === 'KeyP') {
        ev.preventDefault();
        setPeek(!state.peek);
        return;
      }
      if (code === 'KeyT') {
        ev.preventDefault();
        if (state.peek) setPeek(false);
        state.drawerOpen = !state.drawerOpen;
        render();
        if (state.drawerOpen) void refreshState();
        return;
      }
    }
    if (ev.key === 'Escape') {
      if (state.peek) {
        ev.preventDefault();
        ev.stopPropagation();
        ev.stopImmediatePropagation();
        setPeek(false);
      } else if (state.drawerOpen) {
        ev.preventDefault();
        ev.stopPropagation();
        ev.stopImmediatePropagation();
        state.drawerOpen = false;
        render();
      }
    }
  }
  window.addEventListener('keydown', onKeyDown, true);

  window.__CODEX_DREAM_STUDIO__ = {
    syncState,
    flushThemeObserver: () => {
      if (themeAttrObserver) themeAttrObserver.takeRecords();
    },
    open: () => {
      state.drawerOpen = true;
      render();
      void refreshState();
    },
    close: () => {
      state.drawerOpen = false;
      render();
    },
    setPeek,
    getState: () => ({ ...state, hasWallpaperBlob: Boolean(currentWallpaperBlobUrl) }),
    destroy: () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('pointerup', onPointerEnd, true);
      window.removeEventListener('pointercancel', onPointerEnd, true);
      if (themeAttrObserver) {
        themeAttrObserver.disconnect();
        themeAttrObserver = null;
      }
      if (saveTimer) clearTimeout(saveTimer);
      if (toastTimer) clearTimeout(toastTimer);
      if (peekTransitionTimer) clearTimeout(peekTransitionTimer);
      if (pointerReleaseTimer) clearTimeout(pointerReleaseTimer);
      for (const [, entry] of rpcPending.entries()) {
        if (entry.timer) clearTimeout(entry.timer);
      }
      rpcPending.clear();
      releaseWallpaperBlob();
      host.remove();
    },
  };

  render();
  void refreshState();
})();

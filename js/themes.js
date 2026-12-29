// js/themes.js —— 书签管家统一主题引擎（popup / newtab / options 三页共用）
// 零构建经典脚本，挂 globalThis.BMThemes；严格低开销、零首屏闪烁、向后兼容 bmNewtabAppearance
(function (global) {
  'use strict';

  const STORAGE_KEY =
    (global.BM_CONST &&
      global.BM_CONST.STORAGE_KEYS &&
      global.BM_CONST.STORAGE_KEYS.NEWTAB_APPEARANCE) ||
    'bmNewtabAppearance';
  const WALLPAPER_STORAGE_KEY =
    (global.BM_CONST &&
      global.BM_CONST.STORAGE_KEYS &&
      global.BM_CONST.STORAGE_KEYS.THEME_WALLPAPER) ||
    'bmThemeWallpaper';
  const BOOT_CACHE_KEY = 'bmThemeBoot_v1';
  const DEFAULT_BG = '#0f1117';
  const MAX_WALLPAPER_DIM = 1600;
  const MAX_WALLPAPER_BYTES = 1800 * 1024; // 压缩后上限约 1.8MB，确保本地读取毫秒级

  // 全部主题注册表（唯一数据源：设计稿源自 Stitch Canvas 5 款桌面端高定方案）
  const PRESETS = Object.freeze([
    Object.freeze({
      id: 'auto',
      name: '跟随系统',
      enName: 'System',
      category: 'base',
      colorScheme: 'auto',
      desc: '自动跟随操作系统的浅色与深色模式',
      swatches: ['#f3f5f8', '#ffffff', '#0f1117', '#2563eb']
    }),
    Object.freeze({
      id: 'light',
      name: '晴空浅色',
      enName: 'Clean Light',
      category: 'base',
      colorScheme: 'light',
      desc: '通透明亮的经典浅色工作台',
      swatches: ['#f3f5f8', '#ffffff', '#101828', '#2563eb']
    }),
    Object.freeze({
      id: 'dark',
      name: '深邃暗夜',
      enName: 'Deep Slate',
      category: 'base',
      colorScheme: 'dark',
      desc: '低眩光三层明度深灰暗色',
      swatches: ['#0f1117', '#171b24', '#f2f4f8', '#5da2f5']
    }),
    Object.freeze({
      id: 'cyberpunk',
      name: '赛博夜城',
      enName: 'Cyberpunk Night City',
      category: 'designer',
      colorScheme: 'dark',
      badge: 'Stitch 高定',
      desc: '2077 荒坂黑红黄 HUD：暗炭红全息玻璃、霓虹猩红棱边与电光柠黄战术铭牌',
      swatches: ['#0c080d', '#1c1019', '#ff2a6d', '#fcee09']
    }),
    Object.freeze({
      id: 'swiss',
      name: '瑞士纸墨',
      enName: 'Swiss Editorial Minimal',
      category: 'designer',
      colorScheme: 'light',
      badge: 'Stitch 高定',
      desc: '包豪斯暖石拱廊与红黑雕塑，零圆角印刷黑框、实体硬投影配国际朱红印标',
      swatches: ['#f3efe6', '#fcfaf5', '#141414', '#d9381e']
    }),
    Object.freeze({
      id: 'pixel',
      name: '像素冒险',
      enName: 'Pixel Arcade',
      category: 'designer',
      colorScheme: 'dark',
      badge: 'Stitch 高定',
      desc: '16-bit 复古 RPG 像素美学：暮色星空、立体浮雕像素框、4px 硬投影与金币光标选中态',
      swatches: ['#13172b', '#1f2747', '#ffd23f', '#38d9f5']
    }),
    Object.freeze({
      id: 'linen',
      name: '侘寂暖砂',
      enName: 'Warm Linen Zen',
      category: 'designer',
      colorScheme: 'light',
      badge: 'Stitch 高定',
      desc: '京都晨光枯山水与暖木庭院，和纸半透浮雕卡片配温润陶土朱印，久看不累眼',
      swatches: ['#ede5d8', '#faf6ef', '#2d221b', '#a84426']
    }),
    Object.freeze({
      id: 'custom',
      name: '自定义背景色',
      enName: 'Custom Solid',
      category: 'base',
      colorScheme: 'auto',
      desc: '自选任意纯色背景并自动适配浅 / 深文字对比度',
      swatches: ['#0f1117', '#334155', '#38bdf8', '#f472b6']
    })
  ]);

  const PRESET_MAP = Object.freeze(
    PRESETS.reduce((acc, item) => {
      acc[item.id] = item;
      return acc;
    }, Object.create(null))
  );
  const THEME_IDS = Object.freeze(PRESETS.map(p => p.id));
  const DESIGNER_THEME_IDS = Object.freeze(
    PRESETS.filter(p => p.category === 'designer').map(p => p.id)
  );

  function clampNumber(val, min, max, fallback) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }

  function hexLuma(hex) {
    const h = String(hex || '').replace('#', '');
    if (!/^[0-9a-fA-F]{6}$/.test(h)) return 255;
    const n = parseInt(h, 16);
    const r = (n >> 16) & 255;
    const g = (n >> 8) & 255;
    const b = n & 255;
    return 0.299 * r + 0.587 * g + 0.114 * b;
  }

  function normalizeHex(hex) {
    return /^#[0-9a-fA-F]{6}$/.test(String(hex || '')) ? String(hex).toLowerCase() : DEFAULT_BG;
  }

  function normalizeThemeId(theme) {
    return PRESET_MAP[theme] ? theme : 'auto';
  }

  function normalizeAppearance(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const theme = normalizeThemeId(src.theme);
    const bg = normalizeHex(src.bg);
    return {
      theme,
      bg,
      syncPages: src.syncPages !== false,
      reducedFx: src.reducedFx === true,
      wallpaperEnabled: src.wallpaperEnabled === true,
      wallpaperDim: clampNumber(src.wallpaperDim, 0, 80, 35),
      wallpaperBlur: clampNumber(src.wallpaperBlur, 0, 12, 0)
    };
  }

  function getPreset(id) {
    return PRESET_MAP[id] || PRESET_MAP.auto;
  }

  function resolveColorScheme(theme, bg) {
    const id = normalizeThemeId(theme);
    if (id === 'auto') return 'auto';
    if (id === 'custom') return hexLuma(normalizeHex(bg)) < 128 ? 'dark' : 'light';
    return PRESET_MAP[id].colorScheme || 'light';
  }

  function ensureWallpaperLayer(doc) {
    if (!doc || !doc.body) return null;
    let layer = doc.getElementById('bmWallpaperLayer');
    if (layer) return layer;
    layer = doc.createElement('div');
    layer.id = 'bmWallpaperLayer';
    layer.className = 'bm-wallpaper-layer';
    layer.setAttribute('aria-hidden', 'true');
    const img = doc.createElement('div');
    img.className = 'bm-wallpaper-img';
    const scrim = doc.createElement('div');
    scrim.className = 'bm-wallpaper-scrim';
    layer.appendChild(img);
    layer.appendChild(scrim);
    doc.body.insertBefore(layer, doc.body.firstChild);
    return layer;
  }

  function updateWallpaperLayer(doc, opts) {
    if (!doc || !doc.body) return;
    const enabled = Boolean(opts && opts.enabled && opts.dataUrl);
    const existing = doc.getElementById('bmWallpaperLayer');
    if (!enabled) {
      doc.body.classList.remove('has-wallpaper');
      if (existing) existing.hidden = true;
      return;
    }
    const layer = ensureWallpaperLayer(doc);
    if (!layer) return;
    const img = layer.querySelector('.bm-wallpaper-img');
    const dim = clampNumber(opts.dim, 0, 80, 35);
    const blur = opts.reducedFx ? 0 : clampNumber(opts.blur, 0, 12, 0);
    if (img) {
      // 仅在壁纸地址变化时重设 backgroundImage，避免多余解码与图层重排
      if (img.dataset.src !== opts.dataUrl) {
        img.dataset.src = opts.dataUrl;
        img.style.backgroundImage = `url("${String(opts.dataUrl).replace(/"/g, '%22')}")`;
      }
      img.style.filter = blur > 0 ? `blur(${blur}px)` : 'none';
      img.style.transform = blur > 0 ? 'scale(1.04) translateZ(0)' : 'translateZ(0)';
    }
    layer.style.setProperty('--bm-wp-dim', (dim / 100).toFixed(2));
    layer.hidden = false;
    doc.body.classList.add('has-wallpaper');
  }

  function writeBootCache(norm) {
    try {
      if (typeof localStorage === 'undefined') return;
      localStorage.setItem(
        BOOT_CACHE_KEY,
        JSON.stringify({
          theme: norm.theme,
          bg: norm.bg,
          syncPages: norm.syncPages,
          reducedFx: norm.reducedFx
        })
      );
    } catch (e) {
      /* 隐私模式或存储受限时静默忽略 */
    }
  }

  function readBootCache() {
    try {
      if (typeof localStorage === 'undefined') return null;
      const raw = localStorage.getItem(BOOT_CACHE_KEY);
      if (!raw) return null;
      return JSON.parse(raw);
    } catch (e) {
      return null;
    }
  }

  const FAVICON_PALETTES = Object.freeze({
    cyberpunk: { bg: '#0c080d', stroke: '#fcee09', accent: '#ff2a6d', rx: 2 },
    swiss: { bg: '#141414', stroke: '#fcfaf5', accent: '#d9381e', rx: 0 },
    pixel: { bg: '#1f2747', stroke: '#ffd23f', accent: '#38d9f5', rx: 0 },
    linen: { bg: '#a84426', stroke: '#faf6ef', accent: '#ede5d8', rx: 7 }
  });

  function updateThemeFavicon(doc, themeId) {
    if (!doc || !doc.head) return;
    let link = doc.querySelector('link[data-bm-theme-favicon]');
    const pal = FAVICON_PALETTES[themeId];
    if (!pal) {
      if (link) link.remove();
      return;
    }
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">` +
      `<rect x="1.5" y="1.5" width="29" height="29" rx="${pal.rx}" fill="${pal.bg}" stroke="${pal.accent}" stroke-width="2"/>` +
      `<path d="M9.5 7.5h13v17.5L16 20.6 9.5 25V7.5z" fill="none" stroke="${pal.stroke}" stroke-width="2.2" stroke-linejoin="round"/>` +
      `</svg>`;
    const href = 'data:image/svg+xml,' + encodeURIComponent(svg);
    if (!link) {
      link = doc.createElement('link');
      link.rel = 'icon';
      link.type = 'image/svg+xml';
      link.setAttribute('data-bm-theme-favicon', '1');
      doc.head.appendChild(link);
    }
    if (link.href !== href) link.href = href;
  }

  /**
   * 将主题配置应用到当前文档根节点
   * @param {object} raw - 存储的 bmNewtabAppearance 对象
   * @param {object} [opts] - { page: 'newtab'|'popup'|'options', root?, doc?, wallpaperDataUrl?, skipCache? }
   */
  function apply(raw, opts) {
    const options = opts || {};
    const page = options.page || 'newtab';
    const doc = options.doc || (typeof document !== 'undefined' ? document : null);
    const root = options.root || (doc ? doc.documentElement : null);
    if (!root) return normalizeAppearance(raw);

    const norm = normalizeAppearance(raw);
    if (!options.skipCache) writeBootCache(norm);

    const shouldApplyTheme = page === 'newtab' || norm.syncPages;
    const prevTheme = root.getAttribute('data-nt-theme') || 'auto';

    root.removeAttribute('data-nt-theme');
    root.removeAttribute('data-theme-scheme');
    root.removeAttribute('data-theme-fx');
    root.style.removeProperty('--bg');

    if (shouldApplyTheme) {
      if (norm.reducedFx) root.setAttribute('data-theme-fx', 'reduced');
      if (norm.theme === 'custom') {
        const scheme = resolveColorScheme('custom', norm.bg);
        root.style.setProperty('--bg', norm.bg);
        root.setAttribute('data-nt-theme', scheme);
        root.setAttribute('data-theme-scheme', scheme);
      } else if (norm.theme !== 'auto') {
        root.setAttribute('data-nt-theme', norm.theme);
        root.setAttribute('data-theme-scheme', resolveColorScheme(norm.theme, norm.bg));
      }
    }

    // 同步浏览器标签页 Favicon 为当前主题色徽章
    if (doc) updateThemeFavicon(doc, shouldApplyTheme ? norm.theme : 'auto');

    // 切换不同主题时触发一次短促丝滑的过渡标记（280ms 后自动移除，零常驻开销）
    const nextTheme = root.getAttribute('data-nt-theme') || 'auto';
    if (!options.skipCache && !norm.reducedFx && prevTheme !== nextTheme) {
      root.setAttribute('data-theme-switching', '1');
      if (typeof setTimeout === 'function') {
        clearTimeout(apply._switchTimer);
        apply._switchTimer = setTimeout(() => {
          root.removeAttribute('data-theme-switching');
        }, 300);
      }
    }

    if (page === 'newtab' && doc && 'wallpaperDataUrl' in options) {
      updateWallpaperLayer(doc, {
        enabled: norm.wallpaperEnabled,
        dataUrl: options.wallpaperDataUrl || '',
        dim: norm.wallpaperDim,
        blur: norm.wallpaperBlur,
        reducedFx: norm.reducedFx
      });
    }

    return norm;
  }

  /**
   * 同步恢复上次主题（用于消除页面首屏闪烁 FOUC）
   */
  function restoreBoot(page) {
    const cached = readBootCache();
    if (!cached) return null;
    return apply(cached, { page: page || 'newtab', skipCache: true });
  }

  function hasChromeStorage() {
    return (
      typeof chrome !== 'undefined' &&
      chrome &&
      chrome.storage &&
      chrome.storage.local &&
      typeof chrome.storage.local.get === 'function'
    );
  }

  async function loadWallpaper() {
    if (!hasChromeStorage()) return '';
    try {
      const r = await chrome.storage.local.get(WALLPAPER_STORAGE_KEY);
      const val = r && r[WALLPAPER_STORAGE_KEY];
      return typeof val === 'string' && val.startsWith('data:image/') ? val : '';
    } catch (e) {
      return '';
    }
  }

  async function saveWallpaper(dataUrl) {
    if (!hasChromeStorage()) return false;
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
      throw new Error('不支持的图片数据格式');
    }
    if (dataUrl.length > MAX_WALLPAPER_BYTES * 1.45) {
      throw new Error('压缩后图片仍然过大，请换一张分辨率更低或色彩更简洁的图片');
    }
    await chrome.storage.local.set({ [WALLPAPER_STORAGE_KEY]: dataUrl });
    return true;
  }

  async function clearWallpaper() {
    if (!hasChromeStorage()) return;
    try {
      await chrome.storage.local.remove(WALLPAPER_STORAGE_KEY);
    } catch (e) {
      /* ignore */
    }
  }

  /**
   * 将用户选择的图片文件在客户端压缩为轻量 WebP / JPEG，避免拖慢新标签页启动
   */
  async function compressWallpaper(file, opts) {
    if (!file || !/^image\//i.test(file.type || '')) {
      throw new Error('请选择 PNG / JPG / WebP 等常见图片文件');
    }
    const maxDim = (opts && opts.maxDim) || MAX_WALLPAPER_DIM;
    const quality = (opts && opts.quality) || 0.82;

    const dataUrlRaw = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('读取图片失败'));
      reader.readAsDataURL(file);
    });

    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('无法解析该图片文件'));
      el.src = dataUrlRaw;
    });

    const srcW = img.naturalWidth || img.width || 1;
    const srcH = img.naturalHeight || img.height || 1;
    const ratio = Math.min(1, maxDim / Math.max(srcW, srcH));
    const dstW = Math.max(1, Math.round(srcW * ratio));
    const dstH = Math.max(1, Math.round(srcH * ratio));

    const canvas = document.createElement('canvas');
    canvas.width = dstW;
    canvas.height = dstH;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('浏览器不支持画布压缩');
    ctx.drawImage(img, 0, 0, dstW, dstH);

    // 优先 WebP（同画质体积更小、Chrome 解码极快），不支持时自动回退 JPEG
    let output = canvas.toDataURL('image/webp', quality);
    if (!output.startsWith('data:image/webp')) {
      output = canvas.toDataURL('image/jpeg', quality);
    }
    // 体积偏大时二次降低质量以守住性能红线
    if (output.length > 650 * 1024) {
      const lower = canvas.toDataURL('image/webp', 0.68);
      if (lower.startsWith('data:image/webp') && lower.length < output.length) {
        output = lower;
      } else {
        output = canvas.toDataURL('image/jpeg', 0.68);
      }
    }

    return {
      dataUrl: output,
      width: dstW,
      height: dstH,
      bytes: Math.round((output.length * 3) / 4)
    };
  }

  /**
   * 供 popup / options 一行接入：瞬时首屏恢复 + 读取 storage + 监听实时换肤
   */
  function bindAutoSync(page) {
    const targetPage = page || 'popup';
    restoreBoot(targetPage);
    if (!hasChromeStorage()) return function () {};

    chrome.storage.local
      .get(STORAGE_KEY)
      .then(r => {
        apply(r && r[STORAGE_KEY], { page: targetPage });
      })
      .catch(() => {});

    const onChanged = (changes, area) => {
      if (area !== 'local' || !changes || !changes[STORAGE_KEY]) return;
      apply(changes[STORAGE_KEY].newValue, { page: targetPage });
    };
    if (chrome.storage.onChanged && typeof chrome.storage.onChanged.addListener === 'function') {
      chrome.storage.onChanged.addListener(onChanged);
      return function () {
        chrome.storage.onChanged.removeListener(onChanged);
      };
    }
    return function () {};
  }

  global.BMThemes = Object.freeze({
    STORAGE_KEY,
    WALLPAPER_STORAGE_KEY,
    BOOT_CACHE_KEY,
    DEFAULT_BG,
    PRESETS,
    THEME_IDS,
    DESIGNER_THEME_IDS,
    getPreset,
    hexLuma,
    normalizeAppearance,
    resolveColorScheme,
    apply,
    restoreBoot,
    updateWallpaperLayer,
    loadWallpaper,
    saveWallpaper,
    clearWallpaper,
    compressWallpaper,
    bindAutoSync
  });
})(typeof self !== 'undefined' ? self : globalThis);

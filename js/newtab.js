// ===== 书签管家 · 新标签页 (newtab.js) =====
// 底层：chrome.bookmarks 原生书签（文件夹树 + 同步）
// 上层：bmTags 多标签（插件本地）→ 以标签维度展示 + 搜索
(function () {
  'use strict';
  const $ = s => document.querySelector(s);

  let DATA = null;
  let search = '';
  let activeTag = '';
  let shown = 0;
  const FIRST_PAINT_COUNT = 36; // 首帧只渲染首屏可见数量，避免 200 个卡片 + favicon 同时解码掉帧
  const STEP = 200; // 每次滚动/点击增量追加数量
  const INITIAL_TAG_SYNC_WAIT_MS = 1200;
  const NT_SNAPSHOT_KEY = 'bmNewtabInstantSnapshot_v1';

  // ---- 视图模式 / 文件夹筛选 / 键盘导航状态 ----
  const NT_VIEW_KEY = 'bmNewtabView'; // 视图模式持久化键
  const NT_VIEWS = ['grid', 'list']; // 卡片网格 | 紧凑列表
  const VIRTUALIZE_AT = 200; // 结果超过此数量时启用 content-visibility 虚拟化
  let viewMode = 'grid';
  let activeFolder = ''; // 文件夹筛选（folderTree.folderById 的 id）
  let kbIndex = -1; // 键盘高亮位置（当前渲染出的卡片/行序号）
  let sortedItemsRef = null;
  let sortedItemsCache = [];
  let renderedTagsDataRef = null;
  let renderedTagsActiveRef = null;
  let renderedFoldersDataRef = null;
  let renderedFoldersActiveRef = '';
  let moreObserver = null;
  let snapshotActive = false;
  let snapshotFingerprint = '';
  let snapshotShownCount = 0;
  let snapshotSaveTimer = null;
  let lastAppearanceRaw = null;
  let currentWallpaperDataUrl = '';
  const pendingHidden = new Map();
  const pendingDeletes = new Set();
  const completedDeletes = new Set();
  const finalizeDeletes = new Map();

  function waitForInitialTagSync(task) {
    return new Promise(resolve => {
      let settled = false;
      const finish = result => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => finish({ timedOut: true }), INITIAL_TAG_SYNC_WAIT_MS);
      task.then(finish, () => finish({ failed: true }));
    });
  }

  // ---- 新标签页外观（设置页「新标签页外观」）----
  const NT_APPEARANCE_KEY = 'bmNewtabAppearance';
  // 颜色变量由 newtab.css 按 data-nt-theme 维护（消除 JS/CSS 双份调色板）
  const NT_DEFAULT_BG = '#0f1117';
  const NT_WIDTHS = ['1080', '1440', '1720', '2560', 'auto'];

  function readInstantSnapshot() {
    try {
      const raw = localStorage.getItem(NT_SNAPSHOT_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.v !== 2 || typeof parsed.cardsHtml !== 'string') return null;
      return parsed;
    } catch (e) {
      return null;
    }
  }

  function clearInstantSnapshot() {
    snapshotActive = false;
    snapshotFingerprint = '';
    snapshotShownCount = 0;
    clearTimeout(snapshotSaveTimer);
    try {
      localStorage.removeItem(NT_SNAPSHOT_KEY);
    } catch (e) {
      /* ignore */
    }
  }

  function buildSnapshotFingerprint(list, tagged, hiddenCount, mode, total) {
    const sample = list
      .slice(0, FIRST_PAINT_COUNT)
      .map(
        it => it.id + '\u0001' + it.title + '\u0001' + it.url + '\u0001' + (it.tags || []).join(',')
      )
      .join('\u0002');
    return `${mode}|${total}|${tagged}|${hiddenCount}|${list.length}|${sample}`;
  }

  function scheduleSaveSnapshot(list, tagged, hiddenCount, renderedCardsHtml) {
    if (!DATA || hasActiveFilters()) return;
    clearTimeout(snapshotSaveTimer);
    snapshotSaveTimer = setTimeout(() => {
      if (!DATA || hasActiveFilters()) return;
      if (!list.length) {
        clearInstantSnapshot();
        return;
      }
      const grid = $('#ntGrid');
      const tagsEl = $('#ntTags');
      const countEl = $('#ntCount');
      if (!grid || !tagsEl || !countEl) return;
      const initialCount = Math.min(FIRST_PAINT_COUNT, list.length);
      const cardsHtml =
        typeof renderedCardsHtml === 'string'
          ? renderedCardsHtml
          : list.slice(0, initialCount).map(itemHtml).join('');
      const payload = {
        v: 2,
        appearance: lastAppearanceRaw || {},
        viewMode,
        countText: countEl.textContent || '',
        tagsHtml: tagsEl.innerHTML || '',
        cardsHtml,
        shownCount: initialCount,
        isVirt: list.length > VIRTUALIZE_AT,
        fingerprint: buildSnapshotFingerprint(
          list,
          tagged,
          hiddenCount,
          viewMode,
          Math.max(0, (DATA.items || []).length - hiddenCount)
        )
      };
      try {
        localStorage.setItem(NT_SNAPSHOT_KEY, JSON.stringify(payload));
      } catch (e) {
        /* 存储配额不足时静默跳过 */
      }
    }, 0);
  }

  function restoreInstantSnapshot() {
    const snap = readInstantSnapshot();
    if (!snap) return false;
    if (snap.appearance && snap.appearance.mode === 'disabled') {
      clearInstantSnapshot();
      return false;
    }
    if (snap.appearance) applyAppearance(snap.appearance);
    setView(snap.viewMode, { persist: false, rerender: false });
    const loading = $('#ntLoading');
    const empty = $('#ntEmpty');
    const grid = $('#ntGrid');
    const tagsEl = $('#ntTags');
    const countEl = $('#ntCount');
    if (!grid || !snap.cardsHtml) return false;
    if (loading) loading.classList.add('hidden');
    if (empty) empty.classList.add('hidden');
    if (countEl && snap.countText) countEl.textContent = snap.countText;
    if (tagsEl && snap.tagsHtml) tagsEl.innerHTML = snap.tagsHtml;
    grid.classList.toggle('is-list', viewMode === 'list');
    grid.classList.toggle('is-virt', Boolean(snap.isVirt));
    grid.innerHTML = snap.cardsHtml;
    shown = snap.shownCount || 0;
    snapshotActive = true;
    snapshotFingerprint = snap.fingerprint || '';
    snapshotShownCount = shown;
    return true;
  }

  function hexLuma(hex) {
    const h = String(hex || '').replace('#', '');
    if (!/^[0-9a-fA-F]{6}$/.test(h)) return 255; // 非法 → 当作亮色
    const n = parseInt(h, 16);
    const r = (n >> 16) & 255,
      g = (n >> 8) & 255,
      b = n & 255;
    return 0.299 * r + 0.587 * g + 0.114 * b;
  }

  function resolveDisabledRedirectUrl(rawUrl) {
    const raw = String(rawUrl || '').trim();
    if (!raw) return 'chrome://new-tab-page/';
    if (/^about:blank$/i.test(raw)) return 'about:blank';
    if (/^chrome:\/\/new-tab-page\/?$/i.test(raw)) return 'chrome://new-tab-page/';
    try {
      return window.BM.normalizeHttpUrl(raw).href;
    } catch (e) {
      return 'chrome://new-tab-page/';
    }
  }

  // 应用外观：注入 --nt-maxw 与主题标记；theme='auto' 时还原为系统（移除覆盖）
  // 若 mode === 'disabled' 且发起跳转则返回 true，供 init 跳过后续书签扫描。
  function applyAppearance(raw) {
    raw = raw && typeof raw === 'object' ? raw : {};
    if (typeof snapshotActive !== 'undefined') lastAppearanceRaw = raw;
    const mode = raw.mode || 'full';
    if (mode === 'disabled') {
      if (typeof clearInstantSnapshot === 'function') clearInstantSnapshot();
      const target = resolveDisabledRedirectUrl(raw.redirectUrl);
      if (
        target.startsWith('chrome://') &&
        chrome.tabs &&
        typeof chrome.tabs.update === 'function'
      ) {
        try {
          const task = chrome.tabs.update({ url: target });
          if (task && typeof task.catch === 'function') {
            task.catch(() => {
              try {
                window.location.replace(target);
              } catch (e2) {
                /* ignore */
              }
            });
          }
          return true;
        } catch (e) {
          /* fallback to location.replace */
        }
      }
      try {
        window.location.replace(target);
        return true;
      } catch (e) {
        /* ignore */
      }
    }
    if (document.body) {
      document.body.classList.toggle('nt-minimal-mode', mode === 'minimal');
      document.body.classList.toggle('nt-rails-disabled', raw.rails === false);
    }
    const width = NT_WIDTHS.indexOf(raw.width) >= 0 ? raw.width : '1080';
    const root = document.documentElement;

    // 1) 内容区宽度
    root.style.setProperty('--nt-maxw', width === 'auto' ? 'none' : width + 'px');
    if (typeof scheduleRailsLayout === 'function') scheduleRailsLayout();

    // 2) 主题、特效与自定义壁纸：优先交由统一主题引擎 BMThemes 处理，缺失时走内置降级
    if (window.BMThemes && typeof window.BMThemes.apply === 'function') {
      window.BMThemes.apply(raw, {
        page: 'newtab',
        root,
        doc: document,
        wallpaperDataUrl: typeof currentWallpaperDataUrl === 'string' ? currentWallpaperDataUrl : ''
      });
      if (typeof syncThemeQuickMenu === 'function') syncThemeQuickMenu();
      return false;
    }

    const theme = ['auto', 'light', 'dark', 'custom'].indexOf(raw.theme) >= 0 ? raw.theme : 'auto';
    const bg = /^#[0-9a-fA-F]{6}$/.test(String(raw.bg || ''))
      ? String(raw.bg).toLowerCase()
      : NT_DEFAULT_BG;

    root.removeAttribute('data-nt-theme');
    root.style.removeProperty('--bg');
    if (theme === 'auto') return false; // 交给 @media (prefers-color-scheme)

    if (theme === 'custom') {
      root.style.setProperty('--bg', bg);
      root.setAttribute('data-nt-theme', hexLuma(bg) < 128 ? 'dark' : 'light');
    } else {
      root.setAttribute('data-nt-theme', theme);
    }
    return false;
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeHttpUrl(rawUrl) {
    try {
      return window.BM.normalizeHttpUrl(rawUrl).href;
    } catch (e) {
      return '';
    }
  }

  function faviconUrl(rawUrl) {
    const href = safeHttpUrl(rawUrl);
    if (!href) return '';
    return (
      chrome.runtime.getURL('/_favicon/') + '?pageUrl=' + encodeURIComponent(href) + '&size=64'
    );
  }

  function copyBookmarkUrl(rawUrl) {
    if (!safeHttpUrl(rawUrl)) return Promise.reject(new Error('无效书签链接'));
    if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
      return Promise.reject(new Error('当前环境不支持复制'));
    }
    return navigator.clipboard.writeText(rawUrl);
  }

  function showCopyState(button, copied) {
    const label = copied ? '已复制链接' : '复制失败';
    // 提示统一走 data-tip（由 js/ui.js 的 tooltip 呈现），不再使用原生 title
    button.setAttribute('data-tip', label);
    button.setAttribute('aria-label', label);
    button.classList.toggle('is-copied', copied);
    button.classList.toggle('is-copy-error', !copied);
    window.setTimeout(() => {
      button.setAttribute('data-tip', '复制链接');
      button.setAttribute('aria-label', '复制链接');
      button.classList.remove('is-copied', 'is-copy-error');
    }, 1600);
  }

  function suppressHoverAfterOpen(card) {
    if (!card || !card.hasAttribute('href')) return;
    const wrap = card.closest('.nt-card-wrap');
    if (!wrap) return;
    // 鼠标点击后链接仍会保留焦点；返回新标签页时应避免焦点重新展开抽屉。
    if (typeof card.blur === 'function') card.blur();
    wrap.classList.add('nt-card-opening');
    wrap.addEventListener(
      'mouseleave',
      () => {
        wrap.classList.remove('nt-card-opening');
      },
      { once: true }
    );
  }

  // 过滤 + 排序（最近添加在前）。
  // 搜索语法：
  //   - 普通词："空格分词 AND"，每词都得在 hay (title/url/host/tags) 里出现
  //   - #标签前缀：开头一个 #xxx 表示精确匹配某个标签名（可与后续文本词 AND）
  // folderId 为文件夹筛选（含全部后代文件夹），与搜索/标签筛选是 AND 关系
  function filtered(folderId) {
    const trimmed = search.trim().toLowerCase();
    // 解析 #标签前缀
    let tagTerm = '';
    let textTerms = [];
    if (trimmed.startsWith('#')) {
      const sp = trimmed.split(/\s+/);
      tagTerm = (sp[0] || '').slice(1);
      textTerms = sp.slice(1);
    } else {
      textTerms = trimmed.split(/\s+/).filter(Boolean);
    }
    const hasSearchTerm = Boolean(tagTerm || textTerms.length);

    let folderIds = null;
    if (folderId) {
      const byId = (DATA.folderTree && DATA.folderTree.folderById) || new Map();
      folderIds = new Set([String(folderId)]);
      const pending = [String(folderId)];
      while (pending.length) {
        const node = byId.get(pending.pop());
        if (!node) continue;
        for (const child of node.childFolders || []) {
          if (child && !folderIds.has(String(child.id))) {
            folderIds.add(String(child.id));
            pending.push(String(child.id));
          }
        }
      }
    }

    const useSortedCache = typeof sortedItemsCache !== 'undefined';
    let source = DATA.items || [];
    if (useSortedCache) {
      if (sortedItemsRef !== source) {
        sortedItemsRef = source;
        sortedItemsCache = [...source].sort((a, b) => (b.dateAdded || 0) - (a.dateAdded || 0));
      }
      source = sortedItemsCache;
    }

    const result = [];
    for (let i = 0; i < source.length; i++) {
      const it = source[i];
      // 隐私隐藏：新标签页在任何视图与搜索条件下都不展示已隐藏书签
      if (it.hidden) continue;
      if (activeTag && !(it.tags || []).includes(activeTag)) continue;
      if (folderIds && !folderIds.has(String(it.parentId))) continue;
      if (hasSearchTerm) {
        if (tagTerm) {
          if (!(it.tags || []).some(t => String(t).toLowerCase() === tagTerm)) continue;
        }
        if (textTerms.length) {
          let hay = typeof it.searchHay === 'string' ? it.searchHay : '';
          if (!hay) {
            const pinyinStr =
              it.pinyin !== undefined
                ? it.pinyin
                : (it.pinyin =
                    typeof BMPinyin !== 'undefined' && BMPinyin.toPinyinKeywords
                      ? BMPinyin.toPinyinKeywords(it.title || '').join(' ')
                      : '');
            hay = (
              (it.title || '') +
              ' ' +
              (it.url || '') +
              ' ' +
              (it.host || '') +
              ' ' +
              (it.tags || []).join(' ') +
              (pinyinStr ? ' ' + pinyinStr : '')
            ).toLowerCase();
            it.searchHay = hay;
          }
          let allMatch = true;
          for (let j = 0; j < textTerms.length; j++) {
            if (!hay.includes(textTerms[j])) {
              allMatch = false;
              break;
            }
          }
          if (!allMatch) continue;
        }
      }
      result.push(it);
    }
    // 搜索结果按常用度优先排序（使用次数降序 → 最近使用时间降序 → 添加时间降序），
    // 非搜索浏览视图保持原有按最近添加降序。
    if (hasSearchTerm) {
      return result.sort((a, b) => {
        const countDiff = (b.useCount || 0) - (a.useCount || 0);
        if (countDiff !== 0) return countDiff;
        const lastA = Math.max(a.lastUsed || 0, a.dateLastUsed || 0);
        const lastB = Math.max(b.lastUsed || 0, b.dateLastUsed || 0);
        if (lastB !== lastA) return lastB - lastA;
        return (b.dateAdded || 0) - (a.dateAdded || 0);
      });
    }
    return useSortedCache ? result : result.sort((a, b) => (b.dateAdded || 0) - (a.dateAdded || 0));
  }

  function renderTags() {
    const stats = DATA.tagStats || {};
    const pool = new Set(window.BM.getFixedTags() || []);
    // 标签条只显示固定池内的标签（收敛；散落标签不展示）
    const entries = Object.entries(stats)
      .filter(([t]) => pool.has(t))
      .sort((a, b) => b[1] - a[1]);
    const chip = (t, n, active) =>
      `<button class="nt-tag${active ? ' active' : ''}" data-tag="${esc(t)}" aria-pressed="${active ? 'true' : 'false'}">${t ? '#' + esc(t) : '全部'} <span class="cnt">${n}</span></button>`;
    // 「全部」与其它标签 chip 同口径（排除隐藏），新标签页不暴露已隐藏计数入口
    const hiddenCount = (DATA.tagView && DATA.tagView.hiddenItemCount) || 0;
    const visibleTotal = Math.max(0, DATA.items.length - hiddenCount);
    $('#ntTags').innerHTML =
      chip('', visibleTotal, !activeTag) +
      entries.map(([t, n]) => chip(t, n, activeTag === t)).join('');
  }

  function cardHtml(it) {
    const href = it._safeHref !== undefined ? it._safeHref : (it._safeHref = safeHttpUrl(it.url));
    const favicon = !href
      ? ''
      : it._favUrl !== undefined
        ? it._favUrl
        : (it._favUrl = faviconUrl(href));
    const initial = esc((it.host || it.title || '?').trim().charAt(0).toUpperCase() || '?');
    // favicon 兜底底色：域名哈希出稳定色相，父元素以 CSS 变量传递（.nt-fav-fallback 不新增属性）
    let hue = it._hue;
    if (hue === undefined) {
      const seed = String(it.host || it.url || it.title || '');
      hue = 0;
      for (let i = 0; i < seed.length; i += 1) hue = (hue * 31 + seed.charCodeAt(i)) % 360;
      it._hue = hue;
    }
    const tagList = it.tags || [];
    // 卡片高度自适应，标签全部展开（不折叠成「+N」）；列表视图列宽固定，仍保留 2 + 余数
    const chips = tagList.map(t => `<span class="nt-tag-chip">#${esc(t)}</span>`).join('');
    const hiddenBadge = it.hidden ? '<span class="nt-card-hidden">已隐藏</span>' : '';
    // 按钮只留空容器，内容等指针/键盘真正碰到这张卡片时再注入（见 ensureActions）：
    // 每张卡片 4 个按钮 = 12 个节点（含外链雪碧图的 <use>），200 张就是 2400 个常驻节点，
    // 是滚动发涩的主要来源之一。容器是 absolute 定位，注入不会引起重排。
    const actions = `<div class="nt-actions" data-id="${esc(it.id)}"></div>`;
    return `<div class="nt-card-wrap" id="nt-card-${esc(it.id)}" data-nt-id="${esc(it.id)}" role="option" aria-selected="false">
      <a class="nt-card"${href ? ` href="${esc(href)}" target="_blank" rel="noopener"` : ' aria-disabled="true"'} data-tip="${esc(it.title)}">
        <span class="nt-fav" aria-hidden="true" style="--fav-hue: ${hue}">
          <span class="nt-fav-fallback">${initial}</span>
          ${favicon ? `<img class="nt-fav-img" src="${esc(favicon)}" alt="" loading="lazy" decoding="async" />` : ''}
        </span>
        <div class="nt-card-body">
          <div class="nt-card-title">${esc(it.title)}</div>
          <div class="nt-card-host">${esc(it.host || '')}</div>
          <div class="nt-card-tags">${hiddenBadge}${chips || '<span class="nt-card-untagged">未打标</span>'}</div>
        </div>
      </a>${actions}
    </div>`;
  }

  // 紧凑列表行：单行承载 标题 / 站点 / 目录 / 标签 四列，列宽固定保证跨行对齐，
  // 行高 28px（卡片 112px）；「找书签」的信息密度是列表视图存在的理由。
  function rowHtml(it) {
    const href = it._safeHref !== undefined ? it._safeHref : (it._safeHref = safeHttpUrl(it.url));
    const favicon = !href
      ? ''
      : it._favUrl !== undefined
        ? it._favUrl
        : (it._favUrl = faviconUrl(href));
    const initial = esc((it.host || it.title || '?').trim().charAt(0).toUpperCase() || '?');
    let hue = it._hue;
    if (hue === undefined) {
      const seed = String(it.host || it.url || it.title || '');
      hue = 0;
      for (let i = 0; i < seed.length; i += 1) hue = (hue * 31 + seed.charCodeAt(i)) % 360;
      it._hue = hue;
    }
    const tagList = it.tags || [];
    // 列表列宽固定，标签最多 2 个 + 余数，避免撑破列宽导致跨行错位
    const chips =
      tagList
        .slice(0, 2)
        .map(t => `<span class="nt-tag-chip">#${esc(t)}</span>`)
        .join('') +
      (tagList.length > 2 ? `<span class="nt-tag-chip more">+${tagList.length - 2}</span>` : '');
    const tagsHtml = chips || '<span class="nt-row-untagged">未打标</span>';
    // 目录取路径末两级，并去掉首段（书签栏/其他书签这类根容器对每一行都相同）：
    // 卡片给不出这个信息，用来区分「同名不同夹」的重复书签。
    const rel = (it.path || []).slice(1);
    const folder = (rel.length ? rel : it.path || []).slice(-2).join(' / ');
    // 按钮只留空容器，内容等指针/键盘真正碰到这张卡片时再注入（见 ensureActions）：
    // 每张卡片 4 个按钮 = 12 个节点（含外链雪碧图的 <use>），200 张就是 2400 个常驻节点，
    // 是滚动发涩的主要来源之一。容器是 absolute 定位，注入不会引起重排。
    const actions = `<div class="nt-actions" data-id="${esc(it.id)}"></div>`;
    return `<div class="nt-card-wrap nt-row" id="nt-card-${esc(it.id)}" data-nt-id="${esc(it.id)}" role="option" aria-selected="false">
      <a class="nt-row-link"${href ? ` href="${esc(href)}" target="_blank" rel="noopener"` : ' aria-disabled="true"'} data-tip="${esc(it.title)}">
        <span class="nt-fav" aria-hidden="true" style="--fav-hue: ${hue}">
          <span class="nt-fav-fallback">${initial}</span>
          ${favicon ? `<img class="nt-fav-img" src="${esc(favicon)}" alt="" loading="lazy" decoding="async" />` : ''}
        </span>
        <span class="nt-row-title">${esc(it.title)}</span>
        <span class="nt-row-meta">
          <span class="nt-row-host">${esc(it.host || '')}</span>
          <span class="nt-row-folder" data-tip="${esc((it.path || []).join(' / '))}">${esc(folder)}</span>
          <span class="nt-row-tags">${tagsHtml}${it.hidden ? '<span class="nt-row-hidden">已隐藏</span>' : ''}</span>
        </span>
      </a>${actions}
    </div>`;
  }

  // 图标统一引用外链雪碧图 icons/sprite.svg（单一来源，页面不内嵌 symbol）
  function ICON(name) {
    const ids = {
      eye: 'i-eye',
      eyeOff: 'i-eye-off',
      copy: 'i-copy',
      edit: 'i-edit',
      trash: 'i-trash',
      save: 'i-save',
      close: 'i-x',
      sparkles: 'i-sparkles',
      list: 'i-list',
      grid: 'i-grid',
      folder: 'i-folder',
      search: 'i-search',
      globe: 'i-globe',
      alert: 'i-alert',
      chevronDown: 'i-chevron-down',
      external: 'i-external',
      check: 'i-check'
    };
    const id = ids[name];
    if (!id) return '';
    return `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="icons/sprite.svg#${id}"/></svg>`;
  }

  // 卡片操作按钮的 HTML。按需注入，见 ensureActions。
  function actionButtonsHtml(it) {
    const hiddenLabel = it.hidden ? '取消隐藏' : '隐藏';
    // 隐藏按网址生效：同址的其它书签会一起从日常视图消失，tip 里说清楚免得以为丢书签
    const hiddenTip = it.hidden ? '取消隐藏' : '隐藏（同网址的书签会一起隐藏，可在管理面板找回）';
    return `
        <button type="button" class="nt-action" data-nt-act="copy" data-tip="复制链接" aria-label="复制链接">${ICON('copy')}</button>
        <button type="button" class="nt-action" data-nt-act="toggle-hidden" data-tip="${hiddenTip}" aria-label="${hiddenLabel}">${it.hidden ? ICON('eyeOff') : ICON('eye')}</button>
        <button type="button" class="nt-action" data-nt-act="edit" data-tip="编辑" aria-label="编辑">${ICON('edit')}</button>
        <button type="button" class="nt-action danger" data-nt-act="delete" data-tip="删除（30 天内可恢复）" aria-label="删除">${ICON('trash')}</button>`;
  }

  function getItemById(id) {
    if (!DATA || id == null) return null;
    const key = String(id);
    if (DATA.itemById && typeof DATA.itemById.get === 'function') {
      const hit = DATA.itemById.get(key) || DATA.itemById.get(id);
      if (hit) return hit;
    }
    return (DATA.items || []).find(entry => String(entry.id) === key) || null;
  }

  // 首次触碰某张卡片时才把操作按钮写进 DOM；已注入过的直接返回。
  function ensureActions(wrap) {
    if (!wrap || wrap.dataset.actionsReady === '1') return;
    const box = wrap.querySelector('.nt-actions');
    if (!box) return;
    const it = getItemById(wrap.dataset.ntId);
    if (!it) return;
    box.innerHTML = actionButtonsHtml(it);
    wrap.dataset.actionsReady = '1';
  }

  function render() {
    // DATA 就绪前（首次 analyze 进行中）直接返回：打开新标签页后用户可以立刻在搜索框打字，
    // 输入会触发 render（input 事件防抖），此时 DATA 仍为 null；analyze 完成后 init() 会再渲染一次
    if (!DATA) return;
    const filtering = hasActiveFilters();
    const list = filtered(activeFolder);
    const hiddenCount = (DATA.tagView && DATA.tagView.hiddenItemCount) || 0;
    const visibleTotal = Math.max(0, (DATA.items || []).length - hiddenCount);
    const tagged =
      DATA.tagView && typeof DATA.tagView.visibleTaggedItemCount === 'number'
        ? DATA.tagView.visibleTaggedItemCount
        : (DATA.items || []).filter(i => !i.hidden && (i.tags || []).length).length;
    const currentFingerprint = !filtering
      ? buildSnapshotFingerprint(list, tagged, hiddenCount, viewMode, visibleTotal)
      : '';
    const keepInstantSnapshot =
      snapshotActive && !filtering && currentFingerprint === snapshotFingerprint;
    snapshotActive = false;

    if (keepInstantSnapshot) {
      renderedTagsDataRef = DATA;
      renderedTagsActiveRef = activeTag;
    } else if (renderedTagsDataRef !== DATA || renderedTagsActiveRef !== activeTag) {
      renderedTagsDataRef = DATA;
      renderedTagsActiveRef = activeTag;
      renderTags();
    }
    if (renderedFoldersDataRef !== DATA || renderedFoldersActiveRef !== activeFolder) {
      renderedFoldersDataRef = DATA;
      renderedFoldersActiveRef = activeFolder;
      renderFolders();
    }
    scheduleRenderRails();

    const grid = $('#ntGrid');
    const empty = $('#ntEmpty');
    const loading = $('#ntLoading');
    if (loading) loading.classList.add('hidden');
    const isList = viewMode === 'list';
    grid.classList.toggle('is-list', isList);
    // >200 条时启用 content-visibility（零依赖虚拟化，Chrome 原生支持）
    grid.classList.toggle('is-virt', list.length > VIRTUALIZE_AT);
    // 搜索/标签/文件夹筛选时在搜索框内实时显示结果数与「清除筛选」入口（吸顶区始终可见）
    const resultCount = $('#ntResultCount');
    if (resultCount) {
      resultCount.classList.toggle('hidden', !filtering);
      resultCount.textContent = filtering ? list.length + ' 个结果' : '';
    }
    // 「清除筛选」与「清空搜索」互斥显示：clearAllFilters 已经把搜索词一并清掉，
    // 两者同时出现会在搜索框右侧并排两个叉，看着重复。
    // 有标签/文件夹筛选时统一交给「清除筛选」（它清得更全），只有搜索词时才单独给「清空搜索」。
    const scopedFiltering = Boolean(activeTag || activeFolder);
    const filterClear = $('#ntFilterClear');
    if (filterClear) filterClear.classList.toggle('hidden', !scopedFiltering);
    const searchClear = $('#ntClear');
    if (searchClear) searchClear.classList.toggle('hidden', !search || scopedFiltering);
    $('#ntCount').textContent = visibleTotal + ' 个书签 · ' + tagged + ' 已打标';
    if (!list.length) {
      grid.innerHTML = '';
      shown = 0;
      updateMore([]);
      kbIndex = -1;
      grid.removeAttribute('aria-activedescendant');
      empty.classList.remove('hidden');
      const emptyTitle = $('#ntEmptyTitle');
      const emptyDesc = $('#ntEmptyDesc');
      if (emptyTitle) emptyTitle.textContent = '没有匹配的书签';
      if (emptyDesc)
        emptyDesc.textContent = activeFolder
          ? '当前文件夹下没有符合筛选条件的书签，换个文件夹或清空筛选条件'
          : '换个关键词，或清空筛选条件';
      if (!filtering) clearInstantSnapshot();
      return;
    }
    empty.classList.add('hidden');
    if (keepInstantSnapshot) {
      // 首屏快照与真实数据一致：保留已绘制卡片与图标，避免二次 innerHTML 引起的闪屏
      shown = Math.min(snapshotShownCount || FIRST_PAINT_COUNT, list.length);
      syncKbHighlight();
      updateMore(list);
      return;
    }
    shown = Math.min(FIRST_PAINT_COUNT, list.length);
    const cardsHtml = list.slice(0, shown).map(itemHtml).join('');
    grid.innerHTML = cardsHtml;
    syncKbHighlight();
    updateMore(list);
    if (!filtering) scheduleSaveSnapshot(list, tagged, hiddenCount, cardsHtml);
  }

  function renderPreservingScroll() {
    const y = typeof window !== 'undefined' ? window.scrollY : 0;
    render();
    if (y > 0 && typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
      window.scrollTo(0, y);
    }
  }

  // 是否存在任一筛选条件（搜索词 / 标签 / 文件夹）
  function hasActiveFilters() {
    return Boolean(search.trim() || activeTag || activeFolder);
  }

  // 一键清除全部筛选条件（搜索词 + 标签 + 文件夹），回到完整列表
  function clearAllFilters() {
    const had = hasActiveFilters();
    search = '';
    activeTag = '';
    activeFolder = '';
    searchInput.value = '';
    render();
    if (had) {
      try {
        searchInput.focus({ preventScroll: true });
      } catch (e) {
        searchInput.focus();
      }
    }
  }

  // 当前视图下的单条渲染（卡片 / 紧凑列表行）
  function itemHtml(it) {
    return viewMode === 'list' ? rowHtml(it) : cardHtml(it);
  }

  // 文件夹筛选弹窗：用 analyzer 的 folderTree 填充（含后代缩进与计数）
  let folderSignature = '';
  let folderTreeRef = null;
  let folderRenderKey = '';
  function folderGuideHtml(ancestors, isLast) {
    if (!ancestors.length) return '';
    const parentHasNext = ancestors[ancestors.length - 1] === true;
    return (
      ancestors
        .slice(0, -1)
        .map(hasNext => `<i class="nt-folder-guide${hasNext ? ' has-line' : ''}"></i>`)
        .join('') +
      `<i class="nt-folder-guide is-branch${isLast && !parentHasNext ? ' is-last' : ''}"></i>`
    );
  }
  function renderFolders() {
    const menu = $('#ntFolderMenu');
    if (!menu) return;
    const tree = (DATA && DATA.folderTree) || {};
    const roots = tree.roots || [];
    const byId = tree.folderById || new Map();
    if (activeFolder && !byId.has(String(activeFolder))) activeFolder = '';
    // 签名覆盖根节点、父级、标题、计数和子目录顺序：重命名、跨层移动或重排后不会显示旧结构。
    // 树对象未变时跳过全量拼接，避免每次输入防抖都做一次 O(n) 字符串拼接。
    if (tree !== folderTreeRef) {
      folderTreeRef = tree;
      const nodes = [];
      const visit = list => {
        for (const node of list) {
          nodes.push(
            node.id +
              '/' +
              node.parentId +
              '/' +
              node.title +
              '/' +
              node.totalCount +
              '/' +
              node.visibleCount +
              '/' +
              (node.childFolders || []).map(child => child.id).join('|')
          );
          visit(node.childFolders || []);
        }
      };
      visit(roots);
      folderSignature = roots.map(node => node.id).join('|') + ':' + nodes.join(',');
    }
    const renderKey = folderSignature + ':' + activeFolder;
    if (renderKey !== folderRenderKey) {
      folderRenderKey = renderKey;
      const hiddenCount = (DATA.tagView && DATA.tagView.hiddenItemCount) || 0;
      const visibleTotal = Math.max(0, (DATA.items || []).length - hiddenCount);
      const folderChoices = [
        { value: '', title: '全部文件夹', count: visibleTotal, depth: 0, guides: '' }
      ];
      const walk = (nodes, depth, ancestors) => {
        nodes.forEach((node, index) => {
          const isLast = index === nodes.length - 1;
          folderChoices.push({
            value: String(node.id),
            title: node.title,
            count: node.visibleCount,
            depth,
            guides: folderGuideHtml(ancestors, isLast)
          });
          walk(node.childFolders || [], depth + 1, depth ? ancestors.concat(!isLast) : [!isLast]);
        });
      };
      walk(roots, 0, []);
      menu.innerHTML = folderChoices
        .map(
          choice => `<div class="nt-folder-option${choice.value ? '' : ' is-all'}" role="option" tabindex="-1" data-value="${esc(choice.value)}" aria-selected="${
            String(choice.value) === String(activeFolder)
          }">
            <span class="nt-folder-option-guides" aria-hidden="true">${choice.guides}</span>
            <span class="nt-folder-option-icon" aria-hidden="true">${ICON('folder')}</span>
            <span class="nt-folder-option-label">${esc(choice.title)}</span>
            <span class="nt-folder-option-count">${choice.count}</span>
          </div>`
        )
        .join('');
    }
    const selectedNode = activeFolder ? byId.get(String(activeFolder)) : null;
    const summary = $('#ntFolderSummary');
    if (summary) {
      summary.textContent = selectedNode
        ? `当前目录：${selectedNode.title} · ${selectedNode.visibleCount} 个可见书签`
        : roots.length
          ? `${roots.length} 个顶级目录，可按目录及其子目录筛选`
          : '暂无可用文件夹';
    }
    const filterToggle = $('#ntFilterToggle');
    if (filterToggle) {
      const active = Boolean(selectedNode);
      filterToggle.classList.toggle('active', active);
      filterToggle.setAttribute('aria-pressed', String(active));
      filterToggle.setAttribute(
        'data-tip',
        active ? `当前文件夹：${selectedNode.title}` : '按文件夹筛选'
      );
    }
    const clearBtn = $('#ntFolderClear');
    if (clearBtn) clearBtn.disabled = !selectedNode;
  }

  // ---- 宽屏两侧边栏（方案 A：书签策展人）----
  // 左翼：粘性精简目录树 + 快捷键速查；右翼：尘封拾遗 + 近 12 周收藏热力图 + 书签健康轻指标
  const NT_RAIL_MIN_SPACE = 196; // 单侧最小可用留白（168px 侧栏 + 16px 内间距 + 12px 边缘余量）
  const NT_RAIL_GAP = 16;
  const NT_RAIL_OUTER_MARGIN = 12;
  const NT_HEATMAP_WEEKS = 12;
  const NT_MEMORY_MIN_AGE_MS = 90 * 24 * 60 * 60 * 1000;
  let railsVisible = false;
  let railsLayoutRaf = 0;
  let railsRenderTimer = 0;
  let railsInitializedExpanded = false;
  let railsLastStatsKey = '';
  let railsLastFolderKey = '';
  const expandedRailFolders = new Set();
  const seenMemoryIds = new Set();
  let currentMemoryId = '';

  function computeRailsVisibility() {
    const body = document.body;
    const left = $('#ntRailLeft');
    const right = $('#ntRailRight');
    const wrap = $('.nt-wrap');
    if (!body || !left || !right || !wrap) return false;
    const disabled =
      body.classList.contains('nt-minimal-mode') || body.classList.contains('nt-rails-disabled');
    if (disabled) {
      left.hidden = true;
      right.hidden = true;
      body.classList.remove('nt-rails-visible');
      railsVisible = false;
      return false;
    }
    const viewportW =
      (document.documentElement && document.documentElement.clientWidth) || window.innerWidth || 0;
    const rect = wrap.getBoundingClientRect ? wrap.getBoundingClientRect() : { width: 1080 };
    const wrapWidth = rect.width || 1080;
    // .nt-wrap 左右各有 24px padding，视觉内容宽比盒宽窄；用内缩后的宽度计算留白更贴合真实空白
    const sideSpace = (viewportW - wrapWidth) / 2 + 12;
    const show = sideSpace >= NT_RAIL_MIN_SPACE;
    if (show) {
      const railW = Math.min(
        232,
        Math.max(168, Math.floor(sideSpace - NT_RAIL_GAP - NT_RAIL_OUTER_MARGIN))
      );
      document.documentElement.style.setProperty(
        '--nt-wrap-actual-w',
        Math.max(0, Math.round(wrapWidth - 24)) + 'px'
      );
      document.documentElement.style.setProperty('--nt-rail-w', railW + 'px');
    }
    left.hidden = !show;
    right.hidden = !show;
    body.classList.toggle('nt-rails-visible', show);
    const becameVisible = show && !railsVisible;
    railsVisible = show;
    if (becameVisible) scheduleRenderRails();
    return show;
  }

  function scheduleRailsLayout() {
    if (typeof window === 'undefined') return;
    if (railsLayoutRaf) return;
    const raf = window.requestAnimationFrame || (fn => setTimeout(fn, 16));
    railsLayoutRaf = raf(() => {
      railsLayoutRaf = 0;
      computeRailsVisibility();
    });
  }

  function scheduleRenderRails() {
    if (!DATA || !railsVisible) return;
    if (railsRenderTimer) clearTimeout(railsRenderTimer);
    railsRenderTimer = setTimeout(() => {
      railsRenderTimer = 0;
      if (!DATA || !railsVisible) return;
      renderRailFolders();
      renderRailShortcuts();
      renderRailMemory(false);
      const statsKey = railsStatsKey();
      renderRailHeatmap(statsKey);
      renderRailHealth(statsKey);
    }, 0);
  }

  function ensureActiveFolderExpanded(byId, targetId) {
    if (!targetId || !byId) return;
    let cur = byId.get(String(targetId));
    while (cur && cur.parentId) {
      const parent = byId.get(String(cur.parentId));
      if (!parent) break;
      expandedRailFolders.add(String(parent.id));
      cur = parent;
    }
  }

  function renderRailFolders() {
    const container = $('#ntRailFolders');
    if (!container || !DATA) return;
    const tree = DATA.folderTree || {};
    const roots = tree.roots || [];
    const byId = tree.folderById || new Map();
    if (!railsInitializedExpanded && roots.length) {
      // 默认展开有内容的顶级系统容器（如书签栏），深层目录按需点击展开
      roots.forEach(node => {
        if ((node.childFolders || []).length && node.visibleCount > 0) {
          expandedRailFolders.add(String(node.id));
        }
      });
      railsInitializedExpanded = true;
    }
    ensureActiveFolderExpanded(byId, activeFolder);

    const hiddenCount = (DATA.tagView && DATA.tagView.hiddenItemCount) || 0;
    const visibleTotal = Math.max(0, (DATA.items || []).length - hiddenCount);
    const expandedKey = Array.from(expandedRailFolders).sort().join(',');
    const key = folderSignature + '|' + visibleTotal + '|' + activeFolder + '|' + expandedKey;
    if (key === railsLastFolderKey) return;
    railsLastFolderKey = key;

    const countEl = $('#ntRailFolderCount');
    if (countEl) countEl.textContent = tree.totalFolders ? String(tree.totalFolders) : '';

    const rows = [
      `<div class="nt-rf-row${!activeFolder ? ' active' : ''}" role="treeitem" aria-selected="${!activeFolder}">
        <span class="nt-rf-spacer" aria-hidden="true"></span>
        <button type="button" class="nt-rf-btn" data-rf-select="">
          <span class="nt-rf-label">全部书签</span>
          <span class="nt-rf-cnt">${visibleTotal}</span>
        </button>
      </div>`
    ];

    const walk = (nodes, depth) => {
      for (const node of nodes) {
        const id = String(node.id);
        const children = node.childFolders || [];
        const hasChildren = children.length > 0;
        const expanded = hasChildren && expandedRailFolders.has(id);
        const isActive = String(activeFolder) === id;
        const indent = Math.min(depth, 4) * 12;
        const toggleHtml = hasChildren
          ? `<button type="button" class="nt-rf-toggle${expanded ? ' is-open' : ''}" data-rf-toggle="${esc(id)}" aria-label="${expanded ? '折叠' : '展开'} ${esc(node.title)}" aria-expanded="${expanded}">${ICON('chevronDown')}</button>`
          : '<span class="nt-rf-spacer" aria-hidden="true"></span>';
        rows.push(
          `<div class="nt-rf-row${isActive ? ' active' : ''}" role="treeitem" aria-selected="${isActive}"${hasChildren ? ` aria-expanded="${expanded}"` : ''} style="padding-left:${indent}px">
            ${toggleHtml}
            <button type="button" class="nt-rf-btn" data-rf-select="${esc(id)}" data-tip="${esc(node.title)}">
              <span class="nt-rf-label">${esc(node.title)}</span>
              <span class="nt-rf-cnt">${node.visibleCount}</span>
            </button>
          </div>`
        );
        if (expanded) walk(children, depth + 1);
      }
    };
    walk(roots, 0);
    container.innerHTML = rows.join('');
  }

  let shortcutsRendered = false;
  function renderRailShortcuts() {
    if (shortcutsRendered) return;
    const el = $('#ntRailShortcuts');
    if (!el) return;
    const items = [
      ['Tab', '聚焦搜索'],
      ['Enter', '打开首条'],
      ['Enter×2', '网页搜索'],
      ['#标签', '标签筛选'],
      ['J / K', '移动选中'],
      ['Esc', '清除筛选']
    ];
    el.innerHTML = items
      .map(
        ([k, desc]) =>
          `<div class="nt-rail-kbd-row"><span class="nt-rail-kbd-desc">${desc}</span><kbd class="nt-rail-kbd">${esc(k)}</kbd></div>`
      )
      .join('');
    shortcutsRendered = true;
  }

  function formatMemoryAge(dateAdded, now) {
    if (!dateAdded || dateAdded <= 0) return '随机回顾';
    const d = new Date(dateAdded);
    const diffMs = Math.max(0, now.getTime() - dateAdded);
    const days = Math.floor(diffMs / (24 * 60 * 60 * 1000));
    if (
      d.getFullYear() < now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate()
    ) {
      return now.getFullYear() - d.getFullYear() + ' 年前的今天';
    }
    if (days >= 365) return Math.floor(days / 365) + ' 年前收藏';
    if (days >= 30) return Math.floor(days / 30) + ' 个月前收藏';
    return '随机回顾';
  }

  function pickMemoryItem(forceNext) {
    const visible = ((DATA && DATA.items) || []).filter(it => it && !it.hidden);
    if (!visible.length) {
      currentMemoryId = '';
      return null;
    }
    if (!forceNext && currentMemoryId) {
      const existing = visible.find(it => String(it.id) === currentMemoryId);
      if (existing) return existing;
    }
    const now = new Date();
    const nowMs = now.getTime();
    const onThisDay = visible.filter(it => {
      if (!it.dateAdded) return false;
      const d = new Date(it.dateAdded);
      return (
        d.getFullYear() < now.getFullYear() &&
        d.getMonth() === now.getMonth() &&
        d.getDate() === now.getDate()
      );
    });
    const oldPool = visible.filter(
      it => it.dateAdded && nowMs - it.dateAdded >= NT_MEMORY_MIN_AGE_MS
    );
    const pool = onThisDay.length ? onThisDay : oldPool.length ? oldPool : visible;
    let candidates = pool.filter(it => !seenMemoryIds.has(String(it.id)));
    if (!candidates.length) {
      seenMemoryIds.clear();
      candidates = pool.filter(it => String(it.id) !== currentMemoryId);
      if (!candidates.length) candidates = pool;
    }
    const picked = candidates[Math.floor(Math.random() * candidates.length)];
    currentMemoryId = picked ? String(picked.id) : '';
    if (currentMemoryId) seenMemoryIds.add(currentMemoryId);
    return picked || null;
  }

  function renderRailMemory(forceNext) {
    const box = $('#ntRailMemory');
    const nextBtn = $('#ntRailMemoryNext');
    if (!box || !DATA) return;
    const it = pickMemoryItem(forceNext);
    if (!it) {
      if (nextBtn) nextBtn.disabled = true;
      box.innerHTML = '<div class="nt-rail-empty">还没有可回顾的书签</div>';
      return;
    }
    if (nextBtn) nextBtn.disabled = false;
    const now = new Date();
    const badge = formatMemoryAge(it.dateAdded, now);
    const href = it._safeHref !== undefined ? it._safeHref : (it._safeHref = safeHttpUrl(it.url));
    const favicon = !href
      ? ''
      : it._favUrl !== undefined
        ? it._favUrl
        : (it._favUrl = faviconUrl(href));
    const initial = esc((it.host || it.title || '?').trim().charAt(0).toUpperCase() || '?');
    const isAnniversary = badge.endsWith('前的今天');
    box.innerHTML = `
      <div class="nt-mem-card" data-mem-id="${esc(it.id)}">
        <div class="nt-mem-badge${isAnniversary ? ' is-today' : ''}">${esc(badge)}</div>
        <a class="nt-mem-link"${href ? ` href="${esc(href)}" target="_blank" rel="noopener"` : ' aria-disabled="true"'} data-tip="${esc(it.title)}">
          <span class="nt-mem-fav" aria-hidden="true">
            <span class="nt-fav-fallback">${initial}</span>
            ${favicon ? `<img class="nt-fav-img" src="${esc(favicon)}" alt="" loading="lazy" decoding="async" />` : ''}
          </span>
          <span class="nt-mem-info">
            <span class="nt-mem-title">${esc(it.title)}</span>
            <span class="nt-mem-host">${esc(it.host || '')}</span>
          </span>
        </a>
        <div class="nt-mem-acts">
          ${href ? `<a class="nt-mem-act" href="${esc(href)}" target="_blank" rel="noopener">${ICON('external')}<span>打开</span></a>` : ''}
          <button type="button" class="nt-mem-act danger" data-mem-act="delete" data-tip="移入回收站（30 天内可恢复）">${ICON('trash')}<span>清理</span></button>
        </div>
      </div>`;
  }

  function formatDayKey(d) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function railsStatsKey() {
    if (!DATA) return '';
    const tv = DATA.tagView || {};
    const items = DATA.items || [];
    const emptyLen = Array.isArray(DATA.emptyFolders) ? DATA.emptyFolders.length : 0;
    return `${items.length}|${tv.hiddenItemCount || 0}|${tv.visibleTaggedItemCount || 0}|${emptyLen}`;
  }

  function renderRailHeatmap(statsKey) {
    if (railsLastStatsKey === statsKey) return;
    const grid = $('#ntRailHeatmap');
    const totalEl = $('#ntRailHeatTotal');
    if (!grid || !DATA) return;
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    // 计算近 12 周起点（对齐到周一）
    const dayOfWeek = (today.getDay() + 6) % 7; // 周一 = 0 ... 周日 = 6
    const start = new Date(today);
    start.setDate(today.getDate() - dayOfWeek - (NT_HEATMAP_WEEKS - 1) * 7);
    const startMs = start.getTime();
    const counts = new Map();
    let total = 0;
    for (const it of DATA.items || []) {
      if (!it || it.hidden) continue;
      const ts = it.dateAdded;
      if (!ts || ts < startMs) continue;
      const key = formatDayKey(new Date(ts));
      counts.set(key, (counts.get(key) || 0) + 1);
      total += 1;
    }
    if (totalEl) totalEl.textContent = total ? `近 12 周 +${total}` : '近 12 周';

    const cells = [];
    const totalDays = NT_HEATMAP_WEEKS * 7;
    const cursor = new Date(start);
    const todayMs = today.getTime();
    for (let i = 0; i < totalDays; i++) {
      const isFuture = cursor.getTime() > todayMs;
      if (isFuture) {
        cells.push('<span class="nt-hm-cell is-future" aria-hidden="true"></span>');
      } else {
        const key = formatDayKey(cursor);
        const n = counts.get(key) || 0;
        const lv = n === 0 ? 0 : n === 1 ? 1 : n <= 3 ? 2 : n <= 6 ? 3 : 4;
        cells.push(
          `<span class="nt-hm-cell lv-${lv}" data-tip="${key} · ${n ? '新增 ' + n + ' 条' : '无新增'}"></span>`
        );
      }
      cursor.setDate(cursor.getDate() + 1);
    }
    grid.innerHTML = cells.join('');
  }

  function renderRailHealth(statsKey) {
    if (railsLastStatsKey === statsKey) return;
    railsLastStatsKey = statsKey;
    const box = $('#ntRailHealth');
    if (!box || !DATA) return;
    const tv = DATA.tagView || {};
    const hiddenCount = tv.hiddenItemCount || 0;
    const visibleTotal = Math.max(0, (DATA.items || []).length - hiddenCount);
    const visibleTagged =
      typeof tv.visibleTaggedItemCount === 'number'
        ? tv.visibleTaggedItemCount
        : (DATA.items || []).filter(i => !i.hidden && (i.tags || []).length).length;
    const untagged = Math.max(0, visibleTotal - visibleTagged);
    let duplicateGroups = 0;
    if (DATA.itemsByUrl && typeof DATA.itemsByUrl.forEach === 'function') {
      DATA.itemsByUrl.forEach(group => {
        if (!group || group.length < 2) return;
        let visibleInGroup = 0;
        for (let i = 0; i < group.length; i++) {
          if (!group[i].hidden) visibleInGroup++;
        }
        if (visibleInGroup > 1) duplicateGroups++;
      });
    } else if (Array.isArray(DATA.exactDuplicates)) {
      duplicateGroups = DATA.exactDuplicates.length;
    }
    const emptyFolders = Array.isArray(DATA.emptyFolders) ? DATA.emptyFolders.length : 0;

    if (!untagged && !duplicateGroups && !emptyFolders) {
      box.innerHTML = `<div class="nt-health-ok">${ICON('check')}<span>书签库很整洁</span></div>`;
      return;
    }
    const metrics = [
      { label: '未打标', count: untagged, tip: '打开管理面板查看并补充标签' },
      { label: '重复网址', count: duplicateGroups, tip: '打开管理面板清理重复书签' },
      { label: '空文件夹', count: emptyFolders, tip: '打开管理面板清理空文件夹' }
    ].filter(m => m.count > 0);
    box.innerHTML = metrics
      .map(
        m => `<button type="button" class="nt-health-item" data-tip="${esc(m.tip)}">
          <span class="nt-health-label">${esc(m.label)}</span>
          <span class="nt-health-val">${m.count}</span>
        </button>`
      )
      .join('');
  }

  function bindRailsEvents() {
    const railFolders = $('#ntRailFolders');
    if (railFolders) {
      railFolders.addEventListener('click', e => {
        const toggle = e.target.closest('[data-rf-toggle]');
        if (toggle) {
          const id = toggle.dataset.rfToggle;
          if (expandedRailFolders.has(id)) expandedRailFolders.delete(id);
          else expandedRailFolders.add(id);
          renderRailFolders();
          return;
        }
        const btn = e.target.closest('[data-rf-select]');
        if (!btn) return;
        const val = btn.dataset.rfSelect || '';
        activeFolder = val === activeFolder ? '' : val;
        render();
        if (typeof window.scrollTo === 'function') window.scrollTo({ top: 0, behavior: 'smooth' });
      });
    }
    const nextBtn = $('#ntRailMemoryNext');
    if (nextBtn) {
      nextBtn.addEventListener('click', () => renderRailMemory(true));
    }
    const memBox = $('#ntRailMemory');
    if (memBox) {
      memBox.addEventListener('click', async e => {
        const del = e.target.closest('[data-mem-act="delete"]');
        if (del) {
          const card = del.closest('[data-mem-id]');
          const id = card && card.dataset.memId;
          const it = id ? getItemById(id) : null;
          if (!it) return;
          await softDeleteBookmark(it);
          return;
        }
        const link = e.target.closest('a[href]');
        if (link) {
          const card = link.closest('[data-mem-id]');
          const id = card && card.dataset.memId;
          if (id) trackBookmarkOpen(getItemById(id));
        }
      });
      memBox.addEventListener('auxclick', e => {
        if (e.button !== 1) return;
        const link = e.target.closest('a[href]');
        const card = link && link.closest('[data-mem-id]');
        const id = card && card.dataset.memId;
        if (id) trackBookmarkOpen(getItemById(id));
      });
      memBox.addEventListener(
        'error',
        e => {
          if (e.target && e.target.classList && e.target.classList.contains('nt-fav-img')) {
            e.target.classList.add('is-error');
          }
        },
        true
      );
    }
    const healthBox = $('#ntRailHealth');
    if (healthBox) {
      healthBox.addEventListener('click', e => {
        if (e.target.closest('.nt-health-item')) openPanel();
      });
    }
    window.addEventListener('resize', scheduleRailsLayout, { passive: true });
    const wrap = $('.nt-wrap');
    if (wrap && typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(scheduleRailsLayout);
      ro.observe(wrap);
    }
  }

  // 视图切换：同步 .active / aria-pressed 并持久化到 storage
  function setView(mode, options) {
    const settings = options || {};
    viewMode = NT_VIEWS.indexOf(mode) >= 0 ? mode : 'grid';
    const isList = viewMode === 'list';
    const gridBtn = $('#ntViewGrid');
    const listBtn = $('#ntViewList');
    if (gridBtn) {
      gridBtn.classList.toggle('active', !isList);
      gridBtn.setAttribute('aria-pressed', String(!isList));
    }
    if (listBtn) {
      listBtn.classList.toggle('active', isList);
      listBtn.setAttribute('aria-pressed', String(isList));
    }
    if (settings.persist !== false) {
      try {
        const task = chrome.storage.local.set({ [NT_VIEW_KEY]: viewMode });
        if (task && typeof task.catch === 'function') task.catch(() => {});
      } catch (e) {
        /* 持久化失败不影响当前视图 */
      }
    }
    if (settings.rerender !== false && DATA) {
      kbIndex = -1;
      render();
    }
  }

  // ---- 键盘导航：j/k 与方向键移动高亮，Enter 打开，e 编辑，Delete 删除 ----
  function cardsInGrid() {
    const grid = $('#ntGrid');
    return grid ? Array.from(grid.querySelectorAll('.nt-card-wrap')) : [];
  }

  function syncKbHighlight() {
    const grid = $('#ntGrid');
    if (!grid) return;
    const wraps = cardsInGrid();
    if (kbIndex < 0 || kbIndex >= wraps.length) {
      kbIndex = -1;
      grid.removeAttribute('aria-activedescendant');
      return;
    }
    const active = wraps[kbIndex];
    // 键盘用户不会触发 pointerover，这里补一次注入
    ensureActions(active);
    active.classList.add('kb-active');
    active.setAttribute('aria-selected', 'true');
    grid.setAttribute('aria-activedescendant', active.id);
  }

  function kbMove(delta) {
    const wraps = cardsInGrid();
    if (!wraps.length) return;
    const grid = $('#ntGrid');
    if (grid) {
      grid.querySelectorAll('.nt-card-wrap.kb-active').forEach(wrap => {
        wrap.classList.remove('kb-active');
        wrap.setAttribute('aria-selected', 'false');
      });
    }
    kbIndex = kbIndex < 0 ? (delta > 0 ? 0 : wraps.length - 1) : kbIndex + delta;
    if (kbIndex < 0) kbIndex = 0;
    if (kbIndex > wraps.length - 1) kbIndex = wraps.length - 1;
    syncKbHighlight();
    const active = wraps[kbIndex];
    if (active && typeof active.scrollIntoView === 'function') {
      active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }

  function kbClear() {
    if (kbIndex < 0) return;
    const grid = $('#ntGrid');
    if (grid) {
      grid.querySelectorAll('.nt-card-wrap.kb-active').forEach(wrap => {
        wrap.classList.remove('kb-active');
        wrap.setAttribute('aria-selected', 'false');
      });
      grid.removeAttribute('aria-activedescendant');
    }
    kbIndex = -1;
  }

  function kbTarget() {
    const wrap = cardsInGrid()[kbIndex];
    if (!wrap) return null;
    const id = wrap.dataset.ntId || wrap.id.replace('nt-card-', '');
    const it = getItemById(id);
    return it ? { it, wrap } : null;
  }

  // 记录书签打开次数与最近使用时间（同步刷新内存，异步落盘），供搜索结果「常用优先」排序
  function trackBookmarkOpen(it) {
    if (!it) return;
    const now = Date.now();
    const siblings = (it.key && DATA && DATA.itemsByUrlKey && DATA.itemsByUrlKey.get(it.key)) || [
      it
    ];
    for (let i = 0; i < siblings.length; i++) {
      const entry = siblings[i];
      entry.useCount = (entry.useCount || 0) + 1;
      entry.lastUsed = Math.max(entry.lastUsed || 0, now);
    }
    if (window.BM && typeof window.BM.recordBookmarkUsage === 'function') {
      try {
        const task = window.BM.recordBookmarkUsage(it, it.id, now);
        if (task && typeof task.catch === 'function') task.catch(() => {});
      } catch (e) {
        /* 统计写入失败不影响正常打开 */
      }
    }
  }

  // 在新标签页打开链接（优先 chrome.tabs.create，不依赖同步用户手势，避免双击判定定时器后被拦截）
  function openUrlInNewTab(rawUrl, options) {
    const href = safeHttpUrl(rawUrl);
    if (!href) return false;
    const active = !(options && options.background);
    const fallback = () => {
      if (typeof window !== 'undefined' && typeof window.open === 'function') {
        window.open(href, '_blank', 'noopener');
      }
    };
    try {
      if (chrome && chrome.tabs && typeof chrome.tabs.create === 'function') {
        const task = chrome.tabs.create({ url: href, active });
        if (task && typeof task.catch === 'function') task.catch(fallback);
        return true;
      }
    } catch (e) {
      /* 回退到 window.open */
    }
    fallback();
    return true;
  }

  function openBookmarkInNewTab(it, options) {
    if (!it || !safeHttpUrl(it.url)) return false;
    trackBookmarkOpen(it);
    return openUrlInNewTab(it.url, options);
  }

  // 获取当前搜索词命中的第一条可打开书签（同步刷新防抖，确保与当前输入一致）
  function getFirstSearchMatch(rawQuery) {
    if (document.body && document.body.classList.contains('nt-minimal-mode')) return null;
    const nextSearch = String(rawQuery != null ? rawQuery : searchInput.value || '')
      .trim()
      .toLowerCase();
    if (nextSearch !== search || timer) {
      search = nextSearch;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (DATA) render();
    }
    if (!DATA || !search) return null;
    const list = filtered(activeFolder);
    for (let i = 0; i < list.length; i++) {
      if (safeHttpUrl(list[i].url)) return list[i];
    }
    return null;
  }

  function updateMore(list) {
    if (moreObserver) {
      moreObserver.disconnect();
      moreObserver = null;
    }
    const more = $('#ntMore');
    if (list.length <= shown) {
      more.innerHTML = '';
      return;
    }
    const btn = document.createElement('button');
    btn.className = 'btn small';
    btn.textContent = `加载更多（${shown}/${list.length}）`;
    const loadNextBatch = () => {
      const next = Math.min(shown + STEP, list.length);
      if (next <= shown) return;
      $('#ntGrid').insertAdjacentHTML('beforeend', list.slice(shown, next).map(itemHtml).join(''));
      shown = next;
      updateMore(list);
    };
    btn.onclick = loadNextBatch;
    more.innerHTML = '';
    more.appendChild(btn);
    if (typeof IntersectionObserver === 'function') {
      moreObserver = new IntersectionObserver(
        entries => {
          if (entries.some(entry => entry.isIntersecting)) {
            loadNextBatch();
          }
        },
        { rootMargin: '400px 0px' }
      );
      moreObserver.observe(btn);
    }
  }

  // 打开侧边栏管理面板（需要用户手势）
  //
  // 侧边栏页面的路径只由 manifest 的 side_panel.default_path 声明：扩展在 chrome://extensions
  // 重新加载（或更新）之后，Chrome 会丢掉这份注册并销毁面板已有的 web contents，此时
  // sidePanel.open() 只会露出一个空白面板——页面根本没有被加载，面板内部的看门狗与错误卡
  // 也没有机会运行（用户看到的就是「白屏」，连顶栏都不存在）。所以打开前把路径显式写回去。
  const PANEL_PATH = 'popup.html';
  function ensurePanelRegistration() {
    // 必须留在用户手势的同步调用栈里，且不能 await：await 会断开手势链，
    // 随后的 sidePanel.open() 会被拒绝（只能由用户操作触发）。
    try {
      const task = chrome.sidePanel.setOptions({ path: PANEL_PATH, enabled: true });
      if (task && typeof task.catch === 'function') task.catch(() => {});
    } catch (e) {
      /* Chrome 114 以下没有 sidePanel：忽略，打开失败时走标签页兜底 */
    }
  }

  // 兜底入口：不经过 side panel，直接以标签页打开管理界面。
  // 侧边栏空白属于 Chromium 的平台行为，任何面板内部的兜底都救不了，这条路径保证进得去。
  function openManagerTab(hash) {
    // 直接作为 click 事件监听器绑定时首参会是 PointerEvent/MouseEvent，只拼接字符串 hash
    const suffix = typeof hash === 'string' ? hash : '';
    const url = chrome.runtime.getURL(PANEL_PATH) + suffix;
    const fallback = () => window.open(url, '_blank', 'noopener');
    try {
      const task = chrome.tabs.create({ url });
      if (task && typeof task.catch === 'function') task.catch(fallback);
    } catch (e) {
      fallback();
    }
  }

  async function openPanel() {
    ensurePanelRegistration();
    try {
      const win = await chrome.windows.getCurrent();
      await chrome.sidePanel.open({ windowId: win.id });
      // 面板若已停在空白状态（重载后 Chrome 留下的空壳），再指认一次路径促使它重新加载。
      // 配置未变化时 Chrome 不会重新加载已就绪的面板，因此对正常打开无副作用。
      ensurePanelRegistration();
    } catch (e) {
      // 降级：面板 API 不可用 / 版本过低 / 手势被拒 → 以标签页打开管理界面
      openManagerTab();
      showToast('侧边栏未能打开，已在标签页中打开管理界面');
    }
  }

  // 事件绑定
  const searchInput = $('#ntSearch');

  // 光标落点：Chrome 会把新标签页加载时的键盘焦点强制留给地址栏（omnibox），并忽略页面发出的
  // focus() 与 autofocus——这是浏览器进程层的策略，扩展无法绕过，所以「打开新标签页即可打字」做不到。
  // 能做的是安排好「用户进入页面」这一步的落点：
  //   1) 搜索框在 HTML 里声明 tabindex="1"，按一次 Tab 离开地址栏，光标直接落在搜索框；
  //   2) 页面拿到键盘焦点（按 Tab / 点空白处）时再补一次聚焦，兜住 Tab 默认的焦点移动；
  //   3) 首屏加载期间按时间窗重试，覆盖页面在加载时就已持有焦点的情况。
  // 注意不能拿 document.activeElement 当成功判据：autofocus 被浏览器忽略时它一样会指向输入框。
  // 用户一旦开始操作页面（点中卡片 / 按钮 / 链接，或已在别处按键）就停止，之后不再抢焦点。
  // 框内已有内容时全选，便于直接覆盖输入（为将来「恢复上次搜索词」预留行为）。
  let searchAutofocusDone = false; // 已成功聚焦过一次，时间窗重试可以收工
  let searchAutofocusStopped = false; // 用户已接管页面，不再抢焦点
  let searchAutofocusTimers = [];
  function focusSearch(force) {
    if (searchAutofocusStopped) return false;
    if (searchAutofocusDone && !force) return true;
    try {
      searchInput.focus({ preventScroll: true });
    } catch (e) {
      searchInput.focus();
    }
    // 页面持有焦点 + 焦点落在搜索框，才算真正成功
    if (!document.hasFocus() || document.activeElement !== searchInput) return false;
    searchAutofocusDone = true;
    searchAutofocusTimers.forEach(clearTimeout);
    searchAutofocusTimers = [];
    if (searchInput.value) {
      try {
        searchInput.select();
      } catch (e) {
        /* 部分环境不支持 select，忽略 */
      }
    }
    return true;
  }
  // 页面刚拿到键盘焦点：这一刻代表「用户想进入页面」，把光标放进搜索框。
  // 按 Tab 时浏览器的默认焦点移动晚于 focus 事件，所以同步、宏任务、下一帧各补一次。
  function focusSearchOnPageEnter() {
    if (searchAutofocusStopped) return;
    focusSearch(true);
    setTimeout(() => focusSearch(true), 0);
    requestAnimationFrame(() => focusSearch(true));
  }
  function stopSearchAutofocus() {
    searchAutofocusStopped = true;
    searchAutofocusTimers.forEach(clearTimeout);
    searchAutofocusTimers = [];
  }
  // 点中可操作控件就交给控件自己；点到空白处视为「进入页面」，光标给搜索框
  const PAGE_CONTROL_SELECTOR =
    'a, button, input, select, textarea, [role="button"], [role="option"], [contenteditable="true"], .nt-card';
  document.addEventListener(
    'pointerdown',
    e => {
      if (e.target && e.target.closest && e.target.closest(PAGE_CONTROL_SELECTOR)) {
        stopSearchAutofocus();
        return;
      }
      focusSearchOnPageEnter();
    },
    { capture: true }
  );
  document.addEventListener(
    'keydown',
    e => {
      // Tab 是「进入页面」的动作，不算接管；焦点已在搜索框、或按的是别的键，都说明用户已在别处操作
      if (e.target !== searchInput && e.key === 'Tab') return;
      stopSearchAutofocus();
    },
    { capture: true }
  );
  window.addEventListener('focus', focusSearchOnPageEnter);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') focusSearchOnPageEnter();
  });
  // 时间窗覆盖到书签分析完成：地址栏焦点可能在首次加载期间被锁，越靠后的尝试越有机会成功
  [0, 80, 200, 400, 700, 1100, 1600, 2200, 3000, 4000].forEach(ms =>
    searchAutofocusTimers.push(setTimeout(() => focusSearch(false), ms))
  );

  let timer = null;
  searchInput.addEventListener('input', () => {
    search = searchInput.value.trim().toLowerCase();
    $('#ntClear').classList.toggle('hidden', !search);
    clearTimeout(timer);
    timer = setTimeout(render, 80);
  });
  $('#ntClear').addEventListener('click', () => {
    search = '';
    searchInput.value = '';
    $('#ntClear').classList.add('hidden');
    render();
  });
  // 键盘：Ctrl/⌘+Enter 立即在新标签打开第一条匹配书签；普通单/双击回车由 newtab-search-engine.js 统筹处理
  searchInput.addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      const first = getFirstSearchMatch(searchInput.value);
      if (first && openBookmarkInNewTab(first, { background: e.shiftKey })) {
        e.preventDefault();
      }
      return;
    }
    // ↓：从搜索框进入结果列表（焦点交给网格，后续 j/k / ↑↓ 由全局键盘导航处理），
    // 让「输入关键词 → ↓ → Enter 打开」全程不需要鼠标
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const grid = $('#ntGrid');
      if (grid && typeof grid.focus === 'function') {
        try {
          grid.focus({ preventScroll: true });
        } catch (err) {
          grid.focus();
        }
      }
      kbMove(1);
    }
  });
  // 全局快捷键：/ 聚焦搜索；Esc 清空搜索；j/k 与方向键移动高亮，Enter 打开，e 编辑，Delete 删除
  document.addEventListener('keydown', e => {
    // 文件夹筛选弹窗打开时，键盘完全交给弹窗（焦点陷阱不可用时也能 Esc 关闭）
    if (folderModalOpen()) {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeFolderModal(true);
      }
      return;
    }
    if (e.key === 'Escape' && search) {
      search = '';
      searchInput.value = '';
      $('#ntClear').classList.add('hidden');
      render();
      return;
    }
    // 确认弹层打开时，键盘完全交给弹层的焦点陷阱（UI.focusTrap）
    const modal = $('#ntConfirmWrap');
    if (modal && !modal.classList.contains('hidden')) return;
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target.isContentEditable)
      return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === '/') {
      e.preventDefault();
      searchInput.focus();
      return;
    }
    if (e.key === 'j' || e.key === 'ArrowDown') {
      e.preventDefault();
      kbMove(1);
      return;
    }
    if (e.key === 'k' || e.key === 'ArrowUp') {
      e.preventDefault();
      kbMove(-1);
      return;
    }
    if (e.key === 'Enter' && kbIndex >= 0) {
      const target = kbTarget();
      if (!target) return;
      // 焦点已在卡片链接上时交给浏览器原生激活，避免重复打开
      if (!e.shiftKey && e.target.closest && e.target.closest('a[href]')) return;
      e.preventDefault();
      if (e.shiftKey) {
        openBookmarkInNewTab(target.it, { background: true });
        return;
      }
      const link = target.wrap.querySelector('a[href]');
      if (link) {
        suppressHoverAfterOpen(link);
        link.click();
      } else {
        openBookmarkInNewTab(target.it, { background: true });
      }
      return;
    }
    if ((e.key === 'e' || e.key === 'E') && kbIndex >= 0) {
      const target = kbTarget();
      if (!target) return;
      e.preventDefault();
      openInlineEditor(target.it, target.wrap);
      return;
    }
    if (e.key === 'Delete' && kbIndex >= 0) {
      const target = kbTarget();
      if (!target) return;
      e.preventDefault();
      softDeleteBookmark(target.it);
      return;
    }
    if (e.key === 'Escape') kbClear();
  });
  $('#ntTags').addEventListener('click', e => {
    // 「已隐藏 N」不是标签，点击去管理面板的隐藏页
    if (e.target.closest('.nt-hidden-jump')) {
      openManagerTab('#hidden');
      return;
    }
    const t = e.target.closest('.nt-tag');
    if (!t) return;
    activeTag = t.dataset.tag === activeTag ? '' : t.dataset.tag; // 再点取消
    render();
  });
  $('#ntOpenPanel').addEventListener('click', openPanel);
  // 兜底入口：不经过侧边栏，直接以标签页打开管理界面
  $('#ntOpenInTab')?.addEventListener('click', openManagerTab);
  // 视图切换：卡片网格 / 紧凑列表
  const viewGridBtn = $('#ntViewGrid');
  const viewListBtn = $('#ntViewList');
  if (viewGridBtn) viewGridBtn.addEventListener('click', () => setView('grid'));
  if (viewListBtn) viewListBtn.addEventListener('click', () => setView('list'));
  // 文件夹筛选：入口是搜索框里的「筛选」，选择在弹窗里完成（与标签筛选、搜索并存，AND）
  const filterToggle = $('#ntFilterToggle');
  const folderModal = $('#ntFolderModal');
  const folderMenu = $('#ntFolderMenu');
  let releaseFolderTrap = null;
  const folderModalOpen = () => Boolean(folderModal && !folderModal.classList.contains('hidden'));

  function closeFolderModal(restoreFocus) {
    if (!folderModal || folderModal.classList.contains('hidden')) return;
    folderModal.classList.add('hidden');
    if (filterToggle) filterToggle.setAttribute('aria-expanded', 'false');
    if (typeof releaseFolderTrap === 'function') {
      releaseFolderTrap();
      releaseFolderTrap = null;
    }
    if (restoreFocus && filterToggle) filterToggle.focus();
  }

  function openFolderModal() {
    if (!folderModal) return;
    folderModal.classList.remove('hidden');
    if (filterToggle) filterToggle.setAttribute('aria-expanded', 'true');
    if (window.UI && typeof UI.focusTrap === 'function') {
      releaseFolderTrap = UI.focusTrap(folderModal, {
        onEscape: () => closeFolderModal(true),
        autofocus: false
      });
    }
    const list = [...folderMenu.querySelectorAll('[role="option"]')];
    const target = list.find(option => option.getAttribute('aria-selected') === 'true') || list[0];
    if (target) {
      target.focus({ preventScroll: true });
      if (typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'nearest' });
    }
  }

  function applyFolder(value) {
    activeFolder = value || '';
    closeFolderModal(true);
    render();
  }

  if (filterToggle && folderModal && folderMenu) {
    filterToggle.addEventListener('click', () => {
      if (folderModalOpen()) closeFolderModal(true);
      else openFolderModal();
    });
    // 点遮罩关闭，点卡片内部不关
    folderModal.addEventListener('click', e => {
      if (e.target === folderModal) closeFolderModal(true);
    });
  }
  if (folderMenu) {
    const menuOptions = () => [...folderMenu.querySelectorAll('[role="option"]')];
    const focusFolderOption = index => {
      const options = menuOptions();
      if (!options.length) return;
      const next = Math.max(0, Math.min(index, options.length - 1));
      options[next].focus({ preventScroll: true });
    };
    folderMenu.addEventListener('click', e => {
      const option = e.target.closest('[role="option"]');
      if (option) applyFolder(option.dataset.value);
    });
    folderMenu.addEventListener('keydown', e => {
      const options = menuOptions();
      const index = options.indexOf(document.activeElement);
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        focusFolderOption(index + 1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        focusFolderOption(index - 1);
      } else if (e.key === 'Home') {
        e.preventDefault();
        focusFolderOption(0);
      } else if (e.key === 'End') {
        e.preventDefault();
        focusFolderOption(options.length - 1);
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        if (options[index]) applyFolder(options[index].dataset.value);
      } else if (e.key === 'Escape') {
        // 焦点陷阱不可用时（UI 未加载）仍要能关掉弹窗
        e.preventDefault();
        closeFolderModal(true);
      }
    });
  }
  const folderClearBtn = $('#ntFolderClear');
  if (folderClearBtn) folderClearBtn.addEventListener('click', () => applyFolder(''));
  const folderCloseBtn = $('#ntFolderClose');
  if (folderCloseBtn) folderCloseBtn.addEventListener('click', () => closeFolderModal(true));
  const filterClearBtn = $('#ntFilterClear');
  if (filterClearBtn) filterClearBtn.addEventListener('click', clearAllFilters);

  // 头部整体吸顶：越过顶部后加毛玻璃与阴影提示已固定（IntersectionObserver，无滚动抖动）
  const head = $('#ntHead');
  if (head) {
    const sentinel = document.createElement('div');
    sentinel.className = 'nt-sticky-sentinel';
    head.parentNode.insertBefore(sentinel, head);
    if (typeof IntersectionObserver === 'function') {
      new IntersectionObserver(
        entries => {
          head.classList.toggle('is-stuck', !(entries[0] && entries[0].isIntersecting));
        },
        { threshold: 0 }
      ).observe(sentinel);
    }
    // 头部高度写入 CSS 变量：键盘导航 scrollIntoView 时避免卡片被吸顶头部挡住
    const syncHeadHeight = () =>
      document.documentElement.style.setProperty(
        '--nt-head-h',
        `${Math.round(head.getBoundingClientRect().height)}px`
      );
    syncHeadHeight();
    if (typeof ResizeObserver === 'function') new ResizeObserver(syncHeadHeight).observe(head);
    else window.addEventListener('resize', syncHeadHeight);
  }

  $('#ntGrid').addEventListener('click', e => {
    if (e.target.closest('[data-nt-act]')) return;
    const card = e.target.closest('.nt-card, .nt-row-link');
    if (card && card.hasAttribute('href')) {
      const wrap = card.closest('.nt-card-wrap');
      if (wrap && wrap.dataset.ntId) trackBookmarkOpen(getItemById(wrap.dataset.ntId));
    }
    suppressHoverAfterOpen(card);
  });
  $('#ntGrid').addEventListener('auxclick', e => {
    if (e.button !== 1 || e.target.closest('[data-nt-act]')) return;
    const card = e.target.closest('.nt-card, .nt-row-link');
    if (card && card.hasAttribute('href')) {
      const wrap = card.closest('.nt-card-wrap');
      if (wrap && wrap.dataset.ntId) trackBookmarkOpen(getItemById(wrap.dataset.ntId));
    }
    suppressHoverAfterOpen(card);
  });

  $('#ntGrid').addEventListener(
    'error',
    e => {
      const img = e.target.closest && e.target.closest('.nt-fav-img');
      if (img) img.classList.add('is-error');
    },
    true
  );

  // 操作按钮按需注入：指针悬停或键盘聚焦到某张卡片时才生成，
  // 避免大列表里常驻上千个按钮节点（详见 ensureActions）
  $('#ntGrid').addEventListener('pointerover', e => {
    const wrap = e.target.closest('.nt-card-wrap');
    if (wrap) ensureActions(wrap);
  });
  $('#ntGrid').addEventListener('focusin', e => {
    const wrap = e.target.closest('.nt-card-wrap');
    if (wrap) ensureActions(wrap);
  });

  // 卡片操作按钮（事件委托）：复制 / 隐藏 / 编辑 / 删除
  $('#ntGrid').addEventListener('click', async e => {
    const btn = e.target.closest('[data-nt-act]');
    if (!btn) return;
    e.preventDefault(); // 阻止冒泡到卡片（避免打开 URL）
    e.stopPropagation();
    const id = btn.closest('.nt-actions').dataset.id;
    const it = getItemById(id);
    if (!it) return;
    const act = btn.dataset.ntAct;
    if (act === 'copy') {
      try {
        await copyBookmarkUrl(it.url);
        showCopyState(btn, true);
      } catch (err) {
        showCopyState(btn, false);
      }
    } else if (act === 'toggle-hidden') {
      const wasHidden = it.hidden;
      const hiddenTask = setHiddenOptimistic(it, !wasHidden);
      if (!wasHidden) {
        showToast(
          '已隐藏，管理面板可找回',
          'ok',
          {
            label: '撤销',
            onClick: async () => {
              try {
                await setHiddenOptimistic(it, false);
                showToast('已取消隐藏', 'ok', undefined, { compact: true });
              } catch (err) {
                showToast('撤销失败：' + (err.message || err), 'danger');
              }
            }
          },
          { compact: true }
        );
      } else {
        showToast('已取消隐藏', 'ok', undefined, { compact: true });
      }
      hiddenTask.catch(err =>
        showToast((wasHidden ? '取消隐藏' : '隐藏') + '失败：' + (err.message || err), 'danger')
      );
    } else if (act === 'edit') {
      openInlineEditor(it, btn.closest('.nt-card-wrap'));
    } else if (act === 'delete') {
      await softDeleteBookmark(it);
    }
  });

  // 轻量确认弹层：对齐侧边栏的确认交互，避免删除误触
  function confirmDialog(opts) {
    opts = opts || {};
    return new Promise(resolve => {
      const wrap = $('#ntConfirmWrap');
      if (!wrap) {
        resolve(false);
        return;
      }
      const restoreFocusTo = document.activeElement;
      $('#ntConfirmTitle').textContent = opts.title || '确认操作？';
      $('#ntConfirmMsg').innerHTML = opts.message || '';
      const yes = $('#ntConfirmYes');
      const no = $('#ntConfirmNo');
      yes.textContent = opts.confirmText || '确认';
      yes.className = 'btn ' + (opts.danger === false ? 'primary' : 'danger');
      wrap.classList.remove('hidden');
      // 焦点陷阱 / Escape 收敛到共享原语（js/ui.js）；无 UI 时退回原生焦点管理
      const isDanger = opts.danger !== false;
      const release = window.UI
        ? window.UI.focusTrap(wrap, { onEscape: () => done(false), autofocus: false })
        : null;
      const onKey = e => {
        if (e.key === 'Escape') {
          if (!window.UI) done(false); // 有 UI 时 Escape 由焦点陷阱的 onEscape 处理
          return;
        }
        if (!isDanger && e.key === 'Enter' && e.target !== yes && e.target !== no) done(true);
      };
      const onWrapClick = e => {
        if (e.target === wrap) done(false);
      };
      const done = v => {
        wrap.classList.add('hidden');
        yes.onclick = no.onclick = null;
        document.removeEventListener('keydown', onKey);
        wrap.removeEventListener('click', onWrapClick);
        // 关闭后归还焦点：UI.releaseTrap 内建 restore，无 UI 时手工归还
        if (release) release();
        else if (restoreFocusTo && document.contains(restoreFocusTo)) restoreFocusTo.focus();
        resolve(v);
      };
      yes.onclick = () => done(true);
      no.onclick = () => done(false);
      document.addEventListener('keydown', onKey);
      wrap.addEventListener('click', onWrapClick);
      (isDanger ? no : yes).focus();
    });
  }

  // 软删除：加入收藏站 + 从 Chrome 移除
  function removeDeletedItemFromData(it) {
    if (!DATA) return;
    const itemId = String(it.id);
    DATA.items = DATA.items.filter(item => String(item.id) !== itemId);
    DATA.total = Math.max(0, Number(DATA.total || 0) - 1);
    if (DATA.itemById && typeof DATA.itemById.delete === 'function') DATA.itemById.delete(it.id);
    if (!it.hidden) {
      for (const tag of it.tags || []) {
        if (!DATA.tagStats || !DATA.tagStats[tag]) continue;
        DATA.tagStats[tag] -= 1;
        if (DATA.tagStats[tag] <= 0) delete DATA.tagStats[tag];
      }
    }
    const tree = DATA.folderTree;
    const byId = tree && tree.folderById;
    if (byId && typeof byId.get === 'function') {
      const visited = new Set();
      let node = byId.get(String(it.parentId));
      while (node && !visited.has(node.id)) {
        visited.add(node.id);
        node.totalCount = Math.max(0, Number(node.totalCount || 0) - 1);
        if (!it.hidden) node.visibleCount = Math.max(0, Number(node.visibleCount || 0) - 1);
        node = byId.get(String(node.parentId));
      }
    }
    folderTreeRef = null;
    folderSignature = '';
    folderRenderKey = '';
    sortedItemsRef = null;
    renderedTagsDataRef = null;
    renderedFoldersDataRef = null;
  }

  function clearDeleteViewState(id) {
    const itemId = String(id);
    pendingDeletes.delete(itemId);
    completedDeletes.delete(itemId);
  }

  // 重新分析期间也隐藏正在删除的条目，避免并发同步把它们渲染回来。
  function applyPendingDeletes() {
    if (!DATA || !pendingDeletes.size) return;
    for (const id of pendingDeletes) {
      const item =
        (DATA.itemById && DATA.itemById.get && DATA.itemById.get(id)) ||
        (DATA.items || []).find(entry => String(entry.id) === String(id));
      if (item) removeDeletedItemFromData(item);
      else if (completedDeletes.has(id)) {
        pendingDeletes.delete(id);
        completedDeletes.delete(id);
      }
    }
  }

  // 删除收尾（回收站确认 + 标签清理）不阻塞列表反馈，但「撤销」必须先等它落地：
  // 否则后台仍把记录视为 deletionPending，会以「书签删除仍在进行」拒绝恢复。
  function trackDeleteFinalize(id, task) {
    const itemId = String(id);
    finalizeDeletes.set(itemId, task);
    const clear = () => {
      if (finalizeDeletes.get(itemId) === task) finalizeDeletes.delete(itemId);
      clearDeleteViewState(itemId);
    };
    task.then(clear, clear);
  }

  async function waitDeleteFinalize(id) {
    const task = finalizeDeletes.get(String(id));
    if (!task) return;
    try {
      await task;
    } catch {
      /* 收尾失败时按未完成处理，恢复失败原因由后台给出 */
    }
  }

  function setHiddenOptimistic(it, nextHidden) {
    const itemId = String(it.id);
    const pending = pendingHidden.get(itemId);
    if (pending) return pending.then(() => setHiddenOptimistic(it, nextHidden));
    const siblings = (it.key && DATA && DATA.itemsByUrlKey && DATA.itemsByUrlKey.get(it.key)) || [
      it
    ];
    const relatedIds = siblings.map(item => item.id);
    const prevStates = siblings.map(item => [item, !!item.hidden]);
    const adjustHiddenState = targetHidden => {
      let delta = 0;
      siblings.forEach(item => {
        const was = !!item.hidden;
        if (was !== !!targetHidden) delta += targetHidden ? 1 : -1;
        item.hidden = targetHidden;
      });
      if (delta && DATA && DATA.tagView) {
        DATA.tagView.hiddenItemCount = Math.max(0, (DATA.tagView.hiddenItemCount || 0) + delta);
      }
      renderedTagsDataRef = null;
      renderedFoldersDataRef = null;
    };
    adjustHiddenState(nextHidden);
    renderPreservingScroll();
    const task = window.BM.toggleHidden(it.id, it.key, nextHidden, relatedIds)
      .then(actual => {
        if (actual !== nextHidden) {
          adjustHiddenState(actual);
          renderPreservingScroll();
        }
        return actual;
      })
      .catch(error => {
        let rollbackDelta = 0;
        prevStates.forEach(([item, was]) => {
          if (!!item.hidden !== was) rollbackDelta += was ? 1 : -1;
          item.hidden = was;
        });
        if (rollbackDelta && DATA && DATA.tagView) {
          DATA.tagView.hiddenItemCount = Math.max(
            0,
            (DATA.tagView.hiddenItemCount || 0) + rollbackDelta
          );
        }
        renderedTagsDataRef = null;
        renderedFoldersDataRef = null;
        renderPreservingScroll();
        throw error;
      });
    let tracked;
    tracked = task.finally(() => {
      if (pendingHidden.get(itemId) === tracked) pendingHidden.delete(itemId);
    });
    pendingHidden.set(itemId, tracked);
    return tracked;
  }

  async function softDeleteBookmark(it) {
    try {
      const ok = await confirmDialog({
        title: '移入回收站？',
        message: `「${esc(it.title)}」将移入回收站，30 天内可恢复。`,
        confirmText: '移入回收站'
      });
      if (!ok) return;

      // 先更新当前视图，避免等待回收站消息和 Chrome 书签 API 时卡住界面。
      // 失败时重新分析原生书签树，把乐观移除的条目恢复回来。
      pendingDeletes.add(String(it.id));
      const liveItem =
        (DATA && DATA.itemById && DATA.itemById.get && DATA.itemById.get(String(it.id))) ||
        ((DATA && DATA.items) || []).find(entry => String(entry.id) === String(it.id));
      if (liveItem) removeDeletedItemFromData(liveItem);
      renderPreservingScroll();

      // 拿一下父级信息（回收站需要 parentId/title 等）
      const bm = it.parentId ? null : await chrome.bookmarks.get(it.id).catch(() => null);
      const trashItem = {
        id: it.id,
        title: it.title,
        url: it.url,
        parentId: it.parentId || (bm && bm[0] ? bm[0].parentId : undefined)
      };
      const added = await window.BM.addToTrash([trashItem], { deletionPending: true });
      if (added !== 1) throw new Error('未能完整写入回收站');
      try {
        await chrome.bookmarks.remove(it.id);
      } catch (e) {
        try {
          await window.BM.completeTrashDelete([], [it.id]);
        } catch {
          /* 保留保护记录 */
        }
        throw e;
      }
      completedDeletes.add(String(it.id));
      showToast(
        '已移入回收站',
        'ok',
        {
          label: '撤销',
          onClick: async () => {
            try {
              // 等删除收尾完成，避免撤销被后台判为「删除进行中」而静默失败
              await waitDeleteFinalize(it.id);
              clearDeleteViewState(it.id);
              const r = await window.BM.restoreTrashItems([{ id: it.id }]);
              if (r.restored) {
                showToast('已恢复书签 ✓', 'ok', undefined, { compact: true });
              } else {
                // 带上后台给出的具体原因，不再一律说「可能已被永久删除」
                const reason = (r.failed[0] && r.failed[0].error) || '该记录可能已被永久删除';
                showToast('恢复失败：' + reason, true);
              }
              DATA = await window.BMAnalyzer.analyze({ light: true });
              applyPendingDeletes();
              renderPreservingScroll();
              scheduleSearchIndexWarmup(DATA);
            } catch (err) {
              showToast('恢复失败：' + (err.message || err), true);
            }
          }
        },
        { compact: true }
      );
      // 删除收尾不阻塞列表反馈：撤销只需等「回收站确认」落地（后台据此判定删除已完成），
      // 标签清理继续在后台收尾，不拖住撤销。
      const confirmDelete = (async () => {
        try {
          await window.BM.completeTrashDelete([it.id], []);
        } catch {
          /* 保留保护记录 */
        }
      })();
      trackDeleteFinalize(it.id, confirmDelete);
      void confirmDelete.then(async () => {
        try {
          await window.BM.setTags(it.id, []);
        } catch {
          /* noop */
        }
      });
    } catch (e) {
      // 回收站预写或原生删除失败时，原书签仍可能存在；重新分析可恢复完整索引。
      clearDeleteViewState(it.id);
      try {
        DATA = await window.BMAnalyzer.analyze({ light: true });
        applyPendingDeletes();
        renderPreservingScroll();
        scheduleSearchIndexWarmup(DATA);
      } catch {
        /* 回滚失败时保留当前视图，错误提示仍会告知用户 */
      }
      showToast('删除失败：' + (e.message || e), true);
    }
  }

  // Toast 简易提示（可附带撤销等动作按钮）
  // 兼容旧签名 showToast(msg, danger, action)，并支持分级字符串 'ok' | 'info' | 'warn' | 'danger'
  function showToast(msg, level, action, options) {
    const compact = !!(options && options.compact);
    const toastOptions = compact ? { compact: true } : undefined;
    const kind =
      level === true
        ? 'danger'
        : typeof level === 'string' && ['ok', 'info', 'warn', 'danger'].indexOf(level) >= 0
          ? level
          : level
            ? 'danger'
            : 'ok';
    if (window.UI && typeof UI.toast === 'function') {
      UI.toast(msg, kind, action, toastOptions);
      return;
    }
    const t = document.createElement('div');
    t.className = 'nt-toast' + (kind === 'ok' ? '' : ' ' + kind) + (compact ? ' compact' : '');
    const alert = kind === 'danger' || kind === 'warn';
    t.setAttribute('role', alert ? 'alert' : 'status');
    t.setAttribute('aria-live', alert ? 'assertive' : 'polite');
    const txt = document.createElement('span');
    txt.textContent = msg;
    t.appendChild(txt);
    if (action && action.label && typeof action.onClick === 'function') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'nt-toast-act';
      btn.textContent = action.label;
      btn.addEventListener('click', () => {
        t.remove();
        action.onClick();
      });
      t.appendChild(btn);
    }
    document.body.appendChild(t);
    const hold = compact ? (action ? 5200 : 1700) : action ? 8000 : 2200;
    setTimeout(() => {
      t.classList.add('nt-toast-out');
      setTimeout(() => t.remove(), 220);
    }, hold);
  }

  // Inline 编辑浮层（标题/URL/标签 + AI 打标），不离开 New Tab
  function openInlineEditor(it, wrap) {
    if (!wrap) return;
    wrap.classList.add('editing');
    const tagsStr = (it.tags || []).join(', ');
    wrap.innerHTML = `
      <div class="nt-edit">
        <div class="nt-edit-row">
          <label>标题</label>
          <input class="nt-edit-title" type="text" value="${esc(it.title)}" />
        </div>
        <div class="nt-edit-row">
          <label>URL</label>
          <input class="nt-edit-url" type="text" value="${esc(it.url)}" />
        </div>
        <div class="nt-edit-row">
          <label>标签（逗号分隔）</label>
          <div class="nt-edit-tags-line">
            <input class="nt-edit-tags" type="text" value="${esc(tagsStr)}" placeholder="开发, github, 工作" />
            <button type="button" class="nt-edit-btn ghost nt-edit-ai" data-edit-act="ai" data-tip="AI 从固定标签池中挑 1-3 个标签（需在设置页配置 AI 服务）">${ICON('sparkles')}<span class="nt-edit-ai-label">AI 打标</span></button>
          </div>
        </div>
        <div class="nt-edit-actions">
          <button class="nt-edit-btn ghost" data-edit-act="cancel">${ICON('close')} 取消</button>
          <button class="nt-edit-btn primary" data-edit-act="save">${ICON('save')} 保存</button>
        </div>
      </div>`;
    // AI 打标：结果填入标签输入框，用户确认后点「保存」落盘
    wrap.querySelector('[data-edit-act="ai"]').onclick = () => {
      aiTagIntoEditor(
        it,
        wrap.querySelector('[data-edit-act="ai"]'),
        wrap.querySelector('.nt-edit-tags')
      );
    };
    // 保存
    wrap.querySelector('[data-edit-act="save"]').onclick = async () => {
      const newTitle = wrap.querySelector('.nt-edit-title').value.trim();
      const newUrl = wrap.querySelector('.nt-edit-url').value.trim();
      const newTags = wrap
        .querySelector('.nt-edit-tags')
        .value.split(/[,，]/)
        .map(s => s.trim())
        .filter(Boolean);
      try {
        if (newTitle && newTitle !== it.title)
          await chrome.bookmarks.update(it.id, { title: newTitle });
        if (newUrl && newUrl !== it.url) {
          const normalizedUrl = window.BM.normalizeHttpUrl(newUrl).href;
          const oldKey = window.BM.urlKey ? window.BM.urlKey(it.url) : '';
          const hasOtherSameOldUrl = Boolean(
            oldKey &&
            DATA &&
            DATA.itemsByUrlKey &&
            (DATA.itemsByUrlKey.get(oldKey) || []).some(item => String(item.id) !== String(it.id))
          );
          await chrome.bookmarks.update(it.id, { url: normalizedUrl });
          if (window.BM.migrateHiddenUrl) {
            await window.BM.migrateHiddenUrl(it.id, it.url, normalizedUrl, hasOtherSameOldUrl);
          }
          await window.BM.migrateTagSyncUrl(it.id, it.url, normalizedUrl);
        }
        await window.BM.setTags(it.id, newTags);
        DATA = await window.BMAnalyzer.analyze({ light: true });
        applyPendingDeletes();
        renderPreservingScroll();
        scheduleSearchIndexWarmup(DATA);
        showToast('已保存 ✓');
      } catch (e) {
        showToast('保存失败：' + (e.message || e), true);
      }
    };
    wrap.querySelector('[data-edit-act="cancel"]').onclick = () => renderPreservingScroll();
  }

  // 编辑器内单条 AI 打标：与主界面同一套 lib.js 能力（固定标签池 + 隐私脱敏 + 高敏站点保护）
  async function aiTagIntoEditor(it, btn, tagsInput) {
    if (!btn || !tagsInput) return;
    if (btn.disabled) return;
    // 1) 读取 AI 配置（与设置页同一份 bmSettings）
    let cfg = {};
    try {
      const r = await chrome.storage.local.get('bmSettings');
      cfg = Object.assign(
        { provider: 'deepseek', baseUrl: '', apiKey: '', model: '' },
        r.bmSettings || {}
      );
    } catch (e) {
      /* 保持空配置 */
    }
    const p = (window.BM.PROVIDERS || {})[cfg.provider];
    if (p && !cfg.baseUrl) cfg.baseUrl = p.base;
    if (!cfg.apiKey || !cfg.baseUrl || !cfg.model) {
      showToast('还没有配置 AI 服务：请先到设置页填写接口地址、API Key 和模型名', true);
      try {
        chrome.runtime.openOptionsPage();
      } catch (e) {
        /* noop */
      }
      return;
    }
    // 2) 资格检查：仅普通网页；高风险敏感站点不发 AI
    if (!window.BM.isHttpUrl(it.url)) {
      showToast('仅支持普通网页（http/https）', true);
      return;
    }
    const meta = window.BM.getBookmarkMetadata
      ? window.BM.getBookmarkMetadata(it.url, it.title)
      : null;
    if (meta && (meta.sensitive || []).some(s => s.sev === 'high')) {
      showToast('该站点为高风险敏感站点，已自动保护，不发送给 AI', true);
      return;
    }
    let hasPerm = false;
    try {
      hasPerm = await window.BM.hasLlmHostPermission(cfg.baseUrl);
    } catch (e) {
      showToast('LLM 配置无效：' + (e.message || e), true);
      return;
    }
    if (!hasPerm) {
      showToast('请先在设置中保存配置并授予该 LLM 服务访问权限', true);
      try {
        chrome.runtime.openOptionsPage();
      } catch (e) {
        /* noop */
      }
      return;
    }
    // 3) 请求 AI（单条；LLM 失败时 lib 会先通过 onBatch 降级返回本地规则标签）
    const label = btn.querySelector('.nt-edit-ai-label');
    const oldLabel = label ? label.textContent : '';
    btn.disabled = true;
    if (label) label.textContent = 'AI 打标中…';
    let batchMap = {};
    try {
      const map = await window.BM.aiTagBatched([it], cfg, {
        batchSize: 1,
        retries: 1,
        onBatch: async m => {
          batchMap = m || {};
        }
      });
      if (map && Object.keys(map).length) batchMap = map;
    } catch (e) {
      if (!Object.keys(batchMap).length) {
        showToast('AI 打标失败：' + (e.message || e), true);
        return;
      }
      showToast('AI 服务失败，已使用本地规则标签 ✓');
    } finally {
      btn.disabled = false;
      if (label) label.textContent = oldLabel;
    }
    const tags = batchMap[String(it.id)] || [];
    if (!tags.length) {
      showToast('未获得有效标签，请重试', true);
      return;
    }
    tagsInput.value = tags.join(', ');
    tagsInput.focus();
    showToast('标签已填入，点「保存」生效 ✓');
  }

  function scheduleSearchIndexWarmup(targetData) {
    if (
      targetData &&
      window.BMAnalyzer &&
      typeof window.BMAnalyzer.warmSearchIndex === 'function'
    ) {
      window.BMAnalyzer.warmSearchIndex(targetData, () => DATA === targetData);
    }
  }

  // ---- 顶栏快捷主题浮层 ----
  let themeMenuOpen = false;
  let releaseThemeEsc = null;

  function currentThemeId() {
    if (window.BMThemes && lastAppearanceRaw) {
      return window.BMThemes.normalizeAppearance(lastAppearanceRaw).theme;
    }
    return (lastAppearanceRaw && lastAppearanceRaw.theme) || 'auto';
  }

  function renderThemeQuickMenu() {
    const menu = $('#ntThemeMenu');
    if (!menu || !window.BMThemes) return;
    const cur = currentThemeId();
    const norm = window.BMThemes.normalizeAppearance(lastAppearanceRaw);
    const quickIds = ['auto', 'light', 'dark', 'cyberpunk', 'swiss', 'pixel', 'linen'];
    const itemsHtml = quickIds
      .map(id => {
        const preset = window.BMThemes.getPreset(id);
        const selected = cur === preset.id;
        const dots = (preset.swatches || [])
          .slice(0, 3)
          .map(c => `<span class="nt-theme-opt-dot" style="background:${esc(c)}"></span>`)
          .join('');
        return (
          `<button type="button" class="nt-theme-opt" role="option" data-theme-id="${esc(preset.id)}" aria-selected="${selected ? 'true' : 'false'}">` +
          `<span class="nt-theme-opt-dots" aria-hidden="true">${dots}</span>` +
          `<span class="nt-theme-opt-text">` +
          `<span class="nt-theme-opt-name">${esc(preset.name)}</span>` +
          `<span class="nt-theme-opt-sub">${esc(preset.enName)}</span>` +
          `</span>` +
          `<span class="nt-theme-opt-check" aria-hidden="true">✓</span>` +
          `</button>`
        );
      })
      .join('');
    menu.innerHTML =
      `<div class="nt-theme-menu-head"><span>主题风格</span>` +
      `<button type="button" class="nt-theme-menu-more" id="ntThemeOpenOptions">壁纸与更多…</button></div>` +
      itemsHtml +
      `<div class="nt-theme-menu-foot">` +
      `<label class="nt-theme-fx-toggle"><input type="checkbox" id="ntQuickReducedFx" ${norm.reducedFx ? 'checked' : ''} /><span>精简特效（省电）</span></label>` +
      `</div>`;
  }

  function syncThemeQuickMenu() {
    if (!themeMenuOpen) return;
    renderThemeQuickMenu();
  }

  function closeThemeQuickMenu() {
    const btn = $('#ntThemeBtn');
    const menu = $('#ntThemeMenu');
    themeMenuOpen = false;
    if (btn) btn.setAttribute('aria-expanded', 'false');
    if (menu) menu.hidden = true;
    if (releaseThemeEsc) {
      releaseThemeEsc();
      releaseThemeEsc = null;
    }
  }

  function openThemeQuickMenu() {
    const btn = $('#ntThemeBtn');
    const menu = $('#ntThemeMenu');
    if (!btn || !menu || !window.BMThemes) return;
    renderThemeQuickMenu();
    themeMenuOpen = true;
    btn.setAttribute('aria-expanded', 'true');
    menu.hidden = false;
    if (window.UI && typeof UI.onEscape === 'function') {
      releaseThemeEsc = UI.onEscape(() => {
        if (!themeMenuOpen) return false;
        closeThemeQuickMenu();
        btn.focus();
      });
    }
  }

  async function patchAppearance(patch) {
    const base = Object.assign({}, lastAppearanceRaw || {});
    const next = Object.assign(base, patch);
    applyAppearance(next);
    try {
      await chrome.storage.local.set({ [NT_APPEARANCE_KEY]: next });
    } catch (e) {
      /* 存储受限时保持内存态 */
    }
  }

  function bindThemeQuickPicker() {
    const picker = $('#ntThemePicker');
    const btn = $('#ntThemeBtn');
    const menu = $('#ntThemeMenu');
    if (!picker || !btn || !menu || !window.BMThemes) return;
    btn.addEventListener('click', e => {
      e.stopPropagation();
      if (themeMenuOpen) closeThemeQuickMenu();
      else openThemeQuickMenu();
    });
    menu.addEventListener('click', e => {
      const moreBtn = e.target.closest('#ntThemeOpenOptions');
      if (moreBtn) {
        closeThemeQuickMenu();
        if (chrome.runtime && typeof chrome.runtime.openOptionsPage === 'function') {
          chrome.runtime.openOptionsPage();
        } else {
          window.open('options.html#opt-appearance', '_blank', 'noopener');
        }
        return;
      }
      const opt = e.target.closest('.nt-theme-opt[data-theme-id]');
      if (!opt) return;
      const id = opt.getAttribute('data-theme-id');
      if (!id) return;
      void patchAppearance({ theme: id });
      closeThemeQuickMenu();
    });
    menu.addEventListener('change', e => {
      if (e.target && e.target.id === 'ntQuickReducedFx') {
        void patchAppearance({ reducedFx: Boolean(e.target.checked) });
      }
    });
    document.addEventListener('click', e => {
      if (themeMenuOpen && !picker.contains(e.target)) closeThemeQuickMenu();
    });
  }

  // 实时同步：侧边栏里隐藏/打标/收敛标签后，已打开的 New Tab 自动刷新（防抖 300ms）
  let syncTimer = null;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    // 外观配置变化 → 即时应用（无需重开新标签页）
    if (changes[NT_APPEARANCE_KEY]) {
      applyAppearance(changes[NT_APPEARANCE_KEY].newValue);
    }
    // 自定义壁纸变化 → 即时更新固定壁纸层
    const wpKey = (window.BMThemes && window.BMThemes.WALLPAPER_STORAGE_KEY) || 'bmThemeWallpaper';
    if (changes[wpKey]) {
      const val = changes[wpKey].newValue;
      currentWallpaperDataUrl = typeof val === 'string' && val.startsWith('data:image/') ? val : '';
      applyAppearance(lastAppearanceRaw || {});
    }
    // 视图模式在其它标签页切换时跟随（不重复写回 storage）
    if (changes[NT_VIEW_KEY]) {
      setView(changes[NT_VIEW_KEY].newValue, { persist: false });
    }
    // 书签使用频率在其它标签页更新时，原地同步内存中的常用度字段
    if (changes.bmBookmarkUsage && window.BM) {
      window.BM.invalidateBookmarkUsage && window.BM.invalidateBookmarkUsage();
      if (DATA && Array.isArray(DATA.items) && window.BM.loadBookmarkUsage) {
        window.BM.loadBookmarkUsage()
          .then(() => {
            if (!DATA || !Array.isArray(DATA.items)) return;
            for (let i = 0; i < DATA.items.length; i++) {
              const it = DATA.items[i];
              const usage = window.BM.getBookmarkUsage ? window.BM.getBookmarkUsage(it) : null;
              it.useCount = (usage && usage.count) || 0;
              it.lastUsed = Math.max((usage && usage.lastUsed) || 0, it.dateLastUsed || 0);
            }
            if (search.trim()) renderPreservingScroll();
          })
          .catch(() => {});
      }
    }
    const keys = ['bmTags', 'bmHiddenIds', 'bmHiddenUrls', 'bmFixedTags', 'bmTagRules'];
    if (!keys.some(k => changes[k])) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(async () => {
      try {
        window.BM.invalidateTags && window.BM.invalidateTags();
        window.BM.invalidateHiddenIds && window.BM.invalidateHiddenIds();
        window.BM.invalidateFixedTags && window.BM.invalidateFixedTags();
        window.BM.invalidateTagRules && window.BM.invalidateTagRules();
        DATA = await window.BMAnalyzer.analyze({ light: true });
        applyPendingDeletes();
        renderPreservingScroll();
        scheduleSearchIndexWarmup(DATA);
      } catch (e) {
        /* 忽略同步失败 */
      }
    }, 300);
  });

  // 供 newtab-search-engine.js 协作：单双击回车打开首条匹配书签并记录常用度
  window.BMNewtabSearch = {
    getFirstSearchMatch,
    openBookmarkInNewTab
  };

  // 初始化：同步恢复首屏快照 + 并行读取外观配置与轻量书签分析；云端标签同步完全延后至首屏之后
  (async function init() {
    // 第一时间同步恢复主题标记，消除任何白屏/暗屏闪烁
    if (window.BMThemes && typeof window.BMThemes.restoreBoot === 'function') {
      window.BMThemes.restoreBoot('newtab');
    }
    // 统一 tooltip（data-tip）由共享原语 js/ui.js 绑定
    if (window.UI) UI.initTooltip();
    bindThemeQuickPicker();
    bindRailsEvents();
    computeRailsVisibility();
    // 版本号：直接读 manifest，保证与实际安装版本一致
    try {
      $('#ntVersion').textContent = 'v' + chrome.runtime.getManifest().version;
    } catch (e) {
      /* noop */
    }
    // 第一毫秒即同步恢复本地首屏快照，绕过异步 storage / getTree 等待（0 骨架等待）
    restoreInstantSnapshot();
    computeRailsVisibility();
    const wpKey = (window.BMThemes && window.BMThemes.WALLPAPER_STORAGE_KEY) || 'bmThemeWallpaper';
    const appearanceTask = chrome.storage.local
      .get([NT_APPEARANCE_KEY, NT_VIEW_KEY, wpKey])
      .catch(() => ({}));
    const analyzeTask = window.BMAnalyzer.analyze({ light: true });
    analyzeTask.catch(() => {});
    // 先校验外观配置（关闭接管时立刻跳走并清理快照）
    try {
      const r = await appearanceTask;
      const wpVal = r && r[wpKey];
      currentWallpaperDataUrl =
        typeof wpVal === 'string' && wpVal.startsWith('data:image/') ? wpVal : '';
      if (applyAppearance(r[NT_APPEARANCE_KEY])) return;
      setView(r[NT_VIEW_KEY], { persist: false, rerender: false });
    } catch (e) {
      /* 保持默认外观与视图 */
    }
    try {
      DATA = await analyzeTask;
      applyPendingDeletes();
      render();
      // 兜底：早期尝试全部失败时（例如窗口尚未激活），数据就绪后再聚焦一次；
      // 若已聚焦成功或用户已开始操作，focusSearch 内部会直接返回，不会抢焦点
      focusSearch();
      scheduleSearchIndexWarmup(DATA);
    } catch (e) {
      if (!snapshotActive) {
        const loading = $('#ntLoading');
        if (loading) loading.classList.add('hidden');
        $('#ntEmpty').classList.remove('hidden');
        $('#ntEmptyTitle').textContent = '读取书签失败';
        $('#ntEmptyDesc').textContent = (e && e.message) || String(e);
      }
      console.error('[书签管家] newtab 初始化失败', e);
    }
    // 首屏完全就绪后错峰执行云端配置与标签拉取，避免启动瞬间唤醒 Service Worker 抢占主线程与存储锁
    setTimeout(() => {
      const tagConfigurationTask = window.BM.initializeSyncedTagConfiguration()
        .then(changed => ({ changed: !!changed, failed: false }))
        .catch(() => ({ changed: false, failed: true }));
      let appliedConfigChange = false;
      void (async () => {
        const waitResult = await waitForInitialTagSync(tagConfigurationTask);
        if (waitResult && waitResult.changed && DATA && !appliedConfigChange) {
          appliedConfigChange = true;
          window.BM.invalidateFixedTags && window.BM.invalidateFixedTags();
          window.BM.invalidateTagRules && window.BM.invalidateTagRules();
          window.BM.invalidateTags && window.BM.invalidateTags();
          DATA = await window.BMAnalyzer.analyze({ light: true });
          applyPendingDeletes();
          renderPreservingScroll();
          scheduleSearchIndexWarmup(DATA);
        }
      })().catch(() => {});
      void tagConfigurationTask
        .then(async result => {
          if (result.failed) return;
          const changed = await window.BM.pullTagsFromCloud();
          if (!changed && (!result.changed || appliedConfigChange)) return;
          if (!DATA) return;
          if (result.changed) appliedConfigChange = true;
          window.BM.invalidateFixedTags && window.BM.invalidateFixedTags();
          window.BM.invalidateTagRules && window.BM.invalidateTagRules();
          window.BM.invalidateTags && window.BM.invalidateTags();
          DATA = await window.BMAnalyzer.analyze({ light: true });
          applyPendingDeletes();
          renderPreservingScroll();
          scheduleSearchIndexWarmup(DATA);
        })
        .catch(() => {});
    }, 80);
  })();
})();

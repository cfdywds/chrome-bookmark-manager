// ===== 书签管家 · 分析引擎 (analyzer.js) =====
// 暴露 window.BMAnalyzer.analyze()
(async function () {
  'use strict';
  const BM = window.BM;
  const metadataCache = new Map();
  const lightMetadataCache = new Map();
  const ANALYZE_CHUNK_SIZE = 250;
  const ANALYZE_FRAME_BUDGET_MS = 12;
  const ANALYZE_LIGHT_BUDGET_MS = 32;

  const yieldToBrowser = () => new Promise(resolve => setTimeout(resolve, 0));

  function flatten(tree) {
    const items = [];
    function walk(nodes, path, inInternalTree) {
      for (const n of nodes) {
        const internal = inInternalTree || !!(BM.isNativeSyncRoot && BM.isNativeSyncRoot(n));
        if (internal) continue;
        if (n.url) {
          items.push({
            id: n.id,
            title: (n.title || '').trim() || n.url,
            url: n.url,
            path: path.slice(),
            parentId: n.parentId,
            dateAdded: n.dateAdded || 0,
            dateLastUsed: n.dateLastUsed || 0
          });
        }
        if (n.children) {
          const np = n.title ? path.concat(n.title) : path;
          walk(n.children, np, internal);
        }
      }
    }
    walk(tree, [], false);
    return items;
  }

  function collectItemsAndEmptyFolders(tree) {
    const items = [];
    const emptyFolders = [];
    function walk(nodes, path, depth, inInternalTree) {
      let hasBookmark = false;
      for (const n of nodes) {
        const internal = inInternalTree || !!(BM.isNativeSyncRoot && BM.isNativeSyncRoot(n));
        // 同步目录本身不展示，但其父目录必须被视为非空，防止清理空文件夹时递归删除它。
        if (internal) {
          hasBookmark = true;
          continue;
        }
        if (n.url) {
          items.push({
            id: n.id,
            title: (n.title || '').trim() || n.url,
            url: n.url,
            path: path.slice(),
            parentId: n.parentId,
            dateAdded: n.dateAdded || 0,
            dateLastUsed: n.dateLastUsed || 0
          });
          hasBookmark = true;
        }
        if (n.children) {
          const nextPath = n.title ? path.concat(n.title) : path;
          const childrenHaveBookmark = walk(n.children, nextPath, depth + 1, internal);
          // 根节点及其直属的书签栏/其他书签/移动设备是 Chrome 系统容器，不能删除。
          if (!n.url && !childrenHaveBookmark && depth > 1) {
            emptyFolders.push({ id: n.id, title: n.title || '(未命名)', path: nextPath });
          }
          if (childrenHaveBookmark) hasBookmark = true;
        }
      }
      return hasBookmark;
    }
    walk(tree, [], 0, false);
    return { items, emptyFolders };
  }

  // 构建完整文件夹树（含所有层级），供「文件夹」页浏览。
  // 过滤插件自建的同步数据根目录（isNativeSyncRoot）；保留 Chrome 系统容器
  // （书签栏 / 其他书签 / 移动设备书签）作为顶级节点，但标记为不可删不可重命名。
  // 节点内 bookmarkIds 仅保存直属书签 id（原生顺序），渲染时用 DATA.itemById 取完整 item。
  function collectFolderTree(tree) {
    const roots = [];
    const folderById = new Map();
    let totalFolders = 0;
    const topContainers = (tree[0] && tree[0].children) || [];
    function walk(node, path, depth) {
      if (BM.isNativeSyncRoot && BM.isNativeSyncRoot(node)) return null;
      const title = (node.title || '').trim() || '(未命名)';
      const nextPath = path.concat(title);
      const childFolders = [];
      const bookmarkIds = [];
      let totalCount = 0;
      const kids = Array.isArray(node.children) ? node.children : [];
      for (const c of kids) {
        if (BM.isNativeSyncRoot && BM.isNativeSyncRoot(c)) continue;
        if (c.url) {
          bookmarkIds.push(String(c.id));
          totalCount++;
        } else {
          const sub = walk(c, nextPath, depth + 1);
          if (sub) {
            childFolders.push(sub);
            totalCount += sub.totalCount;
          }
        }
      }
      // depth === 1 表示书签栏 / 其他书签 / 移动设备书签等 Chrome 系统容器
      const isSystemRoot = depth === 1;
      const folderNode = {
        id: String(node.id),
        title,
        parentId: node.parentId != null ? String(node.parentId) : '',
        path: nextPath,
        type: 'folder',
        childFolders,
        bookmarkIds,
        directCount: bookmarkIds.length + childFolders.length,
        totalCount,
        folderCount: childFolders.length,
        isSystemRoot
      };
      folderById.set(folderNode.id, folderNode);
      totalFolders++;
      return folderNode;
    }
    for (const r of topContainers) {
      if (BM.isNativeSyncRoot && BM.isNativeSyncRoot(r)) continue;
      if (r.url) continue; // 顶级不应为书签，防御性跳过
      const f = walk(r, [], 1);
      if (f) roots.push(f);
    }
    return { roots, folderById, totalFolders };
  }

  function domainGroupsSignature() {
    const groups = BM.getDomainGroups ? BM.getDomainGroups() || {} : {};
    return Object.keys(groups)
      .sort()
      .map(key => key + '\u0000' + groups[key])
      .join('\u0001');
  }

  function getMetadata(url, title) {
    if (BM.getBookmarkMetadata) return BM.getBookmarkMetadata(url, title);
    let host = '';
    try {
      host = new URL(url).hostname;
    } catch (e) {
      host = '';
    }
    return {
      host,
      domain: BM.getRegisteredDomain(host),
      key: BM.urlKey(url),
      route: BM.routeKeyOf(url),
      category: BM.categorize(host, url, title),
      sensitive: BM.detectSensitive(host, url, title),
      searchText: (host + ' ' + url + ' ' + title).toLowerCase()
    };
  }

  function getLightMetadata(url) {
    if (BM.getBookmarkLightMetadata) return BM.getBookmarkLightMetadata(url);
    let host = '';
    try {
      host = new URL(url).hostname;
    } catch (e) {
      host = '';
    }
    return {
      host,
      key: BM.urlKey
        ? BM.urlKey(url)
        : String(url || '')
            .trim()
            .toLowerCase()
    };
  }

  function populateSearchIndexForItem(it) {
    if (!it || typeof it.searchHay === 'string') return;
    const cached = metadataCache.get(it.id);
    let pinyin;
    let searchTitle;
    let searchUrl;
    if (cached && cached.url === it.url && cached.title === it.title) {
      pinyin = cached.pinyin;
      searchTitle = cached.searchTitle;
      searchUrl = cached.searchUrl;
    } else {
      pinyin = BM.toPinyinKeywords ? BM.toPinyinKeywords(it.title).join(' ') : '';
      const titleLower = String(it.title || '').toLowerCase();
      const urlLower = String(it.url || '').toLowerCase();
      const hostLower = String(it.host || '').toLowerCase();
      searchTitle = pinyin ? titleLower + ' ' + pinyin : titleLower;
      searchUrl = hostLower ? urlLower + ' ' + hostLower : urlLower;
    }
    const searchTags = (it.tags || []).length
      ? it.tags.map(t => String(t).toLowerCase()).join(' ')
      : '';
    it.pinyin = pinyin;
    it.searchTitle = searchTitle;
    it.searchUrl = searchUrl;
    it.searchTags = searchTags;
    it.searchHay = searchTags
      ? searchTitle + ' ' + searchUrl + ' ' + searchTags
      : searchTitle + ' ' + searchUrl;
  }

  // 空闲时分片预热搜索索引（拼音 + 小写拼接），不占用首屏绘制时间
  function warmSearchIndex(data, isStillActive) {
    const items = data && Array.isArray(data.items) ? data.items : [];
    if (!items.length) return;
    let cursor = 0;
    const now =
      typeof performance !== 'undefined' && performance.now
        ? () => performance.now()
        : () => Date.now();
    const schedule = fn => setTimeout(fn, 0);
    const step = deadline => {
      if (typeof isStillActive === 'function' && !isStillActive()) return;
      const start = now();
      const hasRemaining =
        deadline && typeof deadline.timeRemaining === 'function'
          ? () => deadline.timeRemaining() > 1 && now() - start < 10
          : () => now() - start < 8;
      let processed = 0;
      while (cursor < items.length && (processed < 40 || hasRemaining())) {
        populateSearchIndexForItem(items[cursor++]);
        processed++;
      }
      if (cursor < items.length) schedule(step);
    };
    schedule(step);
  }

  async function analyze(options) {
    const light = Boolean(options && options.light);
    // 书签树与配置存储读取完全独立，放到同一轮并行中消除多余 IPC 往返。
    const configPromise = BM.preloadAnalysisConfig
      ? BM.preloadAnalysisConfig()
      : Promise.all([
          light
            ? Promise.resolve()
            : Promise.resolve()
                .then(() => BM.loadDomainGroups())
                .catch(() => {}),
          Promise.resolve()
            .then(() => BM.loadTags())
            .catch(() => {}),
          Promise.resolve()
            .then(() => BM.loadFixedTags())
            .catch(() => {}),
          light
            ? Promise.resolve()
            : Promise.resolve()
                .then(() => BM.loadTagRules())
                .catch(() => {}),
          Promise.resolve()
            .then(() => BM.loadHiddenIds())
            .catch(() => null),
          Promise.resolve()
            .then(() => BM.loadBookmarkUsage && BM.loadBookmarkUsage())
            .catch(() => ({}))
        ]);
    const [tree, loadedHiddenResult] = await Promise.all([
      chrome.bookmarks.getTree(),
      configPromise
    ]);
    const loadedHiddenIds = Array.isArray(loadedHiddenResult)
      ? loadedHiddenResult[4]
      : loadedHiddenResult && loadedHiddenResult.hiddenIds;
    const { items, emptyFolders } = collectItemsAndEmptyFolders(tree);
    const folderTree = collectFolderTree(tree);

    // 历史隐藏记录只保存了书签 ID。Chrome 在重启、重新登录或书签同步冲突后会重新
    // 分配 ID，只按 ID 判定会让隐藏失效。这里按当前书签树补齐 URL 键，既迁移旧数据，
    // 也让本次扫描立刻按 URL 命中已经漂移的 ID。
    //
    // 只把「确实是隐藏项、且还没有 URL 键」的条目交给迁移：正常情况下这个集合为空，
    // 因此不会每轮扫描都进入后台串行队列等待，避免连续隐藏时把界面拖慢。
    try {
      if (BM.ensureHiddenUrls && BM.loadHiddenUrls) {
        const hiddenIds = loadedHiddenIds || (await BM.loadHiddenIds()) || new Set();
        if (hiddenIds.size) {
          const hiddenUrls = (await BM.loadHiddenUrls()) || new Set();
          const pending = [];
          items.forEach(it => {
            if (!hiddenIds.has(String(it.id))) return;
            const key = BM.urlKey(it.url);
            if (hiddenUrls.has(key)) return;
            pending.push({ id: it.id, key });
          });
          if (pending.length) await BM.ensureHiddenUrls(pending);
        }
      }
    } catch (e) {
      /* 迁移失败不影响本次扫描 */
    }

    const tagsById = BM.getTags() || {};
    const byUrl = light ? null : new Map();
    const categories = {};
    const tagStats = {};
    const allTagStats = {};
    const itemById = new Map();
    const itemsByUrl = new Map();
    const itemsByUrlKey = new Map();
    const tagItemsByName = new Map();
    const visibleTagItemsByName = new Map();
    const visibleItems = [];
    const taggedItems = [];
    const visibleTaggedItems = [];
    let hiddenItemCount = 0;
    let taggedItemCount = 0;
    let visibleTaggedItemCount = 0;
    let otherTaggedItemCount = 0;
    let visibleOtherTaggedItemCount = 0;
    let fallbackTaggedItemCount = 0;
    let visibleFallbackTaggedItemCount = 0;
    const groupSignature = light ? '' : domainGroupsSignature();
    const seenIds = new Set();

    // 单轮聚合，并在耗时超出单帧预算时让出主线程；轻量模式仅提取 host/key 跳过全量正则与拼音。
    const now =
      typeof performance !== 'undefined' && performance.now
        ? () => performance.now()
        : () => Date.now();
    const frameBudgetMs = light ? ANALYZE_LIGHT_BUDGET_MS : ANALYZE_FRAME_BUDGET_MS;
    let sliceStart = now();
    for (let start = 0; start < items.length; start += ANALYZE_CHUNK_SIZE) {
      const end = Math.min(start + ANALYZE_CHUNK_SIZE, items.length);
      for (let index = start; index < end; index++) {
        const it = items[index];
        seenIds.add(it.id);
        if (light) {
          const fullCached = metadataCache.get(it.id);
          let host = '';
          let key = '';
          if (fullCached && fullCached.url === it.url) {
            host = fullCached.metadata.host;
            key = fullCached.metadata.key;
          } else {
            const lightCached = lightMetadataCache.get(it.id);
            if (lightCached && lightCached.url === it.url) {
              host = lightCached.host;
              key = lightCached.key;
            } else {
              const lm = getLightMetadata(it.url);
              host = lm.host;
              key = lm.key;
              lightMetadataCache.set(it.id, { url: it.url, host, key });
            }
          }
          it.host = host;
          it.key = key;
          it.dead = null;
        } else {
          const cached = metadataCache.get(it.id);
          const cacheHit =
            cached &&
            cached.url === it.url &&
            cached.title === it.title &&
            cached.groupSignature === groupSignature;
          const metadata = cacheHit ? cached.metadata : getMetadata(it.url, it.title);
          const pinyin = cacheHit
            ? cached.pinyin
            : BM.toPinyinKeywords
              ? BM.toPinyinKeywords(it.title).join(' ')
              : '';
          const titleLower = cacheHit ? cached.titleLower : String(it.title || '').toLowerCase();
          const urlLower = cacheHit ? cached.urlLower : String(it.url || '').toLowerCase();
          const hostLower = cacheHit ? cached.hostLower : String(metadata.host || '').toLowerCase();
          const searchTitle = cacheHit
            ? cached.searchTitle
            : pinyin
              ? titleLower + ' ' + pinyin
              : titleLower;
          const searchUrl = cacheHit
            ? cached.searchUrl
            : hostLower
              ? urlLower + ' ' + hostLower
              : urlLower;
          if (!cacheHit) {
            metadataCache.set(it.id, {
              url: it.url,
              title: it.title,
              groupSignature,
              metadata,
              pinyin,
              titleLower,
              urlLower,
              hostLower,
              searchTitle,
              searchUrl
            });
          }
          Object.assign(it, metadata);
          it.dead = null; // 失效链接状态，由 popup 扫描填充
          it.pinyin = pinyin;
          it.searchTitle = searchTitle;
          it.searchUrl = searchUrl;
        }
        it.tags = tagsById[it.id] || []; // 多标签（来自 bmTags 映射）
        if (!light) {
          const searchTags = it.tags.length
            ? it.tags.map(t => String(t).toLowerCase()).join(' ')
            : '';
          it.searchTags = searchTags;
          it.searchHay = searchTags
            ? it.searchTitle + ' ' + it.searchUrl + ' ' + searchTags
            : it.searchTitle + ' ' + it.searchUrl;
        }
        it.hidden = BM.isHidden ? BM.isHidden(it.id, it.key) : false; // 隐藏书签（日常视图排除）
        const usage = BM.getBookmarkUsage ? BM.getBookmarkUsage(it) : null;
        it.useCount = (usage && usage.count) || 0;
        it.lastUsed = Math.max((usage && usage.lastUsed) || 0, it.dateLastUsed || 0);
        itemById.set(it.id, it);
        const sameUrlItems = itemsByUrl.get(it.url);
        if (sameUrlItems) sameUrlItems.push(it);
        else itemsByUrl.set(it.url, [it]);
        // 归一化 URL 键分组：跨协议/www/末尾斜杠/普通锚点视为同一地址，用于统一同址标签。
        if (it.key) {
          const keyItems = itemsByUrlKey.get(it.key);
          if (keyItems) keyItems.push(it);
          else itemsByUrlKey.set(it.key, [it]);
        }
        if (!light) (categories[it.category] = categories[it.category] || []).push(it);
        const tags = it.tags;
        const hasUsableTag = tags.some(tag => tag !== BM.FALLBACK_TAG);
        const onlyFallbackTag = tags.length > 0 && !hasUsableTag;
        const hasFallbackTag = tags.includes(BM.FALLBACK_TAG);
        if (tags.length) taggedItems.push(it);
        if (hasUsableTag) taggedItemCount++;
        if (onlyFallbackTag) otherTaggedItemCount++;
        if (hasFallbackTag) fallbackTaggedItemCount++;
        for (const tag of tags) {
          const allTagItems = tagItemsByName.get(tag);
          if (allTagItems) allTagItems.push(it);
          else tagItemsByName.set(tag, [it]);
          if (tag !== BM.FALLBACK_TAG) allTagStats[tag] = (allTagStats[tag] || 0) + 1;
        }
        if (!it.hidden) {
          visibleItems.push(it);
          if (tags.length) visibleTaggedItems.push(it);
          if (hasUsableTag) visibleTaggedItemCount++;
          if (onlyFallbackTag) visibleOtherTaggedItemCount++;
          if (hasFallbackTag) visibleFallbackTaggedItemCount++;
          if (byUrl) {
            if (!byUrl.has(it.url)) byUrl.set(it.url, []);
            byUrl.get(it.url).push(it);
          }
          for (const tag of tags) {
            const visibleTagItems = visibleTagItemsByName.get(tag);
            if (visibleTagItems) visibleTagItems.push(it);
            else visibleTagItemsByName.set(tag, [it]);
            if (tag !== BM.FALLBACK_TAG) tagStats[tag] = (tagStats[tag] || 0) + 1;
          }
        } else hiddenItemCount++;
      }
      if (end < items.length && now() - sliceStart >= frameBudgetMs) {
        await yieldToBrowser();
        sliceStart = now();
      }
    }
    if (light) {
      lightMetadataCache.forEach((_metadata, id) => {
        if (!seenIds.has(id)) lightMetadataCache.delete(id);
      });
    } else {
      metadataCache.forEach((_metadata, id) => {
        if (!seenIds.has(id)) metadataCache.delete(id);
      });
    }

    const annotateVisibleCounts = node => {
      const directVisible = (node.bookmarkIds || []).reduce(
        (count, id) => count + (itemById.get(id) && !itemById.get(id).hidden ? 1 : 0),
        0
      );
      const childVisible = (node.childFolders || []).reduce(
        (count, child) => count + annotateVisibleCounts(child),
        0
      );
      node.directVisibleBookmarks = directVisible;
      node.directVisibleCount = directVisible + (node.childFolders || []).length;
      node.visibleCount = directVisible + childVisible;
      return node.visibleCount;
    };
    folderTree.roots.forEach(annotateVisibleCounts);

    const exactDuplicates = [];
    if (byUrl) {
      byUrl.forEach((groupItems, url) => {
        if (groupItems.length > 1) exactDuplicates.push({ url, items: groupItems });
      });
    }

    return {
      total: items.length,
      items,
      exactDuplicates,
      categories,
      tagStats,
      emptyFolders,
      folderTree,
      itemById,
      itemsByUrl,
      itemsByUrlKey,
      // 标签页直接使用此索引，切换时无需再次遍历完整书签库。
      tagView: {
        tagItemsByName,
        visibleTagItemsByName,
        allTagStats,
        visibleItems,
        taggedItems,
        visibleTaggedItems,
        hiddenItemCount,
        taggedItemCount,
        visibleTaggedItemCount,
        otherTaggedItemCount,
        visibleOtherTaggedItemCount,
        fallbackTaggedItemCount,
        visibleFallbackTaggedItemCount
      }
    };
  }

  // 兼容浏览器/Popup 与 Service Worker 上下文：Chrome MV3 下没有 Node 的 `global`
  globalThis.BMAnalyzer = { analyze, flatten, warmSearchIndex };
})();

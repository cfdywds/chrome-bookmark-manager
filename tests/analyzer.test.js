import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const analyzerCode = readFileSync(join(__dirname, '..', 'js', 'analyzer.js'), 'utf-8');
const libCode = readFileSync(join(__dirname, '..', 'js', 'lib.js'), 'utf-8');

function restoreGlobal(name, previous) {
  if (previous === undefined) delete globalThis[name];
  else globalThis[name] = previous;
}

describe('分析引擎', () => {
  it('协议或 hash 路由不同的 URL 不会被判定为精确重复', async () => {
    const previousWindow = globalThis.window;
    const previousChrome = globalThis.chrome;
    const previousBM = globalThis.BM;
    const previousAnalyzer = globalThis.BMAnalyzer;
    const firstUrl = 'https://example.com/page';
    const secondUrl = 'http://example.com/page';
    const hashRouteOne = 'https://lanhuapp.com/web/#/item/project/product?id=one';
    const hashRouteTwo = 'https://lanhuapp.com/web/#/item/project/product?id=two';
    globalThis.window = globalThis;
    globalThis.chrome = {
      bookmarks: {
        getTree: vi.fn().mockResolvedValue([{
          id: 'root',
          children: [
            { id: 'one', title: '页面一', url: firstUrl, parentId: 'root' },
            { id: 'two', title: '页面二', url: secondUrl, parentId: 'root' },
            { id: 'three', title: '蓝湖页面一', url: hashRouteOne, parentId: 'root' },
            { id: 'four', title: '蓝湖页面二', url: hashRouteTwo, parentId: 'root' }
          ]
        }])
      },
      storage: { local: { get: vi.fn().mockResolvedValue({}) } }
    };

    try {
      new Function(libCode)();
      new Function(analyzerCode)();
      const result = await globalThis.BMAnalyzer.analyze();

      expect(result.itemsByUrl.get(firstUrl).map(item => item.id)).toEqual(['one']);
      expect(result.itemsByUrl.get(secondUrl).map(item => item.id)).toEqual(['two']);
      expect(result.itemsByUrl.get(hashRouteOne).map(item => item.id)).toEqual(['three']);
      expect(result.itemsByUrl.get(hashRouteTwo).map(item => item.id)).toEqual(['four']);
      expect(result.exactDuplicates).toEqual([]);
    } finally {
      restoreGlobal('window', previousWindow);
      restoreGlobal('chrome', previousChrome);
      restoreGlobal('BM', previousBM);
      restoreGlobal('BMAnalyzer', previousAnalyzer);
    }
  });

  it('一次遍历识别所有嵌套空文件夹', async () => {
    const previousWindow = globalThis.window;
    const previousChrome = globalThis.chrome;
    const previousBM = globalThis.BM;
    const previousAnalyzer = globalThis.BMAnalyzer;
    globalThis.window = globalThis;
    globalThis.chrome = {
      bookmarks: {
        getTree: vi.fn().mockResolvedValue([
          {
            id: 'root',
            children: [
              {
                id: 'bookmarks-bar',
                title: '书签栏',
                children: [
                  {
                    id: 'empty-top',
                    title: '空目录',
                    children: [{ id: 'empty-child', title: '子目录', children: [] }]
                  },
                  {
                    id: 'used',
                    title: '有书签',
                    children: [{ id: 'bookmark', title: '示例', url: 'https://example.com/' }]
                  }
                ]
              },
              {
                id: 'other-bookmarks',
                title: '其他书签',
                children: []
              }
            ]
          }
        ])
      }
    };
    globalThis.BM = {
      loadDomainGroups: vi.fn(),
      loadTags: vi.fn(),
      loadFixedTags: vi.fn(),
      loadTagRules: vi.fn(),
      loadHiddenIds: vi.fn(),
      getRegisteredDomain: host => host,
      urlKey: url => url,
      categorize: () => '未分类',
      detectSensitive: () => [],
      getTags: () => ({}),
      isHidden: () => false,
      routeKeyOf: () => '(首页)',
      FALLBACK_TAG: '其他'
    };

    try {
      new Function(analyzerCode)();
      const result = await globalThis.BMAnalyzer.analyze();

      expect(result.emptyFolders.map(folder => folder.id).sort()).toEqual([
        'empty-child',
        'empty-top'
      ]);
    } finally {
      restoreGlobal('window', previousWindow);
      restoreGlobal('chrome', previousChrome);
      restoreGlobal('BM', previousBM);
      restoreGlobal('BMAnalyzer', previousAnalyzer);
    }
  });

  it('跳过内部同步目录，既不展示也不纳入空文件夹清理', async () => {
    const previousWindow = globalThis.window;
    const previousChrome = globalThis.chrome;
    const previousBM = globalThis.BM;
    const previousAnalyzer = globalThis.BMAnalyzer;
    globalThis.window = globalThis;
    globalThis.chrome = {
      bookmarks: { getTree: vi.fn().mockResolvedValue([{ id: 'root', children: [{
        id: 'other', title: '其他书签', children: [{
          id: 'native-root', title: '书签管家同步数据（请勿修改）', children: [{
            id: 'device', title: 'BMN1|D|device-a', children: []
          }]
        }, {
          id: 'visible', title: '可见', url: 'https://example.com/'
        }]
      }] }]) }
    };
    globalThis.BM = {
      loadDomainGroups: vi.fn(), loadTags: vi.fn(), loadFixedTags: vi.fn(),
      loadTagRules: vi.fn(), loadHiddenIds: vi.fn(), getRegisteredDomain: host => host,
      urlKey: url => url, categorize: () => '未分类', detectSensitive: () => [],
      getTags: () => ({}), isHidden: () => false, routeKeyOf: () => '(首页)',
      FALLBACK_TAG: '其他',
      isNativeSyncRoot: node => !!node && !node.url && node.title === '书签管家同步数据（请勿修改）'
    };

    try {
      new Function(analyzerCode)();
      const result = await globalThis.BMAnalyzer.analyze();
      expect(result.items.map(item => item.id)).toEqual(['visible']);
      expect(result.emptyFolders).toEqual([]);
      expect(globalThis.BMAnalyzer.flatten(await globalThis.chrome.bookmarks.getTree()))
        .toEqual([expect.objectContaining({ id: 'visible' })]);
    } finally {
      restoreGlobal('window', previousWindow);
      restoreGlobal('chrome', previousChrome);
      restoreGlobal('BM', previousBM);
      restoreGlobal('BMAnalyzer', previousAnalyzer);
    }
  });

  it('内部同步目录被移动到普通文件夹时，会保护其父目录不被清理', async () => {
    const previousWindow = globalThis.window;
    const previousChrome = globalThis.chrome;
    const previousBM = globalThis.BM;
    const previousAnalyzer = globalThis.BMAnalyzer;
    globalThis.window = globalThis;
    globalThis.chrome = {
      bookmarks: { getTree: vi.fn().mockResolvedValue([{ id: 'root', children: [{
        id: 'other', title: '其他书签', children: [{
          id: 'wrapper', title: '同步目录外层', children: [{
            id: 'native-root', title: '书签管家同步数据（请勿修改）', children: []
          }]
        }]
      }] }]) }
    };
    globalThis.BM = {
      loadDomainGroups: vi.fn(), loadTags: vi.fn(), loadFixedTags: vi.fn(),
      loadTagRules: vi.fn(), loadHiddenIds: vi.fn(), getRegisteredDomain: host => host,
      urlKey: url => url, categorize: () => '未分类', detectSensitive: () => [],
      getTags: () => ({}), isHidden: () => false, routeKeyOf: () => '(首页)',
      FALLBACK_TAG: '其他',
      isNativeSyncRoot: node => !!node && !node.url && node.title === '书签管家同步数据（请勿修改）'
    };

    try {
      new Function(analyzerCode)();
      const result = await globalThis.BMAnalyzer.analyze();
      expect(result.emptyFolders.map(folder => folder.id)).not.toContain('wrapper');
      expect(result.emptyFolders).toEqual([]);
    } finally {
      restoreGlobal('window', previousWindow);
      restoreGlobal('chrome', previousChrome);
      restoreGlobal('BM', previousBM);
      restoreGlobal('BMAnalyzer', previousAnalyzer);
    }
  });

  it('并行加载配置并在单轮聚合中保持各类统计结果', async () => {
    const previousWindow = globalThis.window;
    const previousChrome = globalThis.chrome;
    const previousBM = globalThis.BM;
    const previousAnalyzer = globalThis.BMAnalyzer;
    const resolvers = [];
    const deferredLoad = vi.fn(() => new Promise(resolve => resolvers.push(resolve)));
    globalThis.window = globalThis;
    globalThis.chrome = {
      bookmarks: {
        getTree: vi.fn().mockResolvedValue([
          {
            id: 'root',
            children: [{
              id: 'work',
              title: '工作',
              children: [
                { id: 'a', title: 'A', url: 'https://example.com/team/a', parentId: 'work' },
                { id: 'a-copy', title: 'A 副本', url: 'https://example.com/team/a', parentId: 'work' },
                { id: 'b', title: 'B', url: 'https://example.com/team/b', parentId: 'work' },
                { id: 'hidden', title: '隐藏', url: 'https://example.com/team/a', parentId: 'work' },
                { id: 'sensitive', title: '敏感', url: 'https://secret.example.com/login', parentId: 'work' }
              ]
            }]
          }
        ])
      }
    };
    globalThis.BM = {
      loadDomainGroups: deferredLoad,
      loadTags: deferredLoad,
      loadFixedTags: deferredLoad,
      loadTagRules: deferredLoad,
      loadHiddenIds: deferredLoad,
      getRegisteredDomain: host => host.replace(/^secret\./, ''),
      urlKey: url => url,
      categorize: host => host === 'secret.example.com' ? '敏感' : '工作',
      detectSensitive: (_host, _url, title) => title === '敏感' ? [{ label: '登录', sev: 'high' }] : [],
      getTags: () => ({
        a: ['开发'],
        'a-copy': ['开发'],
        b: ['工具', '其他'],
        hidden: ['开发', '私密']
      }),
      isHidden: id => id === 'hidden',
      routeKeyOf: url => new URL(url).pathname.split('/').filter(Boolean)[0] || '(首页)',
      FALLBACK_TAG: '其他'
    };

    try {
      new Function(analyzerCode)();
      const analysis = globalThis.BMAnalyzer.analyze();
      await vi.waitFor(() => expect(deferredLoad).toHaveBeenCalledTimes(5));
      resolvers.splice(0).forEach(resolve => resolve());
      const result = await analysis;

      expect(result.exactDuplicates).toHaveLength(1);
      expect(result.exactDuplicates[0].items.map(item => item.id)).toEqual(['a', 'a-copy']);
      expect(result.categories.工作).toHaveLength(4);
      expect(result.tagStats).toEqual({ 开发: 2, 工具: 1 });
      expect(result.tagView.hiddenItemCount).toBe(1);
      expect(result.folderTree.folderById.get('work').visibleCount).toBe(4);
      expect(result.tagView.visibleItems.map(item => item.id)).toEqual(['a', 'a-copy', 'b', 'sensitive']);
      expect(result.tagView.tagItemsByName.get('开发').map(item => item.id)).toEqual(['a', 'a-copy', 'hidden']);
      expect(result.tagView.visibleTagItemsByName.get('开发').map(item => item.id)).toEqual(['a', 'a-copy']);
      expect(result.tagView.allTagStats).toEqual({ 开发: 3, 工具: 1, 私密: 1 });
      expect(result.tagView.fallbackTaggedItemCount).toBe(1);
      expect(result.tagView.visibleFallbackTaggedItemCount).toBe(1);
    } finally {
      restoreGlobal('window', previousWindow);
      restoreGlobal('chrome', previousChrome);
      restoreGlobal('BM', previousBM);
      restoreGlobal('BMAnalyzer', previousAnalyzer);
    }
  });

  it('复用未变化书签的元数据，并在配置变化时失效', async () => {
    const previousWindow = globalThis.window;
    const previousChrome = globalThis.chrome;
    const previousBM = globalThis.BM;
    const previousAnalyzer = globalThis.BMAnalyzer;
    const domainGroups = {};
    const tree = [{
      id: 'root',
      children: [{ id: 'bookmark', title: '示例', url: 'https://example.com/team/a', parentId: 'root' }]
    }];
    const getBookmarkMetadata = vi.fn((url, title) => ({
      host: 'example.com',
      domain: 'example.com',
      key: 'example.com/team/a',
      route: 'team',
      category: domainGroups['example.com'] || '未分类',
      sensitive: [],
      searchText: (url + ' ' + title).toLowerCase()
    }));
    globalThis.window = globalThis;
    globalThis.chrome = { bookmarks: { getTree: vi.fn().mockResolvedValue(tree) } };
    globalThis.BM = {
      loadDomainGroups: vi.fn(),
      loadTags: vi.fn(),
      loadFixedTags: vi.fn(),
      loadTagRules: vi.fn(),
      loadHiddenIds: vi.fn(),
      getDomainGroups: () => domainGroups,
      getBookmarkMetadata,
      getTags: () => ({}),
      isHidden: () => false,
      FALLBACK_TAG: '其他'
    };

    try {
      new Function(analyzerCode)();
      const first = await globalThis.BMAnalyzer.analyze();
      const second = await globalThis.BMAnalyzer.analyze();
      domainGroups['example.com'] = '示例站点';
      const third = await globalThis.BMAnalyzer.analyze();

      expect(getBookmarkMetadata).toHaveBeenCalledTimes(2);
      expect(first.itemById.get('bookmark')).toMatchObject({ id: 'bookmark', title: '示例' });
      expect(first.itemsByUrl.get('https://example.com/team/a')).toHaveLength(1);
      expect(second.items[0].category).toBe('未分类');
      expect(third.items[0].category).toBe('示例站点');
    } finally {
      restoreGlobal('window', previousWindow);
      restoreGlobal('chrome', previousChrome);
      restoreGlobal('BM', previousBM);
      restoreGlobal('BMAnalyzer', previousAnalyzer);
    }
  });

  it('大型书签列表分批让出主线程，同时保留完整结果', async () => {
    const previousWindow = globalThis.window;
    const previousChrome = globalThis.chrome;
    const previousBM = globalThis.BM;
    const previousAnalyzer = globalThis.BMAnalyzer;
    const previousSetTimeout = globalThis.setTimeout;
    const previousPerfNow = globalThis.performance.now; let yields = 0; let fakeNow = 0; globalThis.performance.now = () => fakeNow;
    const children = Array.from({ length: 251 }, (_, index) => ({
      id: String(index), title: '书签 ' + index, url: 'https://example.com/team/' + index, parentId: 'root'
    }));
    globalThis.window = globalThis;
    globalThis.setTimeout = callback => { yields++; callback(); return 0; };
    globalThis.chrome = { bookmarks: { getTree: vi.fn().mockResolvedValue([{ id: 'root', children }]) } };
    globalThis.BM = {
      loadDomainGroups: vi.fn(),
      loadTags: vi.fn(),
      loadFixedTags: vi.fn(),
      loadTagRules: vi.fn(),
      loadHiddenIds: vi.fn(),
      getDomainGroups: () => ({}),
      getBookmarkMetadata: vi.fn((url, title) => ({
        host: ((fakeNow += 0.1), 'example.com'), domain: 'example.com', key: url, route: 'team',
        category: '未分类', sensitive: [], searchText: (url + ' ' + title).toLowerCase()
      })),
      getTags: () => ({}),
      isHidden: () => false,
      FALLBACK_TAG: '其他'
    };

    try {
      new Function(analyzerCode)();
      const result = await globalThis.BMAnalyzer.analyze();

      expect(result.total).toBe(251);
      expect(result.items).toHaveLength(251);
      expect(yields).toBe(1);
    } finally {
      restoreGlobal('window', previousWindow);
      restoreGlobal('chrome', previousChrome);
      restoreGlobal('BM', previousBM);
      restoreGlobal('BMAnalyzer', previousAnalyzer);
      globalThis.performance.now = previousPerfNow; restoreGlobal('setTimeout', previousSetTimeout);
    }
  });

  it('light 模式跳过分类与敏感检测及同步拼音计算，同时保留列表/标签/文件夹计数', async () => {
    const previousWindow = globalThis.window;
    const previousChrome = globalThis.chrome;
    const previousBM = globalThis.BM;
    const previousAnalyzer = globalThis.BMAnalyzer;
    const getBookmarkMetadata = vi.fn(url => ({ host: new URL(url).hostname, domain: 'example.com', key: url.toLowerCase(), route: '/', category: '开发', sensitive: [], searchText: url.toLowerCase() }));
    const getBookmarkLightMetadata = vi.fn(url => ({ host: new URL(url).hostname, key: url.toLowerCase() }));
    const toPinyinKeywords = vi.fn(() => ['cs']);
    globalThis.window = globalThis;
    globalThis.chrome = {
      bookmarks: {
        getTree: vi.fn().mockResolvedValue([{
          id: 'root',
          children: [{
            id: 'bar',
            title: '书签栏',
            children: [
              { id: 'v1', title: '测试一', url: 'https://example.com/1', parentId: 'bar' },
              { id: 'h1', title: '隐藏一', url: 'https://example.com/2', parentId: 'bar' }
            ]
          }]
        }])
      }
    };
    globalThis.BM = {
      loadDomainGroups: vi.fn(), loadTags: vi.fn(), loadFixedTags: vi.fn(),
      loadTagRules: vi.fn(), loadHiddenIds: vi.fn(),
      getBookmarkMetadata, getBookmarkLightMetadata, toPinyinKeywords,
      urlKey: url => url.toLowerCase(),
      getTags: () => ({ v1: ['工作'], h1: ['工作'] }),
      isHidden: id => id === 'h1',
      FALLBACK_TAG: '其他'
    };
    try {
      new Function(analyzerCode)();
      const lightRes = await globalThis.BMAnalyzer.analyze({ light: true });
      expect(getBookmarkMetadata).not.toHaveBeenCalled();
      expect(toPinyinKeywords).not.toHaveBeenCalled();
      expect(getBookmarkLightMetadata).toHaveBeenCalledTimes(2);
      expect(lightRes.total).toBe(2);
      expect(lightRes.itemById.get('v1').host).toBe('example.com');
      expect(lightRes.tagStats).toEqual({ 工作: 1 });
      expect(lightRes.tagView.hiddenItemCount).toBe(1);
      expect(lightRes.folderTree.roots[0].visibleCount).toBe(1); const fullRes = await globalThis.BMAnalyzer.analyze(); expect(fullRes.itemById.get('v1').searchTitle).toBe('测试一 cs'); expect(fullRes.itemById.get('v1').searchUrl).toBe('https://example.com/1 example.com'); expect(fullRes.itemById.get('v1').searchHay).toBe('测试一 cs https://example.com/1 example.com 工作');
    } finally {
      restoreGlobal('window', previousWindow);
      restoreGlobal('chrome', previousChrome);
      restoreGlobal('BM', previousBM);
      restoreGlobal('BMAnalyzer', previousAnalyzer);
    }
  });
});
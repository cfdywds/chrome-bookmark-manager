import { describe, it, expect, vi, beforeEach } from 'vitest';

describe('标准 Netscape HTML 书签互通', () => {
  let BM;
  let store;

  beforeEach(async () => {
    vi.resetModules();
    store = {};
    let seq = 500;
    // 注入带内存 storage 的 chrome mock，支持验证批量合并与既有标签保留
    globalThis.chrome = {
      bookmarks: {
        getTree: vi.fn(),
        create: vi.fn(async info => ({ id: String(++seq), ...info }))
      },
      storage: {
        local: {
          get: vi.fn(async keys => {
            if (keys == null) return { ...store };
            const list = Array.isArray(keys) ? keys : [keys];
            const out = {};
            for (const k of list) {
              if (Object.prototype.hasOwnProperty.call(store, k)) out[k] = store[k];
            }
            return out;
          }),
          set: vi.fn(async patch => {
            Object.assign(store, patch);
          })
        }
      },
      runtime: {
        sendMessage: vi.fn().mockResolvedValue({})
      }
    };
    await import('../js/lib.js');
    BM = globalThis.BM;
  });

  it('能导出符合 Netscape 规范的 HTML 字符串，并携带 TAGS 与时间戳', async () => {
    const fakeTree = [
      {
        id: '0',
        title: 'root',
        children: [
          {
            id: '1',
            title: '书签栏',
            dateAdded: 1720000000000,
            children: [
              {
                id: '101',
                title: 'GitHub',
                url: 'https://github.com',
                dateAdded: 1720000000000
              },
              {
                id: '102',
                title: '子文件夹',
                dateAdded: 1720000000000,
                children: [
                  {
                    id: '103',
                    title: '掘金',
                    url: 'https://juejin.cn',
                    dateAdded: 1720000000000
                  }
                ]
              }
            ]
          }
        ]
      }
    ];

    const fakeTags = {
      '101': ['开发', '开源'],
      '103': ['技术社区']
    };

    const { html, count } = BM.exportBookmarksHTML(fakeTree, fakeTags);
    expect(count).toBe(2);
    expect(html).toContain('<!DOCTYPE NETSCAPE-Bookmark-file-1>');
    expect(html).toContain('<H1>Bookmarks</H1>');
    expect(html).toContain('<DT><H3 ADD_DATE="1720000000">书签栏</H3>');
    expect(html).toContain('<DT><A HREF="https://github.com" ADD_DATE="1720000000" TAGS="开发,开源">GitHub</A>');
    expect(html).toContain('<DT><A HREF="https://juejin.cn" ADD_DATE="1720000000" TAGS="技术社区">掘金</A>');
  });

  it('能健壮解析 Netscape HTML，提取文件夹、书签及 TAGS', () => {
    const sampleHtml = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE>
<H1>Bookmarks</H1>
<DL><p>
    <DT><H3 ADD_DATE="1720000000">工作常用</H3>
    <DL><p>
        <DT><A HREF="https://developer.mozilla.org" ADD_DATE="1720000000" TAGS="文档,MDN">MDN Web Docs</A>
        <DT><H3 ADD_DATE="1720000000">工具</H3>
        <DL><p>
            <DT><A HREF="https://caniuse.com" TAGS="前端兼容">Can I Use</A>
        </DL><p>
    </DL><p>
</DL><p>`;

    const parsed = BM.parseNetscapeHtml(sampleHtml);
    expect(parsed.length).toBe(1);
    const workFolder = parsed[0];
    expect(workFolder.title).toBe('工作常用');
    expect(workFolder.children.length).toBe(2);

    const mdn = workFolder.children[0];
    expect(mdn.type).toBe('bookmark');
    expect(mdn.title).toBe('MDN Web Docs');
    expect(mdn.url).toBe('https://developer.mozilla.org');
    expect(mdn.tags).toEqual(['文档', 'MDN']);

    const tools = workFolder.children[1];
    expect(tools.type).toBe('folder');
    expect(tools.title).toBe('工具');
    expect(tools.children[0].title).toBe('Can I Use');
    expect(tools.children[0].tags).toEqual(['前端兼容']);
  });

  it('兼容 </DT><DL> 兄弟排版（即使存在 DOMParser 环境也不会丢失嵌套层级）', () => {
    const siblingLayoutHtml = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<DL><p>
    <DT><H3>研发工具</H3></DT>
    <DL><p>
        <DT><A HREF="https://vite.dev" TAGS="构建">Vite</A></DT>
    </DL>
</DL>`;
    const parsed = BM.parseNetscapeHtml(siblingLayoutHtml);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].type).toBe('folder');
    expect(parsed[0].title).toBe('研发工具');
    expect(parsed[0].children).toHaveLength(1);
    expect(parsed[0].children[0].url).toBe('https://vite.dev');
  });

  it('dryRun 模式仅统计预览结果而不创建书签或写入存储', async () => {
    chrome.bookmarks.getTree.mockResolvedValue([
      {
        id: '0',
        children: [
          {
            id: '1',
            title: '书签栏',
            children: [{ id: '101', title: 'GitHub', url: 'https://github.com/' }]
          }
        ]
      }
    ]);
    const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<DL><p>
  <DT><H3>新目录</H3>
  <DL><p>
    <DT><A HREF="https://github.com" TAGS="开源">GitHub</A>
    <DT><A HREF="https://vitest.dev" TAGS="测试">Vitest</A>
  </DL>
</DL>`;

    const stats = await BM.importBookmarksHTML(html, { dryRun: true });
    expect(stats).toEqual({ folders: 1, bookmarks: 1, merged: 1, skipped: 0 });
    expect(chrome.bookmarks.create).not.toHaveBeenCalled();
    expect(chrome.storage.local.set).not.toHaveBeenCalled();
  });

  it('真实导入跳过原生同步目录 URL，并按批量合并保留既有书签标签', async () => {
    store.bmFixedTags = ['代码托管', '开源', '测试', '其他'];
    store.bmTags = {
      '101': ['代码托管'],
      '999': ['独立保留标签']
    };
    chrome.bookmarks.getTree.mockResolvedValue([
      {
        id: '0',
        children: [
          {
            id: '1',
            title: '书签栏',
            children: [{ id: '101', title: 'GitHub', url: 'https://github.com/' }]
          },
          {
            id: '2',
            title: '其他书签',
            children: [
              {
                id: 'sync-root',
                title: BM.NATIVE_SYNC_ROOT_TITLE,
                children: [{ id: 'sync-item', title: 'Synced', url: 'https://vitest.dev/' }]
              }
            ]
          }
        ]
      }
    ]);
    const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<DL><p>
  <DT><H3>${BM.NATIVE_SYNC_ROOT_TITLE}</H3>
  <DL><p>
    <DT><A HREF="https://ignored-sync.example" TAGS="不应导入">Sync</A>
  </DL>
  <DT><H3>前端</H3>
  <DL><p>
    <DT><A HREF="https://github.com" TAGS="开源">GitHub</A>
    <DT><A HREF="https://vitest.dev" TAGS="测试">Vitest</A>
  </DL>
</DL>`;

    const stats = await BM.importBookmarksHTML(html);
    expect(stats).toEqual({ folders: 1, bookmarks: 1, merged: 1, skipped: 0 });
    expect(store.bmTags['999']).toEqual(['独立保留标签']);
    expect(store.bmTags['101']).toEqual(['代码托管', '开源']);
    // sync-root 里的同名 URL 不计入已有书签，故 vitest.dev 会被创建为 id='502'（'501' 为文件夹）
    expect(store.bmTags['502']).toEqual(['测试']);
  });
});

import { describe, it, expect, vi, beforeEach } from 'vitest';

function createBookmarkTreeMock(initialRoots) {
  let nextId = 90000;
  const root = { id: '0', title: '', children: structuredClone(initialRoots) };

  const findParentAndIndex = (id, node = root) => {
    for (let i = 0; i < (node.children || []).length; i++) {
      const child = node.children[i];
      if (String(child.id) === String(id)) return { parent: node, index: i, node: child };
      if (!child.url && child.children) {
        const hit = findParentAndIndex(id, child);
        if (hit) return hit;
      }
    }
    return null;
  };

  const findById = (id, node = root) => {
    if (String(node.id) === String(id)) return node;
    for (const child of node.children || []) {
      const hit = findById(id, child);
      if (hit) return hit;
    }
    return null;
  };

  const api = {
    getTree: vi.fn(async () => [structuredClone(root)]),
    getChildren: vi.fn(async id => {
      const node = findById(id);
      if (!node) throw new Error('Not found: ' + id);
      return structuredClone(node.children || []);
    }),
    create: vi.fn(async info => {
      const parent = findById(info.parentId);
      if (!parent || parent.url) throw new Error('Invalid parent: ' + info.parentId);
      const created = {
        id: String(++nextId),
        parentId: String(info.parentId),
        title: info.title || '',
        ...(info.url ? { url: info.url } : { children: [] })
      };
      parent.children = parent.children || [];
      parent.children.push(created);
      return structuredClone(created);
    }),
    move: vi.fn(async (id, dest) => {
      const found = findParentAndIndex(id);
      const target = findById(dest.parentId);
      if (!found || !target || target.url) throw new Error('Invalid move');
      const [moved] = found.parent.children.splice(found.index, 1);
      moved.parentId = String(dest.parentId);
      target.children = target.children || [];
      target.children.push(moved);
      return structuredClone(moved);
    }),
    remove: vi.fn(async id => {
      const found = findParentAndIndex(id);
      if (!found) throw new Error('Not found: ' + id);
      if (!found.node.url && (found.node.children || []).length > 0) {
        throw new Error('Folder not empty');
      }
      found.parent.children.splice(found.index, 1);
    })
  };

  return { root, api, findById };
}

describe('目录重组方案（纯 move + 账号容器识别 + 同步目录保护 + 一键撤销）', () => {
  let BM;
  let store;
  let treeMock;

  beforeEach(async () => {
    vi.resetModules();
    store = {
      bmTags: { '2001': ['代码', 'AI'], '2002': ['娱乐'] },
      bmHiddenIds: ['2002'],
      bmHiddenUrls: ['example.org/secret']
    };
    treeMock = createBookmarkTreeMock([
      // 本地空容器（模拟 Chrome Account Bookmarks 下本地容器为空、账号容器有书签）
      { id: '1', title: '书签栏', folderType: 'bookmarks-bar', syncing: false, children: [] },
      { id: '2', title: '其他书签', folderType: 'other', syncing: false, children: [] },
      // 账号同步容器
      {
        id: '15421',
        title: '书签栏',
        folderType: 'bookmarks-bar',
        syncing: true,
        children: [
          {
            id: '1001',
            parentId: '15421',
            title: 'github.com',
            children: [
              { id: '2001', parentId: '1001', title: 'Repo', url: 'https://github.com/a/b' }
            ]
          },
          { id: '2002', parentId: '15421', title: 'Secret', url: 'https://example.org/secret' }
        ]
      },
      {
        id: '15422',
        title: '其他书签',
        folderType: 'other',
        syncing: true,
        children: [
          {
            id: '1999',
            parentId: '15422',
            title: '书签管家同步数据（请勿修改）',
            children: [
              { id: '19991', parentId: '1999', title: 'BMN1|D|dev1', children: [] }
            ]
          }
        ]
      }
    ]);

    globalThis.chrome = {
      bookmarks: treeMock.api,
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
          }),
          remove: vi.fn(async keys => {
            const list = Array.isArray(keys) ? keys : [keys];
            list.forEach(k => delete store[k]);
          })
        }
      },
      runtime: { sendMessage: vi.fn().mockResolvedValue({}) }
    };

    await import('../js/constants.js');
    await import('../js/rules-data.js');
    await import('../js/lib.js');
    BM = globalThis.BM;
  });

  it('在存在本地与账号双套容器时，准确识别账号同步域、纯 move 保留标签与隐藏，且不触碰同步目录', async () => {
    const plan = {
      format: 'bm-folder-reorg-v1',
      pruneEmptyFolders: true,
      ensureFolders: [
        { root: 'bookmark_bar', path: ['开发技术', '代码与开源'] },
        { root: 'bookmark_bar', path: ['预留空夹', '二级空夹'] },
        { root: 'other', path: ['私密收纳'] }
      ],
      moves: [
        { id: '2001', urlKey: 'github.com/a/b', root: 'bookmark_bar', path: ['开发技术', '代码与开源'] },
        { id: '2002', urlKey: 'example.org/secret', root: 'other', path: ['私密收纳'] }
      ]
    };

    const preview = await BM.applyFolderReorgPlan(plan, { dryRun: true });
    expect(preview.syncDomain).toBe('account');
    expect(preview.willMove).toBe(2);
    expect(preview.newFolders).toBe(5);
    expect(preview.pruneFolders).toBe(1);

    const res = await BM.applyFolderReorgPlan(plan, { dryRun: false });
    expect(res.moved).toBe(2);
    expect(res.prunedFolders).toBe(1);
    expect(res.failed).toBe(0);

    // 确认移入了账号容器而非本地容器
    expect(treeMock.findById('1').children).toHaveLength(0);
    expect(treeMock.findById('2').children).toHaveLength(0);
    expect(treeMock.findById('15421').children.map(c => c.title)).toEqual(['开发技术', '预留空夹']);
    expect(treeMock.findById('15422').children.map(c => c.title)).toEqual([
      '书签管家同步数据（请勿修改）',
      '私密收纳'
    ]);
    // 确认旧碎片夹 github.com 已清理，书签 ID、标签与隐藏状态原封不动
    expect(treeMock.findById('1001')).toBeNull();
    expect(treeMock.findById('2001').id).toBe('2001');
    expect(store.bmTags['2001']).toEqual(['代码', 'AI']);
    expect(store.bmHiddenIds).toEqual(['2002']);

    // 验证一键撤销恢复原目录结构，并清理掉 ensureFolders 建出的空目录
    const rollbackRec = await BM.getLastFolderReorgRollback();
    expect(rollbackRec).toBeTruthy();
    const rb = await BM.rollbackLastFolderReorg();
    expect(rb.moved).toBe(2);
    expect(treeMock.findById('15421').children.map(c => c.title)).toEqual([
      'github.com',
      'Secret'
    ]);
    expect(treeMock.findById('15422').children.map(c => c.title)).toEqual([
      '书签管家同步数据（请勿修改）'
    ]);
    expect(await BM.getLastFolderReorgRollback()).toBeNull();
  });

  it('拒绝包含同步数据目录名称或非数组 path 的非法方案', () => {
    expect(() =>
      BM.parseFolderReorgPlan({
        format: 'bm-folder-reorg-v1',
        moves: [{ id: '2001', root: 'other', path: ['书签管家同步数据（请勿修改）'] }]
      })
    ).toThrow(/受保护/);

    expect(() =>
      BM.parseFolderReorgPlan({
        format: 'bm-folder-reorg-v1',
        moves: [{ id: '2001', root: 'bookmark_bar', path: '开发技术/AI' }]
      })
    ).toThrow(/必须为字符串数组/);
  });

  it('两阶段匹配：相同 URL 的两条书签在部分 ID 漂移时不会互相抢占', async () => {
    // 树中额外放入一条同 URL 书签（ID 漂移为 2099，与原 2001 同 URL）
    await treeMock.api.create({
      parentId: '15421',
      title: 'Repo Copy',
      url: 'https://github.com/a/b'
    });
    const added = treeMock.findById('15421').children.find(c => c.title === 'Repo Copy');

    const plan = {
      format: 'bm-folder-reorg-v1',
      moves: [
        // 排在前面但 ID 已漂移：不应抢走后面精确命中 id='2001' 的书签
        { id: '99999', urlKey: 'github.com/a/b', root: 'bookmark_bar', path: ['目录A'] },
        { id: '2001', urlKey: 'github.com/a/b', root: 'bookmark_bar', path: ['目录B'] }
      ]
    };

    const res = await BM.applyFolderReorgPlan(plan, { dryRun: false });
    expect(res.moved).toBe(2);

    const dirA = treeMock.findById('15421').children.find(c => c.title === '目录A');
    const dirB = treeMock.findById('15421').children.find(c => c.title === '目录B');
    expect(dirA.children.map(c => c.id)).toEqual([added.id]);
    expect(dirB.children.map(c => c.id)).toEqual(['2001']);
  });

  it('混合容器（本地 + 账号同时有书签）撤销时精准归位回各自的原始根容器', async () => {
    const localItem = await treeMock.api.create({
      parentId: '1',
      title: 'Local Note',
      url: 'https://local.example/note'
    });

    const plan = {
      format: 'bm-folder-reorg-v1',
      moves: [
        { id: '2001', urlKey: 'github.com/a/b', root: 'bookmark_bar', path: ['整理'] },
        { id: '2002', urlKey: 'example.org/secret', root: 'bookmark_bar', path: ['整理'] },
        { id: localItem.id, urlKey: 'local.example/note', root: 'bookmark_bar', path: ['整理'] }
      ]
    };

    const res = await BM.applyFolderReorgPlan(plan, { dryRun: false });
    expect(res.moved).toBe(3);
    expect(treeMock.findById('1').children).toHaveLength(0);

    // 撤销后，原本在本地书签栏 (id='1') 的书签必须回到 id='1'，而非误入账号容器 id='15421'
    const rb = await BM.rollbackLastFolderReorg();
    expect(rb.moved).toBe(3);
    expect(treeMock.findById('1').children.map(c => c.id)).toEqual([localItem.id]);
    expect(treeMock.findById('15421').children.some(c => c.id === '2002')).toBe(true);
  });

  it('重复执行零变动方案不会覆盖上一次有效的回滚快照，且根容器回退不重复计数新建目录', async () => {
    // 无 synced 容器时回退到 other：同路径在 other 与 synced 不应重复计数
    const fallbackPreview = await BM.applyFolderReorgPlan(
      {
        format: 'bm-folder-reorg-v1',
        ensureFolders: [
          { root: 'other', path: ['共享目录'] },
          { root: 'synced', path: ['共享目录'] }
        ],
        moves: []
      },
      { dryRun: true }
    );
    expect(fallbackPreview.newFolders).toBe(1);

    const plan = {
      format: 'bm-folder-reorg-v1',
      moves: [{ id: '2001', urlKey: 'github.com/a/b', root: 'bookmark_bar', path: ['已整理'] }]
    };
    await BM.applyFolderReorgPlan(plan, { dryRun: false });
    const firstRollback = await BM.getLastFolderReorgRollback();
    expect(firstRollback.movedCount).toBe(1);

    // 再次执行相同方案（willMove === 0, created === 0），不能覆盖原有有效回滚快照
    const second = await BM.applyFolderReorgPlan(plan, { dryRun: false });
    expect(second.moved).toBe(0);
    expect(second.unchanged).toBe(1);
    const afterSecond = await BM.getLastFolderReorgRollback();
    expect(afterSecond).toEqual(firstRollback);
  });

  it('撤销部分失败时保留剩余失败项快照以支持重试，且并发实执行触发互斥锁', async () => {
    const plan = {
      format: 'bm-folder-reorg-v1',
      moves: [
        { id: '2001', urlKey: 'github.com/a/b', root: 'bookmark_bar', path: ['归档'] },
        { id: '2002', urlKey: 'example.org/secret', root: 'bookmark_bar', path: ['归档'] }
      ]
    };
    await BM.applyFolderReorgPlan(plan, { dryRun: false });

    // 模拟撤销时 2002 首次移动失败
    const origMove = treeMock.api.move.getMockImplementation();
    let failOnce = true;
    treeMock.api.move.mockImplementation(async (id, dest) => {
      if (String(id) === '2002' && failOnce) {
        failOnce = false;
        throw new Error('Transient move error');
      }
      return origMove(id, dest);
    });

    const rb1 = await BM.rollbackLastFolderReorg();
    expect(rb1.moved).toBe(1);
    expect(rb1.failed).toBe(1);

    // 快照应保留且只剩失败项 2002
    const remaining = await BM.getLastFolderReorgRollback();
    expect(remaining).toBeTruthy();
    expect(remaining.plan.moves.map(m => m.id)).toEqual(['2002']);

    // 重试撤销成功并清空快照
    const rb2 = await BM.rollbackLastFolderReorg();
    expect(rb2.moved).toBe(1);
    expect(rb2.failed).toBe(0);
    expect(await BM.getLastFolderReorgRollback()).toBeNull();

    // 验证单飞互斥锁：并发触发两次实执行时第二次被拒绝
    let releaseFirst;
    const gate = new Promise(resolve => {
      releaseFirst = resolve;
    });
    treeMock.api.getTree.mockImplementationOnce(async () => {
      await gate;
      return [structuredClone(treeMock.root)];
    });
    const firstRun = BM.applyFolderReorgPlan(plan, { dryRun: false });
    await expect(BM.applyFolderReorgPlan(plan, { dryRun: false })).rejects.toThrow(/正在执行/);
    releaseFirst();
    await firstRun;
  });
});

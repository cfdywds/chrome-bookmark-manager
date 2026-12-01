import { beforeEach, describe, expect, it, vi } from 'vitest';

function createClassList() {
  const classes = new Set();
  return {
    add(...names) {
      names.forEach(name => classes.add(name));
    },
    remove(...names) {
      names.forEach(name => classes.delete(name));
    },
    toggle(name, force) {
      const on = force === undefined ? !classes.has(name) : !!force;
      if (on) classes.add(name);
      else classes.delete(name);
      return on;
    },
    contains(name) {
      return classes.has(name);
    }
  };
}

function createFakeElement(opts = {}) {
  const listeners = Object.create(null);
  const el = {
    parent: null,
    children: [],
    dataset: { ...(opts.dataset || {}) },
    textContent: opts.textContent || '',
    style: {},
    classList: createClassList(),
    rect: opts.rect || { top: 0, left: 0, height: 40, width: 300 },
    getBoundingClientRect() {
      return el.rect;
    },
    appendChild(child) {
      child.parent = el;
      el.children.push(child);
      return child;
    },
    addEventListener(type, handler) {
      (listeners[type] = listeners[type] || []).push(handler);
    },
    async dispatch(type, event) {
      const list = listeners[type] || [];
      for (const fn of list) {
        await fn(event);
      }
    },
    closest(selector) {
      const wants = selector.split(',').map(s => s.trim());
      let cur = el;
      while (cur) {
        if (wants.some(sel => matchesSelector(cur, sel))) return cur;
        cur = cur.parent;
      }
      return null;
    },
    querySelector(selector) {
      return findInSubtree(el, selector, true);
    },
    querySelectorAll(selector) {
      return findInSubtree(el, selector, false);
    }
  };
  (opts.classes || []).forEach(c => el.classList.add(c));
  return el;
}

function matchesSelector(el, selector) {
  if (selector.startsWith('#')) return el.id === selector.slice(1);
  const parts = selector.split('.').filter(Boolean);
  return parts.length > 0 && parts.every(cls => el.classList.contains(cls));
}

function findInSubtree(root, selector, firstOnly) {
  const wants = selector.split(',').map(s => s.trim());
  const out = [];
  function walk(node) {
    for (const child of node.children) {
      if (wants.some(sel => matchesSelector(child, sel))) {
        out.push(child);
        if (firstOnly) return true;
      }
      if (walk(child) && firstOnly) return true;
    }
    return false;
  }
  walk(root);
  return firstOnly ? out[0] || null : out;
}

describe('popup 拖拽排序与标签投放 (popup-dnd)', () => {
  let contentEl;
  let folderById;
  let itemsById;
  let childrenMap;
  let mergeTagsBatch;
  let moveMock;
  let toastMock;
  let refreshMock;
  let state;

  beforeEach(async () => {
    vi.resetModules();
    contentEl = createFakeElement();
    contentEl.id = 'content';

    folderById = new Map([
      ['1', { id: '1', parentId: '0', title: '书签栏' }],
      ['f1', { id: 'f1', parentId: '1', title: '技术' }],
      ['f2', { id: 'f2', parentId: 'f1', title: '前端' }]
    ]);
    itemsById = new Map([
      ['b1', { id: 'b1', parentId: '1', title: 'MDN', tags: ['文档'] }],
      ['b2', { id: 'b2', parentId: '1', title: 'Vue', tags: ['框架', '未分类'] }],
      ['b3', { id: 'b3', parentId: '1', title: 'React', tags: ['框架'] }]
    ]);
    childrenMap = {
      '1': [{ id: 'b1' }, { id: 'b2' }, { id: 'b3' }]
    };

    state = { currentTab: 'organize', orgView: 'tags' };
    mergeTagsBatch = vi.fn().mockResolvedValue(undefined);
    moveMock = vi.fn().mockResolvedValue({});
    toastMock = vi.fn();
    refreshMock = vi.fn().mockResolvedValue(undefined);

    globalThis.document = {
      querySelector: sel => (sel === '#content' ? contentEl : findInSubtree(contentEl, sel, true)),
      querySelectorAll: sel => findInSubtree(contentEl, sel, false)
    };
    globalThis.chrome = {
      bookmarks: {
        getChildren: vi.fn(async parentId => childrenMap[String(parentId)] || []),
        move: moveMock
      }
    };
    globalThis.BM = {
      FALLBACK_TAG: '未分类',
      mergeTagsBatch
    };

    await import('../js/popup-dnd.js');
    globalThis.BMPopupDnd.bindDrag({
      contentEl,
      getData: () => ({ folderTree: { folderById } }),
      getItemById: id => itemsById.get(String(id)),
      getCurrentTab: () => state.currentTab,
      getOrgView: () => state.orgView,
      toast: toastMock,
      refresh: refreshMock,
      ensureFolder: vi.fn().mockResolvedValue('1')
    });
  });

  function makeEvent(target, clientY = 0) {
    return {
      target,
      clientY,
      dataTransfer: { setData: vi.fn(), dropEffect: '', effectAllowed: '' },
      preventDefault: vi.fn()
    };
  }

  it('在标签视图将书签拖放到标签分组头上时调用 BM.mergeTagsBatch 附加标签', async () => {
    const row1 = createFakeElement({ classes: ['row', 'clickable', 'draggable'], dataset: { id: 'b1' } });
    const handle1 = createFakeElement({ classes: ['drag-handle'] });
    row1.appendChild(handle1);
    const group = createFakeElement({ classes: ['group'], dataset: { group: 'tag-工作' } });
    const head = createFakeElement({ classes: ['group-head'] });
    const gname = createFakeElement({ classes: ['g-name'], textContent: '#工作' });
    head.appendChild(gname);
    group.appendChild(head);
    contentEl.appendChild(row1);
    contentEl.appendChild(group);

    await contentEl.dispatch('dragstart', makeEvent(handle1));
    await contentEl.dispatch('drop', makeEvent(gname));

    expect(mergeTagsBatch).toHaveBeenCalledWith({ b1: ['工作'] });
    expect(moveMock).not.toHaveBeenCalled();
  });

  it('在标签视图将书签拖放到另一书签行时仅继承非兜底标签', async () => {
    const row1 = createFakeElement({ classes: ['row', 'clickable', 'draggable'], dataset: { id: 'b1' } });
    const handle1 = createFakeElement({ classes: ['drag-handle'] });
    row1.appendChild(handle1);
    const row2 = createFakeElement({
      classes: ['row', 'clickable', 'draggable'],
      dataset: { id: 'b2' },
      rect: { top: 100, height: 40 }
    });
    contentEl.appendChild(row1);
    contentEl.appendChild(row2);

    await contentEl.dispatch('dragstart', makeEvent(handle1));
    await contentEl.dispatch('drop', makeEvent(row2, 110));

    expect(mergeTagsBatch).toHaveBeenCalledWith({ b1: ['框架'] });
  });

  it('同父目录书签拖放到最后一个兄弟行下半部分时会移动到末尾', async () => {
    state.currentTab = 'all';
    state.orgView = 'folders';

    const row1 = createFakeElement({ classes: ['row', 'clickable', 'draggable'], dataset: { id: 'b1' } });
    const handle1 = createFakeElement({ classes: ['drag-handle'] });
    row1.appendChild(handle1);
    const row3 = createFakeElement({
      classes: ['row', 'clickable', 'draggable'],
      dataset: { id: 'b3' },
      rect: { top: 200, height: 40 }
    });
    contentEl.appendChild(row1);
    contentEl.appendChild(row3);

    await contentEl.dispatch('dragstart', makeEvent(handle1));
    await contentEl.dispatch('drop', makeEvent(row3, 235));

    expect(moveMock).toHaveBeenCalledWith('b1', { parentId: '1', index: 2 });
  });

  it('禁止将文件夹拖放到自身或后代文件夹中', async () => {
    state.currentTab = 'organize';
    state.orgView = 'folders';

    const folderRow = createFakeElement({
      classes: ['row', 'clickable', 'draggable'],
      dataset: { id: 'f1', type: 'folder' },
      rect: { top: 0, height: 40 }
    });
    const handle = createFakeElement({ classes: ['drag-handle'] });
    folderRow.appendChild(handle);
    const childRow = createFakeElement({
      classes: ['row', 'clickable', 'draggable'],
      dataset: { id: 'f2', type: 'folder' },
      rect: { top: 50, height: 40 }
    });
    contentEl.appendChild(folderRow);
    contentEl.appendChild(childRow);

    await contentEl.dispatch('dragstart', makeEvent(handle));
    const overEvent = makeEvent(childRow, 60);
    await contentEl.dispatch('dragover', overEvent);
    expect(overEvent.dataTransfer.dropEffect).toBe('none');

    await contentEl.dispatch('drop', makeEvent(childRow, 60));
    expect(moveMock).not.toHaveBeenCalled();
    expect(toastMock).toHaveBeenCalledWith('不能将文件夹移动到自身或其子文件夹下', 'warn');
  });
});

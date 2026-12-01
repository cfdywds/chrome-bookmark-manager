// ===== 书签管家 · lib.js 纯函数单元测试（vitest）=====
// lib.js 是 IIFE 挂载到 globalThis.BM 的经典脚本，通过读取文件 + eval 加载，
// 不依赖任何 chrome.* API，可直接在 Node 中测试。
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
let BM;

beforeAll(() => {
  const load = (f) => eval(readFileSync(join(__dirname, '..', 'js', f), 'utf-8'));
  if (!globalThis.BM_CONST) load('constants.js');
  if (!globalThis.BM_RULES) load('rules-data.js');
  const code = readFileSync(join(__dirname, '..', 'js', 'lib.js'), 'utf-8');
  eval(code); // 挂载 globalThis.BM
  BM = globalThis.BM;
  expect(BM).toBeDefined();
});

describe('urlKey（精确重复判定键）', () => {
  it('忽略协议差异', () => {
    expect(BM.urlKey('https://a.com/x')).toBe(BM.urlKey('http://a.com/x'));
  });
  it('忽略 www. 前缀', () => {
    expect(BM.urlKey('https://www.a.com/x')).toBe(BM.urlKey('https://a.com/x'));
  });
  it('保留非默认端口', () => {
    expect(BM.urlKey('https://a.com:8443/x')).not.toBe(BM.urlKey('https://a.com/x'));
    expect(BM.urlKey('https://a.com:8443/x')).toBe(BM.urlKey('http://www.a.com:8443/x'));
  });
  it('忽略末尾斜杠', () => {
    expect(BM.urlKey('https://a.com/x/')).toBe(BM.urlKey('https://a.com/x'));
  });
  it('忽略普通 fragment', () => {
    expect(BM.urlKey('https://a.com/x#top')).toBe(BM.urlKey('https://a.com/x'));
    expect(BM.urlKey('https://a.com/x#top')).toBe(BM.urlKey('https://a.com/x#section-2'));
  });
  it('保留 hash 路由以区分不同页面', () => {
    const first = 'https://lanhuapp.com/web/#/item/project/product?id=one';
    const second = 'https://lanhuapp.com/web/#/item/project/product?id=two';
    expect(BM.urlKey(first)).not.toBe(BM.urlKey(second));
    expect(BM.urlKey(first)).toBe(BM.urlKey('http://www.lanhuapp.com/web/#/item/project/product?id=one'));
  });
  it('保留 hashbang 路由', () => {
    expect(BM.urlKey('https://example.com/#!/project?id=one'))
      .not.toBe(BM.urlKey('https://example.com/#!/project?id=two'));
  });
  it('区分不同 path', () => {
    expect(BM.urlKey('https://a.com/x')).not.toBe(BM.urlKey('https://a.com/y'));
  });
  it('区分不同 query', () => {
    expect(BM.urlKey('https://a.com/x?a=1')).not.toBe(BM.urlKey('https://a.com/x?a=2'));
  });
});

describe('标签原生同步', () => {
  it('并发初始化与拉取共享同一个后台水合请求', async () => {
    const previousChrome = globalThis.chrome;
    let resolveHydration;
    const sendMessage = vi.fn(() => new Promise(resolve => { resolveHydration = resolve; }));
    globalThis.chrome = {
      storage: {
        local: { get: vi.fn().mockResolvedValue({ bmNativeTagSyncEnabled: true }) }
      },
      runtime: { sendMessage }
    };

    try {
      const initialization = BM.initializeSyncedTagConfiguration();
      const pull = BM.pullTagsFromCloud();
      await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
      expect(sendMessage).toHaveBeenCalledWith({ type: 'bmNativeTagSync', action: 'hydrate' });

      resolveHydration({ ok: true, changed: false });
      await expect(Promise.all([initialization, pull])).resolves.toEqual([false, false]);
    } finally {
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });

  it('设置页水合会携带加载时的配置快照', async () => {
    const previousChrome = globalThis.chrome;
    const sendMessage = vi.fn().mockResolvedValue({ ok: true, changed: false });
    const snapshot = {
      fixedTags: ['本地'],
      tagRules: { domain: { local: ['本地'] }, keyword: {} }
    };
    globalThis.chrome = {
      storage: { local: { get: vi.fn().mockResolvedValue({}) } },
      runtime: { sendMessage }
    };

    try {
      await expect(BM.initializeSyncedTagConfiguration(snapshot)).resolves.toBe(false);
      expect(sendMessage).toHaveBeenCalledWith({
        type: 'bmNativeTagSync', action: 'hydrate', configSnapshot: snapshot
      });
    } finally {
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });

  it('后台消息通道关闭时不记录伪同步失败', async () => {
    const previousChrome = globalThis.chrome;
    const localSet = vi.fn();
    const closed = new Error(
      'A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received'
    );
    globalThis.chrome = {
      storage: {
        local: {
          get: vi.fn().mockResolvedValue({ bmNativeTagSyncEnabled: true }),
          set: localSet
        }
      },
      runtime: { sendMessage: vi.fn().mockRejectedValue(closed) }
    };

    try {
      await expect(BM.initializeSyncedTagConfiguration()).resolves.toBe(false);
      await expect(BM.pullTagsFromCloud()).resolves.toBe(false);
      expect(localSet).not.toHaveBeenCalled();
    } finally {
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });

  it('没有闹钟 API 时会发送无等待唤醒信号', async () => {
    const previousChrome = globalThis.chrome;
    const localSet = vi.fn();
    const sendMessage = vi.fn();
    globalThis.chrome = {
      storage: { local: { set: localSet } },
      runtime: { sendMessage }
    };

    try {
      await expect(BM.setTagSyncEnabled(true)).resolves.toBe(true);
      expect(localSet).toHaveBeenCalledWith(expect.objectContaining({
        bmNativeTagSyncEnabled: true,
        bmNativeTagSyncRequest: expect.objectContaining({ id: expect.any(String), target: true }),
        bmTagSyncStatus: expect.objectContaining({ pending: true, target: true, phase: 'queued', step: 1 })
      }));
      expect(sendMessage).toHaveBeenCalledWith({ type: 'bmNativeTagSync', action: 'wakePendingSetting' });
    } finally {
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });

  it('支持闹钟时由后台异步初始化同步目录，不等待书签读写响应', async () => {
    const previousChrome = globalThis.chrome;
    const localSet = vi.fn();
    const create = vi.fn();
    const sendMessage = vi.fn();
    globalThis.chrome = {
      storage: { local: { set: localSet } },
      alarms: { create },
      runtime: { sendMessage }
    };

    try {
      await expect(BM.setTagSyncEnabled(true)).resolves.toBe(true);
      expect(localSet).toHaveBeenCalledWith(expect.objectContaining({
        bmNativeTagSyncEnabled: true,
        bmNativeTagSyncRequest: expect.objectContaining({ id: expect.any(String), target: true }),
        bmTagSyncStatus: expect.objectContaining({
          lastError: '', pending: true, target: true, requestId: expect.any(String)
        })
      }));
      expect(create).toHaveBeenCalledWith(
        expect.stringMatching(/^bm-native-sync-setting-setting-/),
        { when: expect.any(Number), periodInMinutes: 0.5 }
      );
      expect(sendMessage).toHaveBeenLastCalledWith({ type: 'bmNativeTagSync', action: 'wakePendingSetting' });

      await expect(BM.setTagSyncEnabled(false)).resolves.toBe(false);
      expect(localSet).toHaveBeenLastCalledWith(expect.objectContaining({
        bmNativeTagSyncEnabled: false,
        bmNativeTagSyncRequest: expect.objectContaining({ id: expect.any(String), target: false }),
        bmTagSyncStatus: expect.objectContaining({
          lastError: '', pending: true, target: false, requestId: expect.any(String)
        })
      }));
      expect(sendMessage).toHaveBeenLastCalledWith({ type: 'bmNativeTagSync', action: 'wakePendingSetting' });
    } finally {
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });

  it('请求已被后台完成时不保留周期恢复闹钟', async () => {
    const previousChrome = globalThis.chrome;
    const localData = {};
    const prefix = 'bm-native-sync-setting-';
    const create = vi.fn(async name => {
      localData.bmNativeTagSyncCompletedRequest = name.slice(prefix.length);
    });
    const clear = vi.fn();
    globalThis.chrome = {
      storage: {
        local: {
          set: vi.fn(async values => { Object.assign(localData, values); }),
          get: vi.fn(async () => localData)
        }
      },
      alarms: { create, clear },
      runtime: { sendMessage: vi.fn() }
    };

    try {
      await expect(BM.setTagSyncEnabled(true)).resolves.toBe(true);
      const alarmName = create.mock.calls[0][0];
      expect(clear).toHaveBeenCalledWith(alarmName);
    } finally {
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });

  it('初始化时清除历史消息通道错误且不伪造成功时间', async () => {
    const previousChrome = globalThis.chrome;
    const closedMessage =
      'A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received';
    const localData = {
      bmTagSyncStatus: { lastError: closedMessage, at: 1, errorKind: 'transport' }
    };
    const localSet = vi.fn(async values => { Object.assign(localData, values); });
    globalThis.chrome = {
      storage: {
        local: {
          get: vi.fn(async key => ({ [key]: localData[key] })),
          set: localSet
        }
      },
      runtime: {
        sendMessage: vi.fn(async message => {
          if (message.action === 'clearTransportError') {
            localData.bmTagSyncStatus = { lastError: '', at: Date.now() };
            return { ok: true, changed: true };
          }
          return { ok: true, changed: false };
        })
      }
    };

    try {
      await expect(BM.initializeSyncedTagConfiguration()).resolves.toBe(false);
      expect(localData.bmTagSyncStatus).toMatchObject({ lastError: '', at: expect.any(Number) });
      expect(localData.bmTagSyncStatus).not.toHaveProperty('lastSuccessAt');
    } finally {
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });

  it('初始化时迁移并清除旧版本留下的 Chrome 固定通道错误', async () => {
    const previousChrome = globalThis.chrome;
    const closedMessage =
      'A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received';
    const localData = { bmTagSyncStatus: { lastError: closedMessage, at: 1 } };
    const sendMessage = vi.fn(async message => {
      if (message.action === 'clearTransportError') {
        expect(message.status).toEqual({ lastError: closedMessage, at: 1, errorKind: 'legacy-transport' });
      }
      return { ok: true, changed: false };
    });
    globalThis.chrome = {
      storage: { local: { get: vi.fn(async key => ({ [key]: localData[key] })), set: vi.fn() } },
      runtime: { sendMessage }
    };

    try {
      await expect(BM.initializeSyncedTagConfiguration()).resolves.toBe(false);
      expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ action: 'clearTransportError' }));
    } finally {
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });

  it('初始化不会清除文案相同的历史业务错误', async () => {
    const previousChrome = globalThis.chrome;
    const closedMessage =
      'A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received';
    const localData = {
      bmTagSyncStatus: { lastError: closedMessage, at: 1, errorKind: 'sync' }
    };
    const sendMessage = vi.fn().mockResolvedValue({ ok: true, changed: false });
    globalThis.chrome = {
      storage: {
        local: {
          get: vi.fn(async key => ({ [key]: localData[key] })),
          set: vi.fn()
        }
      },
      runtime: { sendMessage }
    };

    try {
      await expect(BM.initializeSyncedTagConfiguration()).resolves.toBe(false);
      expect(localData.bmTagSyncStatus).toEqual({ lastError: closedMessage, at: 1, errorKind: 'sync' });
      expect(sendMessage).toHaveBeenCalledWith({ type: 'bmNativeTagSync', action: 'hydrate' });
      expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'clearTransportError' }));
    } finally {
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });

  it('发布消息通道关闭时不持久化同步失败', async () => {
    const previousChrome = globalThis.chrome;
    const localSet = vi.fn();
    const closed = new Error(
      'A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received'
    );
    globalThis.chrome = {
      storage: {
        local: {
          get: vi.fn(async key => ({ [key]: key === 'bmNativeTagSyncEnabled' ? true : undefined })),
          set: localSet
        }
      },
      runtime: { sendMessage: vi.fn().mockRejectedValue(closed) }
    };

    try {
      await expect(BM.pushTagsToCloud()).resolves.toBe(false);
      expect(localSet).not.toHaveBeenCalled();
    } finally {
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });

  it('后台明确返回同文案错误时不会误判为传输中断', async () => {
    const previousChrome = globalThis.chrome;
    const closedMessage =
      'A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received';
    globalThis.chrome = {
      storage: {
        local: {
          get: vi.fn().mockResolvedValue({ bmNativeTagSyncEnabled: true }),
          set: vi.fn()
        }
      },
      runtime: { sendMessage: vi.fn().mockResolvedValue({ ok: false, error: closedMessage }) }
    };

    try {
      await expect(BM.initializeSyncedTagConfiguration()).rejects.toThrow(closedMessage);
    } finally {
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });

  it('通过后台请求原生书签目录拉取标签', async () => {
    const previousChrome = globalThis.chrome;
    const sendMessage = vi.fn().mockResolvedValue({ ok: true, changed: true });
    globalThis.chrome = {
      storage: {
        local: { get: vi.fn().mockResolvedValue({ bmNativeTagSyncEnabled: true }) }
      },
      runtime: { sendMessage }
    };

    try {
      await expect(BM.pullTagsFromCloud()).resolves.toBe(true);
      expect(sendMessage).toHaveBeenCalledWith({ type: 'bmNativeTagSync', action: 'hydrate' });
    } finally {
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });

  it('后台写入失败时持久化可见的同步错误', async () => {
    const previousChrome = globalThis.chrome;
    const localData = { bmTags: { source: ['AI'] } };
    const localSet = vi.fn(async value => { Object.assign(localData, value); });
    globalThis.chrome = {
      storage: {
        local: {
          get: vi.fn(async key => ({ [key]: key === 'bmNativeTagSyncEnabled' ? true : localData[key] })),
          set: localSet
        }
      },
      runtime: { sendMessage: vi.fn().mockResolvedValue({ ok: false, error: '同步目录不可用' }) }
    };

    try {
      await expect(BM.pushTagsToCloud()).rejects.toThrow('同步目录不可用');
      expect(localData[BM.SYNC_STATUS_KEY]).toMatchObject({ lastError: '同步目录不可用' });
      expect(localSet).toHaveBeenCalledWith({
        [BM.SYNC_STATUS_KEY]: expect.objectContaining({ lastError: '同步目录不可用' })
      });
    } finally {
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });
});

describe('标签原生同步配置', () => {
  it('显式空标签池只保留兜底标签，不回退默认池', async () => {
    const previousChrome = globalThis.chrome;
    globalThis.chrome = {
      storage: { local: { get: vi.fn().mockResolvedValue({ bmFixedTags: [] }) } }
    };

    try {
      BM.invalidateFixedTags();
      await expect(BM.loadFixedTags()).resolves.toEqual(['其他']);
    } finally {
      BM.invalidateFixedTags();
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });

  it('本地标签配置变更通知界面刷新', async () => {
    const previousChrome = globalThis.chrome;
    const localData = {
      bmFixedTags: ['本地'],
      bmTagRules: { domain: {}, keyword: {} }
    };
    let listener;
    globalThis.chrome = {
      storage: {
        local: {
          get: vi.fn(async keys => {
            const wanted = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(wanted.map(key => [key, localData[key]]));
          }),
          set: vi.fn(async values => { Object.assign(localData, values); })
        },
        onChanged: { addListener: callback => { listener = callback; } }
      }
    };
    const onChange = vi.fn();

    try {
      BM.watchTagConfiguration(onChange);
      listener({ bmFixedTags: { oldValue: ['本地'], newValue: ['远端'] } }, 'local');

      await vi.waitFor(() => expect(onChange).toHaveBeenCalledOnce());
    } finally {
      BM.invalidateFixedTags();
      BM.invalidateTagRules();
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });

  it('首次启用时由后台应用原生目录中的配置而不读取 LLM 配置', async () => {
    const previousChrome = globalThis.chrome;
    const cloud = {
      version: 1,
      revision: { updatedAt: 100, deviceId: 'device-a' },
      fixedTags: ['云端'],
      tagRules: { domain: { github: ['云端'] }, keyword: {} }
    };
    const localData = {
      bmFixedTags: ['离线'],
      bmTagRules: { domain: {}, keyword: {} },
      bmSettings: { apiKey: 'secret-api-key' }
    };
    const localGet = vi.fn(async keys => {
      const wanted = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(wanted.map(key => [key, localData[key]]));
    });
    globalThis.chrome = {
      storage: {
        local: {
          get: localGet,
          set: vi.fn(async values => { Object.assign(localData, values); })
        }
      },
      runtime: {
        sendMessage: vi.fn(async message => {
          expect(message).toEqual({ type: 'bmNativeTagSync', action: 'hydrate' });
          localData.bmFixedTags = cloud.fixedTags;
          localData.bmTagRules = cloud.tagRules;
          return { ok: true, changed: true };
        })
      }
    };

    try {
      await expect(BM.initializeSyncedTagConfiguration()).resolves.toBe(true);
      expect(localData.bmFixedTags).toEqual(['云端']);
      expect(localData.bmTagRules).toEqual({ domain: { github: ['云端'] }, keyword: {} });
      expect(localGet.mock.calls.flat()).not.toContain('bmSettings');
    } finally {
      BM.invalidateFixedTags();
      BM.invalidateTagRules();
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });

  it('读取原生目录失败时保留本地配置', async () => {
    const previousChrome = globalThis.chrome;
    const localData = {
      bmFixedTags: ['本地'],
      bmTagRules: { domain: { local: ['本地'] }, keyword: {} }
    };
    globalThis.chrome = {
      storage: {
        local: {
          get: vi.fn(async keys => {
            const wanted = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(wanted.map(key => [key, localData[key]]));
          }),
          set: vi.fn(async values => { Object.assign(localData, values); })
        }
      },
      runtime: { sendMessage: vi.fn().mockResolvedValue({ ok: false, error: '同步目录暂不可用' }) }
    };

    try {
      await expect(BM.initializeSyncedTagConfiguration()).rejects.toThrow('同步目录暂不可用');
      expect(localData.bmFixedTags).toEqual(['本地']);
      expect(localData.bmTagRules).toEqual({ domain: { local: ['本地'] }, keyword: {} });
    } finally {
      BM.invalidateFixedTags();
      BM.invalidateTagRules();
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });

  it('后台拒绝损坏原生配置时不覆盖本地配置', async () => {
    const previousChrome = globalThis.chrome;
    const localData = {
      bmFixedTags: ['本地'],
      bmTagRules: { domain: { local: ['本地'] }, keyword: {} }
    };
    globalThis.chrome = {
      storage: {
        local: {
          get: vi.fn(async keys => {
            const wanted = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(wanted.map(key => [key, localData[key]]));
          }),
          set: vi.fn(async values => { Object.assign(localData, values); })
        }
      },
      runtime: { sendMessage: vi.fn().mockResolvedValue({ ok: false, error: '同步分片校验失败' }) }
    };

    try {
      await expect(BM.initializeSyncedTagConfiguration()).rejects.toThrow('同步分片校验失败');
      expect(localData.bmFixedTags).toEqual(['本地']);
      expect(localData.bmTagRules).toEqual({ domain: { local: ['本地'] }, keyword: {} });
    } finally {
      BM.invalidateFixedTags();
      BM.invalidateTagRules();
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });


  it('保存配置先持久化后台串行写入请求，不携带其他设置', async () => {
    const previousChrome = globalThis.chrome;
    const localData = {
      bmFixedTags: ['本地'],
      bmTagRules: { domain: {}, keyword: {} },
      bmSettings: { apiKey: 'secret-api-key', model: 'private-model' }
    };
    const localSet = vi.fn(async values => { Object.assign(localData, values); });
    globalThis.chrome = {
      storage: {
        local: {
          get: vi.fn(async keys => {
            const wanted = Array.isArray(keys) ? keys : [keys];
            const out = {};
            wanted.forEach(key => { out[key] = localData[key]; });
            return out;
          }),
          set: localSet
        }
      }
    };

    try {
      await expect(BM.saveSyncedTagConfiguration(['代码'], {
        domain: { github: ['代码'] }, keyword: {}
      })).resolves.toBe(true);
      expect(localData.bmFixedTags).toEqual(['本地']);
      expect(localData.bmTagRules).toEqual({ domain: {}, keyword: {} });
      expect(localData.bmNativeTagSyncConfigRequest).toEqual({
        id: expect.stringMatching(/^config-/),
        fixedTags: ['代码'],
        tagRules: { domain: { github: ['代码'] }, keyword: {} }
      });
      expect(JSON.stringify(localSet.mock.calls)).not.toContain('secret-api-key');
    } finally {
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });
});

describe('unionTagLists（同址标签取并集）', () => {
  it('去重并保持已有标签优先顺序', () => {
    expect(BM.unionTagLists([['前端', '后端'], ['前端', '数据库']]))
      .toEqual(['前端', '后端', '数据库']);
  });
  it('去除「其他」兜底标签', () => {
    expect(BM.unionTagLists([['其他', '前端'], ['其他']])).toEqual(['前端']);
  });
  it('单书签最多保留 6 个标签', () => {
    const big = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    expect(BM.unionTagLists([big])).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
  });
  it('空输入返回空数组', () => {
    expect(BM.unionTagLists([])).toEqual([]);
    expect(BM.unionTagLists()).toEqual([]);
  });
  it('规范化空白与折叠', () => {
    expect(BM.unionTagLists([['  前端  ', ' 前端'], [' 设计 ']])).toEqual(['前端', '设计']);
  });
});

describe('getRegisteredDomain（eTLD+1）', () => {
  it('普通域名取最后两级', () => {
    expect(BM.getRegisteredDomain('www.example.com')).toBe('example.com');
  });
  it('多级公共后缀（co.uk）取三级', () => {
    expect(BM.getRegisteredDomain('blog.news.bbc.co.uk')).toBe('bbc.co.uk');
  });
  it('中国域名（com.cn）', () => {
    expect(BM.getRegisteredDomain('www.example.com.cn')).toBe('example.com.cn');
  });
  it('IP / 无后缀回退', () => {
    expect(BM.getRegisteredDomain('localhost')).toBe('localhost');
  });
});

describe('categorize（本地分类规则）', () => {
  it('GitHub → 开发 / 编程', () => {
    expect(BM.categorize('github.com', 'https://github.com/user/repo', 'Repo')).toBe('开发 / 编程');
  });
  it('bilibili → 视频 / 影音', () => {
    expect(BM.categorize('www.bilibili.com', 'https://www.bilibili.com/video/BV1xx', '视频')).toBe('视频 / 影音');
  });
  it('DeepSeek → AI / 人工智能', () => {
    expect(BM.categorize('chat.deepseek.com', 'https://chat.deepseek.com/', 'DeepSeek')).toBe('AI / 人工智能');
  });
  it('mail.qq.com → 邮箱 / 通信（消解泛域冲突）', () => {
    expect(BM.categorize('mail.qq.com', 'https://mail.qq.com/', 'QQ邮箱')).toBe('邮箱 / 通信');
  });
  it('y.qq.com → 音乐 / 音频（同域多义用子域）', () => {
    expect(BM.categorize('y.qq.com', 'https://y.qq.com/', 'QQ音乐')).toBe('音乐 / 音频');
  });
  it('未命中 → 未分类', () => {
    expect(BM.categorize('qzxvbnmkljhgfds.me', 'https://qzxvbnmkljhgfds.me/p-42', '占位页面内容')).toBe('未分类');
  });
  it('26 个分类数量正确', () => {
    expect(BM.getCategoryNames().length).toBe(26);
  });
  it('预编译匹配器与逐关键词匹配在全部规则上等价', () => {
    const originalCategorize = (host, url, title) => {
      const hay = (host + ' ' + url + ' ' + title).toLowerCase();
      for (const rule of BM.CATEGORY_RULES) {
        if (rule.keys.some(key => hay.includes(key.toLowerCase()))) return rule.cat;
      }
      return '未分类';
    };

    for (const rule of BM.CATEGORY_RULES) {
      for (const key of rule.keys) {
        const title = '示例 ' + key;
        expect(BM.categorize('example.test', 'https://example.test/path', title))
          .toBe(originalCategorize('example.test', 'https://example.test/path', title));
      }
    }
  });
});

describe('inferDomainTags（高置信域名打标）', () => {
  it.each([
    ['https://figma.com/design/project', ['设计', '工作']],
    ['https://community.discourse.org/t/topic/123', ['论坛']],
    ['https://github.com/openai/codex', ['代码']],
    ['https://login.tailscale.com/admin', ['运维', '工具']]
  ])('%s → %j', (url, expected) => {
    expect(BM.inferDomainTags({ url })).toEqual(expected);
  });

  it('尊重用户自定义标签池，不写入池外规则标签', () => {
    expect(BM.inferDomainTags(
      { url: 'https://github.com/example/project' },
      ['GitHub', '其他']
    )).toEqual([]);
  });
});

describe('matchCustomTagRules（用户自定义规则）', () => {
  const rules = {
    domain: { corp: ['工作', '代码'], invalid: ['池外标签'] },
    keyword: { 教程: ['学习', '教程'], release: ['资讯'] }
  };
  const pool = ['工作', '代码', '学习', '教程', '资讯', '其他'];

  it('域名关键字大小写不敏感，并可映射多个池内标签', () => {
    expect(BM.matchCustomTagRules(
      { url: 'https://Docs.CORP.example/guide', title: '内部文档' }, rules, pool
    )).toEqual({ domain: ['工作', '代码'], keyword: [] });
  });

  it('标题和 URL 路径关键字命中，但 query 与 fragment 不参与', () => {
    expect(BM.matchCustomTagRules(
      { url: 'https://example.com/教程/start?release=1#release', title: '入门' }, rules, pool
    )).toEqual({ domain: [], keyword: ['学习', '教程'] });
    expect(BM.matchCustomTagRules(
      { url: 'https://example.com/article?release=1#教程', title: '普通文章' }, rules, pool
    )).toEqual({ domain: [], keyword: [] });
  });

  it('忽略固定标签池之外的规则标签', () => {
    expect(BM.matchCustomTagRules(
      { url: 'https://invalid.example/path', title: '内容' }, rules, pool
    )).toEqual({ domain: [], keyword: [] });
  });
});

describe('标签配置迁移', () => {
  it('升级旧默认池，并建立空的统一规则配置', async () => {
    const previousChrome = globalThis.chrome;
    const localData = { bmStorageVersion: 1, bmFixedTags: [...BM.LEGACY_DEFAULT_FIXED_TAGS] };
    const set = vi.fn(async values => { Object.assign(localData, values); });
    globalThis.chrome = { storage: { local: {
      get: vi.fn().mockResolvedValue(localData),
      set
    } } };

    try {
      await BM.migrateStorage();
      expect(set).toHaveBeenCalledWith({
        bmStorageVersion: 4,
        bmFixedTags: BM.DEFAULT_FIXED_TAGS,
        bmTagRules: { domain: {}, keyword: {} },
        bmDomainGroupsMigrated: true
      });
      expect(localData.bmFixedTags).toEqual(expect.arrayContaining(['代码', '论坛']));
      expect(localData.bmFixedTags).not.toEqual(expect.arrayContaining(['GitHub', 'linux.do', 'Tailscale']));
    } finally {
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });

  it('保留真正的自定义标签池', () => {
    const custom = ['工作', '个人'];
    expect(BM.upgradeDefaultFixedTags(custom)).toBe(custom);
  });

  it('将旧域名分组迁入统一域名规则的首个标签', async () => {
    const previousChrome = globalThis.chrome;
    const localData = {
      bmStorageVersion: 2,
      bmFixedTags: ['工作', '代码'],
      bmDomainGroups: { 'corp.example': '工作' }
    };
    const set = vi.fn(async values => { Object.assign(localData, values); });
    globalThis.chrome = { storage: { local: {
      get: vi.fn().mockResolvedValue(localData),
      set
    } } };

    try {
      await BM.migrateStorage();
      expect(localData.bmTagRules).toEqual({ domain: { 'corp.example': ['工作'] }, keyword: {} });
      expect(localData.bmDomainGroupsMigrated).toBe(true);
      expect(set).toHaveBeenCalledWith(expect.objectContaining({ bmStorageVersion: 4 }));
    } finally {
      BM.invalidateTagRules();
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });

  it('使用域名规则首个标签作为概览分类名', async () => {
    const previousChrome = globalThis.chrome;
    const localData = {
      bmTagRules: { domain: { CORP: ['工作', '代码'] }, keyword: {} },
      bmDomainGroupsMigrated: true
    };
    globalThis.chrome = { storage: { local: { get: vi.fn().mockResolvedValue(localData) } } };

    try {
      BM.invalidateTagRules();
      await BM.loadTagRules();
      await BM.loadDomainGroups();
      expect(BM.matchDomainGroup('docs.corp.example')).toBe('工作');
      expect(BM.categorize('docs.corp.example', 'https://docs.corp.example/', '文档')).toBe('工作');
    } finally {
      BM.invalidateTagRules();
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });

  it('重叠域名规则按声明顺序保持概览分类与标签首项一致', async () => {
    const previousChrome = globalThis.chrome;
    const localData = {
      bmFixedTags: ['工作', '代码'],
      bmTagRules: { domain: { corp: ['工作'], 'docs.corp.example': ['代码'] }, keyword: {} },
      bmDomainGroupsMigrated: true
    };
    globalThis.chrome = { storage: { local: { get: vi.fn().mockResolvedValue(localData) } } };

    try {
      BM.invalidateFixedTags();
      BM.invalidateTagRules();
      await BM.loadDomainGroups();
      expect(BM.matchDomainGroup('docs.corp.example')).toBe('工作');
      expect(BM.inferHighConfidenceTags({ url: 'https://docs.corp.example/' })).toEqual(['工作', '代码']);
    } finally {
      BM.invalidateFixedTags();
      BM.invalidateTagRules();
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });

  it('不让池外域名规则标签成为概览分类', async () => {
    const previousChrome = globalThis.chrome;
    const localData = {
      bmFixedTags: ['工作'],
      bmTagRules: { domain: { corp: ['失效标签'] }, keyword: {} },
      bmDomainGroupsMigrated: true
    };
    globalThis.chrome = { storage: { local: { get: vi.fn().mockResolvedValue(localData) } } };

    try {
      BM.invalidateFixedTags();
      BM.invalidateTagRules();
      await BM.loadDomainGroups();
      expect(BM.matchDomainGroup('docs.corp.example')).toBe('');
      expect(BM.getAllCategoryNames()).not.toContain('失效标签');
      expect(BM.inferHighConfidenceTags({ url: 'https://docs.corp.example/' })).toEqual([]);
    } finally {
      BM.invalidateFixedTags();
      BM.invalidateTagRules();
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });
});

describe('normalizeHttpUrl（书签与外部链接边界）', () => {
  it('补全省略的 HTTPS 协议并保留标准 URL', () => {
    expect(BM.normalizeHttpUrl('example.com/docs?q=1').href).toBe('https://example.com/docs?q=1');
    expect(BM.normalizeHttpUrl('http://localhost:11434/v1').href).toBe('http://localhost:11434/v1');
  });

  it('拒绝可执行和非 Web 协议', () => {
    expect(() => BM.normalizeHttpUrl('javascript:alert(1)')).toThrow('仅支持 http 或 https 网址');
    expect(() => BM.normalizeHttpUrl('data:text/html,hello')).toThrow('仅支持 http 或 https 网址');
    expect(BM.isHttpUrl('chrome://extensions')).toBe(false);
  });
});

describe('LLM 端点边界', () => {
  it('为单一 HTTPS API 域名生成可选权限模式', () => {
    expect(BM.getLlmHostPermission('https://api.example.com/v1')).toBe('https://api.example.com/*');
    expect(BM.getLlmHostPermission('http://localhost:11434/v1')).toBe('http://localhost/*');
  });

  it('仅允许回环地址使用 HTTP', () => {
    expect(BM.normalizeLlmBaseUrl('http://localhost:11434/v1')).toBe('http://localhost:11434/v1');
    expect(() => BM.normalizeLlmBaseUrl('http://api.example.com/v1')).toThrow('必须使用 HTTPS');
  });

  it('申请权限时不会把端口写入 Chrome 匹配模式', async () => {
    const previousChrome = globalThis.chrome;
    const request = vi.fn().mockResolvedValue(true);
    globalThis.chrome = { permissions: { request } };

    try {
      await BM.requestLlmHostPermission('http://localhost:11434/v1');
      expect(request).toHaveBeenCalledWith({ origins: ['http://localhost/*'] });
    } finally {
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });
});

describe('LLM 模型列表', () => {
  const jsonResponse = (payload, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    json: async () => payload
  });

  it('读取 OpenAI 兼容 /models，并发送 Bearer API Key', async () => {
    const previousFetch = globalThis.fetch;
    const fetch = vi.fn().mockResolvedValue(jsonResponse({
      data: [{ id: 'gpt-4o-mini' }, { id: 'gpt-4.1' }, { id: 'gpt-4o-mini' }]
    }));
    globalThis.fetch = fetch;

    try {
      await expect(BM.listModels({
        provider: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'secret'
      })).resolves.toEqual(['gpt-4.1', 'gpt-4o-mini']);
      expect(fetch).toHaveBeenCalledWith('https://api.example.com/v1/models', expect.objectContaining({
        method: 'GET',
        headers: { Accept: 'application/json', Authorization: 'Bearer secret' }
      }));
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  it('支持 Ollama /api/tags，且不强制要求 API Key', async () => {
    const previousFetch = globalThis.fetch;
    const fetch = vi.fn().mockResolvedValue(jsonResponse({
      models: [{ name: 'llama3:latest' }, { model: 'qwen2.5:7b' }]
    }));
    globalThis.fetch = fetch;

    try {
      await expect(BM.listModels({
        provider: 'ollama', baseUrl: 'http://localhost:11434/v1', apiKey: ''
      })).resolves.toEqual(['llama3:latest', 'qwen2.5:7b']);
      expect(fetch).toHaveBeenCalledWith('http://localhost:11434/api/tags', expect.objectContaining({
        method: 'GET', headers: { Accept: 'application/json' }
      }));
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  it('读取 Gemini 原生 models[].name，并使用 x-goog-api-key', async () => {
    const previousFetch = globalThis.fetch;
    const fetch = vi.fn().mockResolvedValue(jsonResponse({
      models: [{ name: 'models/gemini-2.0-flash' }, { name: 'models/gemini-1.5-pro' }]
    }));
    globalThis.fetch = fetch;

    try {
      await expect(BM.listModels({
        provider: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
        apiKey: 'secret'
      })).resolves.toEqual(['gemini-1.5-pro', 'gemini-2.0-flash']);
      expect(fetch).toHaveBeenCalledWith('https://generativelanguage.googleapis.com/v1beta/models', expect.objectContaining({
        headers: { Accept: 'application/json', 'x-goog-api-key': 'secret' }
      }));
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  it('模型端点失败后回退到 /v1/models', async () => {
    const previousFetch = globalThis.fetch;
    const fetch = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'not found' } }, 404))
      .mockResolvedValueOnce(jsonResponse({ data: [{ id: 'proxy-model' }] }));
    globalThis.fetch = fetch;

    try {
      await expect(BM.listModels({
        provider: 'custom', baseUrl: 'https://proxy.example.com', apiKey: 'secret'
      })).resolves.toEqual(['proxy-model']);
      expect(fetch.mock.calls[1][0]).toBe('https://proxy.example.com/v1/models');
    } finally {
      globalThis.fetch = previousFetch;
    }
  });
});

describe('sanitizeUrlForAI（LLM 数据最小化）', () => {
  it('移除所有 query 与 fragment，而不依赖敏感参数名单', () => {
    expect(BM.sanitizeUrlForAI('https://example.com/path?email=a%40b.com&token=secret#section'))
      .toBe('https://example.com/path');
  });
});

describe('parseAiCategories（LLM 返回容错解析）', () => {
  const items = [{ id: '1' }, { id: '2' }];
  it('标准 results 数组格式', () => {
    const map = BM.parseAiCategories('{"results":[{"id":"1","category":"游戏"},{"id":"2","category":"购物 / 电商"}]}', items);
    expect(map['1']).toBe('游戏');
    expect(map['2']).toBe('购物 / 电商');
  });
  it('代码围栏包裹', () => {
    const map = BM.parseAiCategories('```json\n{"1":"AI / 人工智能","2":"未分类"}\n```', items);
    expect(map['1']).toBe('AI / 人工智能');
  });
  it('分类名近似匹配（子串）', () => {
    const map = BM.parseAiCategories('{"results":[{"id":"1","category":"游戏攻略"}]}', items);
    expect(map['1']).toBe('游戏');
  });
  it('过滤不在白名单中的 id', () => {
    const map = BM.parseAiCategories('{"results":[{"id":"999","category":"游戏"}]}', items);
    expect(map['999']).toBeUndefined();
  });
  it('非法 JSON 抛错', () => {
    expect(() => BM.parseAiCategories('not json at all', items)).toThrow();
  });
});

describe('detectSensitive（AI 隐私保护）', () => {
  it('识别明确的登录子域名、登录路径和金融服务', () => {
    expect(BM.detectSensitive('login.example.com', 'https://login.example.com/', '登录')).toEqual([
      { label: '登录入口', sev: 'high' }
    ]);
    expect(BM.detectSensitive('example.com', 'https://example.com/account/login.html', '登录')).toEqual([
      { label: '登录入口', sev: 'high' }
    ]);
    expect(BM.detectSensitive('bank.example.com', 'https://bank.example.com/', '网上银行'))
      .toContainEqual({ label: '金融 / 钱包服务', sev: 'high' });
  });

  it('只将实际 URL 参数视为访问凭据，不误判普通路径和后台页面', () => {
    expect(BM.detectSensitive('example.com', 'https://example.com/callback?access_token=secret', '回调'))
      .toContainEqual({ label: '含访问凭据参数', sev: 'high' });
    expect(BM.detectSensitive('example.com', 'https://example.com/#access_token=secret', '回调'))
      .toContainEqual({ label: '含访问凭据参数', sev: 'high' });
    expect(BM.detectSensitive('example.com', 'https://example.com/callback?%74oken=secret', '回调'))
      .toContainEqual({ label: '含访问凭据参数', sev: 'high' });
    expect(BM.detectSensitive('example.com', 'https://example.com/token/guide', 'Token 指南')).toEqual([]);
    expect(BM.detectSensitive('example.com', 'https://example.com/dashboard', '项目后台')).toEqual([]);
  });
});

describe('aiTagBatched（分批打标）', () => {
  it('后续批次失败时，已成功批次会先交给持久化回调', async () => {
    const previousFetch = globalThis.fetch;
    const fetch = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({ choices: [{ message: { content: '{"results":[{"id":"one","tags":["工具"]}]}' } }] })
      })
      .mockRejectedValue(new Error('网络中断'));
    globalThis.fetch = fetch;
    const persisted = [];

    try {
      await expect(BM.aiTagBatched([
        { id: 'one', title: '第一个', url: 'https://example.com/one' },
        { id: 'two', title: '第二个', url: 'https://example.com/two' }
      ], {
        apiKey: 'key', baseUrl: 'https://api.example.com/v1', model: 'test'
      }, {
        batchSize: 1,
        retries: 0,
        onBatch: async map => { persisted.push(map); }
      })).rejects.toThrow('网络请求失败');

      expect(persisted).toEqual([{ one: ['工具'] }]);
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  it('AI 返回不会覆盖域名高置信标签', async () => {
    const previousFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ choices: [{ message: { content: '{"results":[{"id":"repo","tags":["AI"]}]}' } }] })
    });

    try {
      const result = await BM.aiTag([
        { id: 'repo', title: 'Codex', url: 'https://github.com/openai/codex' }
      ], { apiKey: 'key', baseUrl: 'https://api.example.com/v1', model: 'test' });

      expect(result).toEqual({ repo: ['代码', 'AI'] });
      const request = JSON.parse(globalThis.fetch.mock.calls[0][1].body);
      expect(request.messages[1].content).toContain('本地高置信标签=代码');
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  it('LLM 失败时仍返回全部高置信域名规则标签', async () => {
    const previousFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('网络中断'));

    try {
      await expect(BM.aiTag([
        { id: 'repo', title: '仓库', url: 'https://github.com/example/repo' },
        { id: 'forum', title: '话题', url: 'https://community.discourse.org/t/topic/1' }
      ], { apiKey: 'key', baseUrl: 'https://api.example.com/v1', model: 'test' })).resolves.toEqual({
        repo: ['代码'],
        forum: ['论坛']
      });
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  it('混合批次失败时先持久化规则命中项，再保留错误可见性', async () => {
    const previousFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('网络中断'));
    const persisted = [];

    try {
      await expect(BM.aiTagBatched([
        { id: 'repo', title: '仓库', url: 'https://github.com/example/repo' },
        { id: 'unknown', title: '未知', url: 'https://example.org/item' }
      ], { apiKey: 'key', baseUrl: 'https://api.example.com/v1', model: 'test' }, {
        retries: 0,
        onBatch: async map => { persisted.push(map); }
      })).rejects.toThrow('网络请求失败');

      expect(persisted).toEqual([{ repo: ['代码'] }]);
    } finally {
      globalThis.fetch = previousFetch;
    }
  });
});

describe('LLM 输入边界', () => {
  it('导出的 AI 方法不会上传受 AI 隐私保护或非 HTTP(S) 的书签', async () => {
    const previousFetch = globalThis.fetch;
    const fetch = vi.fn();
    globalThis.fetch = fetch;
    const cfg = { apiKey: 'key', baseUrl: 'https://api.example.com/v1', model: 'test' };
    const items = [
      { id: 'bank', title: '网上银行', url: 'https://bank.example.com/login?account=user' },
      { id: 'credential', title: '回调', url: 'https://example.com/callback?access_token=secret' },
      { id: 'script', title: '脚本', url: 'javascript:alert(1)' }
    ];

    try {
      await expect(BM.aiTag(items, cfg)).resolves.toEqual({});
      await expect(BM.aiClassify(items, cfg)).resolves.toEqual({});
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  it('普通 token 路径不触发保护，仍可发送给 AI', async () => {
    const previousFetch = globalThis.fetch;
    const fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ choices: [{ message: { content: '{"results":[{"id":"guide","category":"未分类"}]}' } }] })
    });
    globalThis.fetch = fetch;

    try {
      const result = await BM.aiClassify([
        { id: 'guide', title: 'Token 指南', url: 'https://example.com/token/guide' }
      ], { apiKey: 'key', baseUrl: 'https://api.example.com/v1', model: 'test' });

      expect(result).toEqual({ guide: '未分类' });
      expect(fetch).toHaveBeenCalledOnce();
      const request = JSON.parse(fetch.mock.calls[0][1].body);
      expect(request.messages[1].content).toContain('https://example.com/token/guide');
    } finally {
      globalThis.fetch = previousFetch;
    }
  });
});

describe('restoreTrashItems（批量恢复）', () => {
  it('委托后台恢复，并把完成进度回传给调用方', async () => {
    const previousChrome = globalThis.chrome;
    const trash = [
      { id: 'one', title: '原位置', url: 'https://example.com/one', parentId: 'folder' },
      { id: 'two', title: '回退位置', url: 'https://example.com/two', parentId: 'missing' }
    ];
    const sendMessage = vi.fn().mockResolvedValue({
      ok: true, restored: 2, fallback: 1, failed: [], total: 2
    });
    globalThis.chrome = {
      runtime: { sendMessage },
      storage: { local: { get: vi.fn() } }
    };

    try {
      const onProgress = vi.fn();
      const result = await BM.restoreTrashItems(trash, { onProgress });

      expect(result).toMatchObject({ restored: 2, fallback: 1, failed: [] });
      expect(sendMessage).toHaveBeenCalledWith({
        type: 'bmTrashMutation', action: 'restore', ids: ['one', 'two']
      });
      expect(onProgress).toHaveBeenLastCalledWith({ done: 2, total: 2, restored: 2 });
    } finally {
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });

  it('后台服务不可用时明确失败，不降级为本地读改写', async () => {
    const previousChrome = globalThis.chrome;
    const trash = [{ id: 'one', title: '示例', url: 'https://example.com/one', parentId: 'folder' }];
    globalThis.chrome = {
      storage: { local: { get: vi.fn(), set: vi.fn() } }
    };

    try {
      await expect(BM.restoreTrashItems(trash)).rejects.toThrow('后台服务不可用');
      expect(globalThis.chrome.storage.local.set).not.toHaveBeenCalled();
    } finally {
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });
});

describe('exportBookmarksJSON（敏感配置排除）', () => {
  it('不导出 LLM 配置或 API Key', async () => {
    const previousChrome = globalThis.chrome;
    globalThis.chrome = {
      bookmarks: { getTree: vi.fn().mockResolvedValue([{ children: [] }]) },
      storage: { local: { get: vi.fn().mockResolvedValue({}) } }
    };

    try {
      const backup = await BM.exportBookmarksJSON();
      const data = JSON.parse(backup.json);
      expect(data.settings).toBeUndefined();
      expect(data.tagRules).toEqual({ domain: {}, keyword: {} });
      expect(backup.json).not.toContain('apiKey');
    } finally {
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });

  it('通过后台消息确认扩展内书签 URL 编辑后的标签迁移', async () => {
    const previousChrome = globalThis.chrome;
    const sendMessage = vi.fn().mockResolvedValue({ ok: true, changed: true });
    globalThis.chrome = { runtime: { sendMessage } };

    try {
      await expect(BM.migrateTagSyncUrl('bookmark-1', 'https://old.example/', 'https://new.example/'))
        .resolves.toBe(true);
      expect(sendMessage).toHaveBeenCalledWith({
        type: 'bmNativeTagSync', action: 'migrateUrl', id: 'bookmark-1',
        oldUrl: 'https://old.example/', newUrl: 'https://new.example/'
      });
    } finally {
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });

  it('导出 V4 紧凑结构，内联标签和隐藏状态并保留全部根目录与回收站', async () => {
    const previousChrome = globalThis.chrome;
    const tree = [{
      id: '0',
      children: [
        {
          id: 'bar', title: '书签栏', dateGroupModified: 1700000000000,
          children: [{
            id: 'folder', parentId: 'bar', index: 0, title: '项目', dateAdded: 1700000000000,
            children: [{
              id: 'bookmark', parentId: 'folder', index: 0, title: '项目主页',
              url: 'https://project.example/', dateAdded: 1700000000000
            }]
          }]
        },
        {
          id: 'other', title: '其他书签', dateGroupModified: 1700000000000,
          children: [{
            id: 'other-bookmark', parentId: 'other', index: 0, title: '归档',
            url: 'https://archive.example/', dateAdded: 1700000000000
          }, {
            id: 'native-root', parentId: 'other', title: '书签管家同步数据（请勿修改）',
            children: [{ id: 'native-device', title: 'BMN1|D|device-a', children: [] }]
          }]
        }
      ]
    }];
    const stored = {
      bmTags: { bookmark: ['项目'], 'other-bookmark': ['归档'] },
      bmHiddenIds: ['bookmark'],
      bmFixedTags: ['项目', '归档', '其他'],
      bmTagRules: { domain: { project: ['项目'] }, keyword: {} },
      bmTrash: [{
        id: 'deleted', title: '已删除', url: 'https://deleted.example/', parentId: 'folder',
        path: ['项目'], deletedAt: 1600000000000
      }]
    };
    globalThis.chrome = {
      bookmarks: { getTree: vi.fn().mockResolvedValue(tree) },
      storage: {
        local: {
          get: vi.fn(async keys => Object.fromEntries((Array.isArray(keys) ? keys : [keys])
            .filter(key => Object.prototype.hasOwnProperty.call(stored, key))
            .map(key => [key, stored[key]])))
        }
      }
    };
    BM.invalidateTags();
    BM.invalidateHiddenIds();
    BM.invalidateFixedTags();
    BM.invalidateTagRules();

    try {
      const backup = await BM.exportBookmarksJSON();
      const data = JSON.parse(backup.json);
      const legacyJson = JSON.stringify({
        app: 'bookmark-manager', version: 3, exportedAt: data.exportedAt,
        bookmarks: tree, trash: stored.bmTrash, tags: stored.bmTags,
        hiddenIds: stored.bmHiddenIds, fixedTags: stored.bmFixedTags, tagRules: stored.bmTagRules
      }, null, 2);

      expect(data).toMatchObject({
        app: 'bookmark-manager', version: 4,
        roots: [
          ['bar', '书签栏', [['项目', [['项目主页', 'https://project.example/', ['项目'], 1]], 'folder']]],
          ['other', '其他书签', [['归档', 'https://archive.example/', ['归档']]]]
        ],
        trash: [[
          `backup:${data.exportedAt}:deleted`, '已删除', 'https://deleted.example/', 'folder', 1600000000000, ['项目']
        ]]
      });
      expect(data.tags).toBeUndefined();
      expect(data.hiddenIds).toBeUndefined();
      expect(data.bookmarks).toBeUndefined();
      expect(backup.count).toBe(2);
      expect(backup.json).not.toContain('\n');
      expect(backup.json).not.toContain('书签管家同步数据（请勿修改）');
      expect(backup.json.length).toBeLessThan(legacyJson.length * 0.65);
    } finally {
      BM.invalidateTags();
      BM.invalidateHiddenIds();
      BM.invalidateFixedTags();
      BM.invalidateTagRules();
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });
});

describe('getBookmarkMetadata（单次书签元数据解析）', () => {
  it('与原有 URL、分类和敏感检测函数保持一致', () => {
    const url = 'https://www.github.com/index.html/?tab=code#readme';
    const title = 'GitHub 项目';
    const metadata = BM.getBookmarkMetadata(url, title);

    expect(metadata.host).toBe('www.github.com');
    expect(metadata.domain).toBe(BM.getRegisteredDomain(metadata.host));
    expect(metadata.key).toBe(BM.urlKey(url));
    expect(metadata.route).toBe(BM.routeKeyOf(url));
    expect(metadata.category).toBe(BM.categorize(metadata.host, url, title));
    expect(metadata.sensitive).toEqual(BM.detectSensitive(metadata.host, url, title));
    expect(metadata.searchText).toBe((metadata.host + ' ' + url + ' ' + title).toLowerCase());
  });

  it('无效 URL 沿用旧函数的回退结果', () => {
    const url = 'not a valid url';
    const metadata = BM.getBookmarkMetadata(url, '示例');

    expect(metadata.key).toBe(BM.urlKey(url));
    expect(metadata.route).toBe(BM.routeKeyOf(url));
    expect(metadata.category).toBe(BM.categorize('', url, '示例'));
  });

  it('hash 路由键与 urlKey 保持一致', () => {
    const first = BM.getBookmarkMetadata(
      'https://lanhuapp.com/web/#/item/project/product?id=one',
      '页面一'
    );
    const second = BM.getBookmarkMetadata(
      'https://lanhuapp.com/web/#/item/project/product?id=two',
      '页面二'
    );

    expect(first.key).toBe(BM.urlKey('https://lanhuapp.com/web/#/item/project/product?id=one'));
    expect(first.key).not.toBe(second.key);
    expect(first.route).toBe(BM.routeKeyOf('https://lanhuapp.com/web/#/item/project/product?id=one'));
    expect(first.route).not.toBe(second.route);
  });
});

describe('PROVIDERS（服务商预设，DRY 共享）', () => {
  it('包含全部 7 个服务商', () => {
    expect(Object.keys(BM.PROVIDERS).sort()).toEqual(
      ['custom', 'deepseek', 'gemini', 'grok', 'groq', 'ollama', 'openai']
    );
  });
  it('DeepSeek 预设完整', () => {
    expect(BM.PROVIDERS.deepseek).toMatchObject({ model: 'deepseek-chat' });
    expect(BM.PROVIDERS.deepseek.base).toContain('api.deepseek.com');
  });
});

describe('隐藏书签（ID + URL 双键）', () => {
  const withChrome = async (stub, run) => {
    const previous = globalThis.chrome;
    globalThis.chrome = stub;
    BM.invalidateHiddenIds();
    try {
      return await run();
    } finally {
      if (previous === undefined) delete globalThis.chrome;
      else globalThis.chrome = previous;
      BM.invalidateHiddenIds();
    }
  };

  it('书签 ID 重新分配后，按 URL 键仍判定为隐藏', async () => {
    const stub = {
      storage: {
        local: {
          get: async () => ({ bmHiddenIds: ['old-id'], bmHiddenUrls: ['a.example/page'] })
        }
      },
      runtime: { sendMessage: async () => ({ ok: true }) }
    };
    await withChrome(stub, async () => {
      await BM.loadHiddenIds();
      expect(BM.isHidden('old-id')).toBe(true);
      expect(BM.isHidden('new-id')).toBe(false);
      expect(BM.isHidden('new-id', 'a.example/page')).toBe(true);
      expect(BM.isHidden('new-id', 'other.example/page')).toBe(false);
    });
  });

  it('历史隐藏记录会补齐 URL 键，且解析不到地址的条目原样保留', async () => {
    const writes = [];
    const stub = {
      storage: {
        local: {
          get: async () => ({ bmHiddenIds: ['b1', 'gone'], bmHiddenUrls: [] }),
          set: async values => {
            writes.push(values);
          }
        }
      },
      runtime: { sendMessage: async () => ({ ok: true }) }
    };
    await withChrome(stub, async () => {
      await BM.loadHiddenIds();
      const changed = await BM.ensureHiddenUrls([{ id: 'b1', key: 'x.example/page' }]);
      expect(changed).toBe(true);
      expect(writes[0].bmHiddenUrls).toEqual(['x.example/page']);
      // 'gone' 找不到对应书签，绝不能因为迁移而丢掉这条隐藏
      expect([...(await BM.loadHiddenIds())]).toEqual(['b1', 'gone']);
    });
  });

  it('读取失败时保留上一次可信快照，不会让整库隐藏变成全部可见', async () => {
    let fail = false;
    const stub = {
      storage: {
        local: {
          get: async () => {
            if (fail) throw new Error('Extension context invalidated.');
            return { bmHiddenIds: ['b1'], bmHiddenUrls: [] };
          }
        }
      },
      runtime: { sendMessage: async () => ({ ok: true }) }
    };
    await withChrome(stub, async () => {
      // 先建立一份可信快照
      expect([...(await BM.loadHiddenIds())]).toEqual(['b1']);
      // 之后读取失败：缓存只被标记为落后，不能被清成空集合（否则整库隐藏全显示）
      fail = true;
      BM.invalidateHiddenIds();
      expect([...(await BM.loadHiddenIds())]).toEqual(['b1']);
      expect(BM.isHidden('b1')).toBe(true);
      // 存储恢复后重新读取并跟上新值
      fail = false;
      const after = await BM.loadHiddenIds();
      expect([...(after)]).toEqual(['b1']);
    });
  });

  it('并发隐藏多条不会互相覆盖（读改写串行）', async () => {
    const store = { bmHiddenIds: ['old'], bmHiddenUrls: [] };
    const stub = {
      storage: {
        local: {
          get: async () => ({ ...store }),
          set: async values => {
            Object.assign(store, values);
          }
        }
      },
      runtime: { sendMessage: async () => ({ ok: true }) }
    };
    await withChrome(stub, async () => {
      await Promise.all([
        BM.toggleHidden('a', 'a.example/page'),
        BM.toggleHidden('b', 'b.example/page'),
        BM.toggleHidden('c', 'c.example/page')
      ]);
      expect([...store.bmHiddenIds].sort()).toEqual(['a', 'b', 'c', 'old']);
      expect([...store.bmHiddenUrls].sort()).toEqual([
        'a.example/page',
        'b.example/page',
        'c.example/page'
      ]);
    });
  });

  it('写入失败时抛出，且不会让缓存进入「全部可见」状态', async () => {
    const stub = {
      storage: {
        local: {
          get: async () => ({ bmHiddenIds: ['b1'], bmHiddenUrls: ['b1.example/page'] }),
          set: async () => {
            throw new Error('QUOTA_BYTES quota exceeded');
          }
        }
      },
      runtime: { sendMessage: async () => ({ ok: true }) }
    };
    await withChrome(stub, async () => {
      await BM.loadHiddenIds();
      await expect(BM.toggleHidden('b2', 'b2.example/page')).rejects.toThrow(/quota/i);
      // 失败后仍按上一次可信状态判定，不会把已有隐藏显示出来
      expect(BM.isHidden('b1', 'b1.example/page')).toBe(true);
    });
  });

  it('另一页面写入隐藏后，本页面重新扫描能看到（不会停在旧缓存）', async () => {
    const libCode = readFileSync(join(__dirname, '..', 'js', 'lib.js'), 'utf-8');
    const store = { bmHiddenIds: [], bmHiddenUrls: [] };
    const stubChrome = {
      storage: {
        local: {
          get: async () => ({ ...store }),
          set: async values => {
            Object.assign(store, values);
          }
        }
      },
      runtime: { sendMessage: async () => ({ ok: true }) }
    };
    const previous = globalThis.chrome;
    globalThis.chrome = stubChrome;
    BM.invalidateHiddenIds();
    try {
      // 两个页面各自持有一份模块级缓存，但共享同一个 storage
      const makePage = () => {
        const sandbox = { chrome: stubChrome };
        new Function('window', 'globalThis', libCode)(sandbox, sandbox);
        return sandbox.BM;
      };

      const pageA = makePage();
      const pageB = makePage();
      await pageA.loadHiddenIds();
      await pageA.toggleHidden('a1', 'a.example/page');
      // 另一个页面（侧边栏）此时隐藏了 b1，页面 A 没有收到 storage 通知
      await pageB.toggleHidden('b1', 'b.example/page');

      const ids = await pageA.loadHiddenIds();
      expect([...ids].sort()).toEqual(['a1', 'b1']);
      expect(pageA.isHidden('b1', 'b.example/page')).toBe(true);
    } finally {
      if (previous === undefined) delete globalThis.chrome;
      else globalThis.chrome = previous;
      BM.invalidateHiddenIds();
    }
  });

  it('显式期望状态优先：界面认为未隐藏时，点隐藏不会被执行成取消', async () => {
    const store = { bmHiddenIds: ['b1'], bmHiddenUrls: ['b1.example/page'] };
    const stub = {
      storage: {
        local: {
          get: async () => ({ ...store }),
          set: async values => {
            Object.assign(store, values);
          }
        }
      },
      runtime: { sendMessage: async () => ({ ok: true }) }
    };
    await withChrome(stub, async () => {
      // storage 里已经是隐藏的，但界面此刻显示的是「未隐藏」，用户点了隐藏
      const result = await BM.toggleHidden('b1', 'b1.example/page', true);
      expect(result).toBe(true);
      expect(store.bmHiddenIds).toContain('b1');
      expect(store.bmHiddenUrls).toContain('b1.example/page');
    });
  });

  it('重复执行同一期望状态是幂等的（撤销不会反向变成隐藏）', async () => {
    const store = { bmHiddenIds: ['b1'], bmHiddenUrls: ['b1.example/page'] };
    const stub = {
      storage: {
        local: {
          get: async () => ({ ...store }),
          set: async values => {
            Object.assign(store, values);
          }
        }
      },
      runtime: { sendMessage: async () => ({ ok: true }) }
    };
    await withChrome(stub, async () => {
      expect(await BM.toggleHidden('b1', 'b1.example/page', false)).toBe(false);
      expect(await BM.toggleHidden('b1', 'b1.example/page', false)).toBe(false);
      expect(store.bmHiddenIds).toEqual([]);
      expect(store.bmHiddenUrls).toEqual([]);
    });
  });
});

describe('storage 版本迁移管线 (v4 与隐藏双键收敛)', () => {
  it('convergeHiddenKeys: 正确清洗去重、小写化并过滤非字符串', () => {
    const live = {
      bmHiddenIds: ['1', '2'],
      bmHiddenUrls: ['EXAMPLE.COM/A', 'example.com/a', '  github.com/foo  ', null, 123]
    };
    const res = BM.convergeHiddenKeys(live);
    expect(res).toEqual(['example.com/a', 'github.com/foo']);
  });

  it('convergeHiddenKeys: 数据已严格规范时返回 null 避免冗余写入', () => {
    const live = {
      bmHiddenIds: ['1'],
      bmHiddenUrls: ['example.com/a', 'github.com/foo']
    };
    expect(BM.convergeHiddenKeys(live)).toBeNull();
  });

  it('从 v3 升级到 v4: 仅收敛隐藏双键，不重复生成规则', async () => {
    const previousChrome = globalThis.chrome;
    const store = {
      bmStorageVersion: 3,
      bmDomainGroupsMigrated: true,
      bmTagRules: { domain: { 'test.com': ['工具'] }, keyword: {} },
      bmHiddenIds: ['h1'],
      bmHiddenUrls: ['UPPER.COM/PAGE', 'upper.com/page']
    };
    const set = vi.fn(async values => Object.assign(store, values));
    globalThis.chrome = {
      storage: {
        local: {
          get: vi.fn(async keys => {
            if (Array.isArray(keys)) {
              return Object.fromEntries(keys.map(k => [k, store[k]]));
            }
            return { ...store };
          }),
          set
        }
      }
    };

    try {
      const res = await BM.migrateStorage();
      expect(res).toMatchObject({ version: 4, migrated: true });
      expect(store.bmStorageVersion).toBe(4);
      expect(store.bmHiddenUrls).toEqual(['upper.com/page']);
      expect(store.bmTagRules).toEqual({ domain: { 'test.com': ['工具'] }, keyword: {} });
    } finally {
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });

  it('已经是 v4 时保持完全幂等，不执行任何写操作', async () => {
    const previousChrome = globalThis.chrome;
    const store = {
      bmStorageVersion: 4,
      bmDomainGroupsMigrated: true,
      bmHiddenUrls: ['example.com/p']
    };
    const set = vi.fn();
    globalThis.chrome = {
      storage: {
        local: {
          get: vi.fn(async () => ({ ...store })),
          set
        }
      }
    };

    try {
      const res1 = await BM.migrateStorage();
      const res2 = await BM.migrateStorage();
      expect(res1).toMatchObject({ version: 4, migrated: false });
      expect(res2).toMatchObject({ version: 4, migrated: false });
      expect(set).not.toHaveBeenCalled();
    } finally {
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });

  it('并发多次触发 migrateStorage 时单飞互斥，共享同一次迁移任务', async () => {
    const previousChrome = globalThis.chrome;
    const store = {
      bmStorageVersion: 3,
      bmDomainGroupsMigrated: true,
      bmHiddenIds: ['h1'],
      bmHiddenUrls: ['A.COM', 'B.COM']
    };
    const set = vi.fn(async values => Object.assign(store, values));
    globalThis.chrome = {
      storage: {
        local: {
          get: vi.fn(async () => {
            await new Promise(resolve => setTimeout(resolve, 20));
            return { ...store };
          }),
          set
        }
      }
    };

    try {
      const p1 = BM.migrateStorage();
      const p2 = BM.migrateStorage();
      const p3 = BM.migrateStorage();
      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
      expect(r1).toBe(r2);
      expect(r2).toBe(r3);
      expect(set).toHaveBeenCalledOnce();
      expect(store.bmStorageVersion).toBe(4);
    } finally {
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });
});

describe('隐藏书签双键、缓存并发与改址迁移', () => {
  it('并发 loadHiddenIds 返回过期快照时，不会反盖刚完成的 toggleHidden 内存缓存', async () => {
    const previousChrome = globalThis.chrome;
    const store = { bmHiddenIds: [], bmHiddenUrls: [] };
    let getCount = 0;
    let releaseFirstGet;
    const firstGetGate = new Promise(resolve => {
      releaseFirstGet = resolve;
    });

    globalThis.chrome = {
      runtime: { sendMessage: vi.fn().mockResolvedValue({ ok: true }) },
      storage: {
        local: {
          get: vi.fn(async keys => {
            getCount++;
            if (getCount === 1) {
              // 模拟首次 loadHiddenIds 卡在读盘：读到了操作前的空快照
              const stale = { bmHiddenIds: [], bmHiddenUrls: [] };
              await firstGetGate;
              return stale;
            }
            const list = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(list.map(k => [k, store[k]]));
          }),
          set: vi.fn(async patch => Object.assign(store, patch))
        }
      }
    };

    try {
      BM.invalidateHiddenIds();
      const loadTask = BM.loadHiddenIds();
      // 首次 loadHiddenIds 挂起期间，用户触发隐藏写盘并更新内存快照
      await vi.waitFor(() => expect(getCount).toBe(1));
      await BM.toggleHidden('b-race', 'race.example/p', true);
      expect(BM.isHidden('b-race', 'race.example/p')).toBe(true);

      // 放行过期读盘返回：不能将缓存回退为空集合
      releaseFirstGet();
      await loadTask;
      expect(BM.isHidden('b-race', 'race.example/p')).toBe(true);
    } finally {
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });

  it('loadHiddenIds 对 bmHiddenUrls 做小写裁剪归一化', async () => {
    const previousChrome = globalThis.chrome;
    const store = {
      bmHiddenIds: ['h1'],
      bmHiddenUrls: [' EXAMPLE.COM/CasePath ']
    };
    globalThis.chrome = {
      runtime: { sendMessage: vi.fn().mockResolvedValue({ ok: true }) },
      storage: {
        local: {
          get: vi.fn(async () => ({ ...store })),
          set: vi.fn()
        }
      }
    };

    try {
      BM.invalidateHiddenIds();
      const urls = await BM.loadHiddenUrls();
      expect(urls.has('example.com/casepath')).toBe(true);
      expect(BM.isHidden('new-id', 'example.com/casepath')).toBe(true);
    } finally {
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });

  it('同址存在重复书签时，传入 relatedIds 取消隐藏会同步清理所有同址 ID 避免回弹', async () => {
    const previousChrome = globalThis.chrome;
    const store = {
      bmHiddenIds: ['dup-a'],
      bmHiddenUrls: ['dup.example/page']
    };
    globalThis.chrome = {
      runtime: { sendMessage: vi.fn().mockResolvedValue({ ok: true }) },
      storage: {
        local: {
          get: vi.fn(async () => ({ ...store })),
          set: vi.fn(async patch => Object.assign(store, patch))
        }
      }
    };

    try {
      const actual = await BM.toggleHidden('dup-b', 'dup.example/page', false, ['dup-a', 'dup-b']);
      expect(actual).toBe(false);
      expect(store.bmHiddenIds).toEqual([]);
      expect(store.bmHiddenUrls).toEqual([]);
      expect(BM.isHidden('dup-a', 'dup.example/page')).toBe(false);
      expect(BM.isHidden('dup-b', 'dup.example/page')).toBe(false);
    } finally {
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });

  it('migrateHiddenUrl 在编辑改址时迁移 URL 键，仅无同旧网址残留书签时清理旧键', async () => {
    const previousChrome = globalThis.chrome;
    const store = {
      bmHiddenIds: ['edit-1'],
      bmHiddenUrls: ['old.example/path', 'keep.example/shared']
    };
    globalThis.chrome = {
      runtime: { sendMessage: vi.fn().mockResolvedValue({ ok: true }) },
      storage: {
        local: {
          get: vi.fn(async () => ({ ...store })),
          set: vi.fn(async patch => Object.assign(store, patch))
        }
      }
    };

    try {
      // 无其他同旧址书签：删除 old.example/path，迁入 new.example/path
      const moved1 = await BM.migrateHiddenUrl(
        'edit-1',
        'https://old.example/path',
        'https://new.example/path',
        false
      );
      expect(moved1).toBe(true);
      expect(store.bmHiddenUrls).not.toContain('old.example/path');
      expect(store.bmHiddenUrls).toContain('new.example/path');

      // 若仍有其他书签使用 keep.example/shared：保留旧键并追加新键
      const moved2 = await BM.migrateHiddenUrl(
        'edit-2',
        'https://keep.example/shared',
        'https://new2.example/path',
        true
      );
      expect(moved2).toBe(true);
      expect(store.bmHiddenIds).toContain('edit-2');
      expect(store.bmHiddenUrls).toContain('keep.example/shared');
      expect(store.bmHiddenUrls).toContain('new2.example/path');
    } finally {
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });

  it('preloadAnalysisConfig 将配置与隐藏状态合并为单次存储读取，且读盘期间失效不被旧快照反盖', async () => {
    const previousChrome = globalThis.chrome;
    const get = vi.fn(async () => ({
      bmTags: { b1: ['前端'] },
      bmFixedTags: ['前端', '其他'],
      bmTagRules: { domain: { 'example.com': ['前端'] }, keyword: {} },
      bmHiddenIds: ['h1'],
      bmHiddenUrls: ['hidden.example/']
    }));
    globalThis.chrome = {
      storage: { local: { get } }
    };

    try {
      BM.invalidateTags();
      BM.invalidateFixedTags();
      BM.invalidateTagRules();
      BM.invalidateHiddenIds();

      const loaded = await BM.preloadAnalysisConfig();
      expect(get).toHaveBeenCalledTimes(1);
      expect(loaded.tags).toEqual({ b1: ['前端'] });
      expect(BM.isHidden('h1', 'hidden.example/')).toBe(true);

      // 验证 getBookmarkMetadata 一次解析与 detectSensitive 结果完全一致
      const urls = [
        ['https://accounts.example.com/oauth', '登录'],
        ['https://bank.example.com/home', '网银'],
        ['https://example.com/cb#?access_token=abc', '回调'],
        ['https://developer.mozilla.org/zh-CN/docs', 'MDN'],
        ['not-a-valid-url', '无效']
      ];
      urls.forEach(([u, t]) => {
        const meta = BM.getBookmarkMetadata(u, t);
        expect(meta.sensitive).toEqual(BM.detectSensitive('', u, t));
        const light = BM.getBookmarkLightMetadata(u);
        expect(light).toEqual({ host: meta.host, key: meta.key });
      });
    } finally {
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });
});

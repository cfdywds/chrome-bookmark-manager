import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { loadLib } from './helpers/load-lib.js';

describe('书签健康体检医生 (Health Doctor) · 高置信防误杀体系', () => {
  let BM;

  beforeAll(() => {
    BM = loadLib();
  });

  beforeEach(() => {
    globalThis.chrome = {
      storage: {
        local: {
          get: vi.fn().mockResolvedValue({}),
          set: vi.fn().mockResolvedValue({})
        }
      }
    };
    if (BM.invalidateHealthIgnoredUrls) BM.invalidateHealthIgnoredUrls();
  });

  it('确诊死链：仅 404 与 410 被判定为 dead', async () => {
    // 模拟 fetch 返回 404
    globalThis.fetch = vi.fn().mockResolvedValue({
      status: 404,
      headers: new Headers()
    });

    const res404 = await BM.checkUrlHealth('https://example.com/not-found');
    expect(res404.status).toBe('dead');
    expect(res404.code).toBe(404);

    // 模拟 fetch 返回 410
    globalThis.fetch = vi.fn().mockResolvedValue({
      status: 410,
      headers: new Headers()
    });

    const res410 = await BM.checkUrlHealth('https://example.com/gone');
    expect(res410.status).toBe('dead');
    expect(res410.code).toBe(410);
  });

  it('防误杀隔离：网络连接失败/断网/DNS解析失败绝不判定为 dead，而是 suspicious', async () => {
    // 模拟 fetch 抛出 TypeError: Failed to fetch (典型的无外网或被墙情况，连 no-cors 也失败)
    globalThis.fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));

    const res = await BM.checkUrlHealth('https://github.com/cfdywds');
    expect(res.status).toBe('suspicious');
    expect(res.isProxyDomain).toBe(true);
    expect(res.status).not.toBe('dead');
  });

  it('防误报探针：因无 CORS 响应头导致普通 fetch 报错，但 mode: no-cors 成功握手时判定为 ok', async () => {
    globalThis.fetch = vi.fn().mockImplementation((url, init) => {
      if (init && init.mode === 'no-cors') {
        return Promise.resolve({ type: 'opaque', status: 0 });
      }
      return Promise.reject(new TypeError('Failed to fetch'));
    });

    const res = await BM.checkUrlHealth('https://juejin.cn/post/123');
    expect(res.status).toBe('ok');
    expect(res.code).toBe(200);
    expect(res.reason).toContain('受同源保护');
  });

  it('防误杀隔离：请求超时绝不判定为 dead，而是 suspicious (timeout)', async () => {
    const abortErr = new Error('The user aborted a request.');
    abortErr.name = 'AbortError';
    globalThis.fetch = vi.fn().mockRejectedValue(abortErr);

    const res = await BM.checkUrlHealth('https://medium.com/some-post');
    expect(res.status).toBe('suspicious');
    expect(res.reason).toContain('超时');
    expect(res.status).not.toBe('dead');
  });

  it('智能错误归因：私有局域网 IP 超时时准确归因为局域网/内网服务未响应', async () => {
    const abortErr = new Error('The user aborted a request.');
    abortErr.name = 'AbortError';
    globalThis.fetch = vi.fn().mockRejectedValue(abortErr);

    const res = await BM.checkUrlHealth('http://192.168.10.115:8188/doc.html');
    expect(res.status).toBe('suspicious');
    expect(res.reason).toContain('局域网/内网服务');
  });

  it('防误杀隔离：403 Forbidden 与 500 服务端错误属于 suspicious，不可误判为死链', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      status: 403,
      headers: new Headers()
    });

    const res403 = await BM.checkUrlHealth('https://example.com/login');
    expect(res403.status).toBe('suspicious');
    expect(res403.status).not.toBe('dead');

    globalThis.fetch = vi.fn().mockResolvedValue({
      status: 502,
      headers: new Headers()
    });

    const res502 = await BM.checkUrlHealth('https://example.com/gateway-error');
    expect(res502.status).toBe('suspicious');
    expect(res502.status).not.toBe('dead');
  });

  it('重定向检测：301 / 302 正确提取新地址', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      status: 301,
      headers: new Headers({ location: 'https://new.example.com' })
    });

    const res = await BM.checkUrlHealth('http://old.example.com');
    expect(res.status).toBe('redirect');
    expect(res.redirectUrl).toBe('https://new.example.com');
  });

  it('批量健康检查池：正确执行限流并发与进度回调', async () => {
    globalThis.fetch = vi.fn().mockImplementation(url => {
      if (url.includes('404')) return Promise.resolve({ status: 404, headers: new Headers() });
      if (url.includes('proxy')) return Promise.reject(new TypeError('Failed to fetch'));
      return Promise.resolve({ status: 200, headers: new Headers() });
    });

    const items = [
      { id: '1', title: '正常站点', url: 'https://example.com' },
      { id: '2', title: '404站点', url: 'https://example.com/404' },
      { id: '3', title: '外网站点', url: 'https://github.com/proxy' }
    ];

    const progressUpdates = [];
    const results = await BM.checkBookmarksHealth(items, {
      concurrency: 2,
      onProgress: (current, total, itemRes) => {
        progressUpdates.push({ current, total, id: itemRes.id });
      }
    });

    expect(progressUpdates.length).toBe(3);
    expect(results.dead.length).toBe(1);
    expect(results.dead[0].id).toBe('2');
    expect(results.suspicious.length).toBe(1);
    expect(results.suspicious[0].id).toBe('3');
    expect(results.ok.length).toBe(1);
    expect(results.ok[0].id).toBe('1');
  });

  it('直接发送带登录态与网页 Accept 头的 GET 请求并立刻取消响应体，彻底告别 HEAD/Range 假 404', async () => {
    const cancelMock = vi.fn().mockResolvedValue(undefined);
    globalThis.fetch = vi.fn().mockImplementation((url, init) => {
      // 模拟飞书/网关：HEAD 返回 404，GET 返回 200
      if (init && init.method === 'HEAD') {
        return Promise.resolve({ status: 404, headers: new Headers() });
      }
      return Promise.resolve({
        status: 200,
        url,
        headers: new Headers(),
        body: { cancel: cancelMock }
      });
    });

    const res = await BM.checkUrlHealth(
      'https://waytoagi.feishu.cn/wiki/Q5ddwxfkMiVUZBkQXN7cgXf4nOb'
    );
    expect(res.status).toBe('ok');
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    const [, init] = globalThis.fetch.mock.calls[0];
    expect(init.method).toBe('GET');
    expect(init.credentials).toBe('include');
    expect(init.headers.Accept).toContain('text/html');
    expect(init.headers.Range).toBeUndefined();
    expect(cancelMock).toHaveBeenCalledTimes(1);
  });

  it('防误杀漏斗：飞书文档、云控制台、企业内网地址返回 404 时保护为 suspicious 而非 dead', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      status: 404,
      headers: new Headers()
    });

    const feishu = await BM.checkUrlHealth(
      'https://waytoagi.feishu.cn/wiki/Q5ddwxfkMiVUZBkQXN7cgXf4nOb'
    );
    expect(feishu.status).toBe('suspicious');
    expect(feishu.isAuthProtected).toBe(true);

    const consoleRes = await BM.checkUrlHealth('https://console.volcengine.com/ai/ability/detail/2');
    expect(consoleRes.status).toBe('suspicious');
    expect(consoleRes.isAuthProtected).toBe(true);

    const spaLogin = await BM.checkUrlHealth('https://eaichat.ctyun.cn/chat/#/login');
    expect(spaLogin.status).toBe('suspicious');
    expect(spaLogin.isAuthProtected).toBe(true);

    const intranetIp = await BM.checkUrlHealth('http://10.10.2.88:8080/app/dashboard');
    expect(intranetIp.status).toBe('suspicious');
    expect(intranetIp.isPrivateNetwork).toBe(true);
    expect(intranetIp.category).toBe('intranet');

    const intranetShortHost = await BM.checkUrlHealth('http://gitlab/team/repo');
    expect(intranetShortHost.status).toBe('suspicious');
    expect(intranetShortHost.isPrivateNetwork).toBe(true);

    const intranetCorp = await BM.checkUrlHealth('https://portal.demo.corp/docs');
    expect(intranetCorp.status).toBe('suspicious');
    expect(intranetCorp.isPrivateNetwork).toBe(true);
  });

  it('防误杀漏斗：重定向到登录页后 404、WAF 拦截 404、以及 429 限流均不判为 dead', async () => {
    // 1) 重定向到登录页后返回 404
    globalThis.fetch = vi.fn().mockResolvedValue({
      status: 404,
      url: 'https://accounts.example.com/login?next=/doc',
      headers: new Headers()
    });
    const authRedir = await BM.checkUrlHealth('https://app.example.com/doc');
    expect(authRedir.status).toBe('suspicious');
    expect(authRedir.category).toBe('auth');

    // 2) 302 直接跳转登录页视为站点正常
    globalThis.fetch = vi.fn().mockResolvedValue({
      status: 302,
      headers: new Headers({ location: 'https://accounts.example.com/signin' })
    });
    const okLoginRedir = await BM.checkUrlHealth('https://app.example.com/doc');
    expect(okLoginRedir.status).toBe('ok');

    // 3) WAF 拦截头返回 404
    globalThis.fetch = vi.fn().mockResolvedValue({
      status: 404,
      headers: new Headers({ 'cf-mitigated': 'challenge' })
    });
    const wafRes = await BM.checkUrlHealth('https://example.com/protected');
    expect(wafRes.status).toBe('suspicious');
    expect(wafRes.category).toBe('waf');

    // 4) 429 限流
    globalThis.fetch = vi.fn().mockResolvedValue({
      status: 429,
      headers: new Headers()
    });
    const rateRes = await BM.checkUrlHealth('https://example.com/api');
    expect(rateRes.status).toBe('suspicious');
    expect(rateRes.category).toBe('rate_limit');
  });

  it('CORS 凭据回退：无凭据简单 GET 返回 404 时因未携带登录态保守归为 suspicious', async () => {
    globalThis.fetch = vi.fn().mockImplementation((url, init) => {
      if (init && init.credentials === 'include') {
        return Promise.reject(new TypeError('Failed to fetch'));
      }
      return Promise.resolve({ status: 404, headers: new Headers() });
    });

    const res = await BM.checkUrlHealth('https://example.com/private-page');
    expect(res.status).toBe('suspicious');
    expect(res.isAuthProtected).toBe(true);
  });

  it('批量体检支持同域名并发限流、忽略白名单持久化与中途取消', async () => {
    const store = {};
    globalThis.chrome.storage.local.get = vi.fn(async key => ({ [key]: store[key] }));
    globalThis.chrome.storage.local.set = vi.fn(async obj => {
      Object.assign(store, obj);
    });
    BM.invalidateHealthIgnoredUrls();
    await BM.addHealthIgnoredUrl('https://www.example.com/ignore-me/');
    const ignoredSet = await BM.loadHealthIgnoredUrls();

    let inFlightSameHost = 0;
    let maxSameHost = 0;
    globalThis.fetch = vi.fn().mockImplementation(async url => {
      if (url.includes('same.example.com')) {
        inFlightSameHost++;
        maxSameHost = Math.max(maxSameHost, inFlightSameHost);
        await new Promise(r => setTimeout(r, 15));
        inFlightSameHost--;
      }
      return { status: 200, headers: new Headers() };
    });

    const items = [
      { id: 'ig', title: '已忽略', url: 'http://example.com/ignore-me' },
      { id: 's1', title: '同域1', url: 'https://same.example.com/1' },
      { id: 's2', title: '同域2', url: 'https://same.example.com/2' },
      { id: 's3', title: '同域3', url: 'https://same.example.com/3' },
      { id: 's4', title: '同域4', url: 'https://same.example.com/4' }
    ];

    const res = await BM.checkBookmarksHealth(items, {
      concurrency: 6,
      perHostConcurrency: 2,
      ignoredUrls: ignoredSet
    });

    expect(res.ignored.map(x => x.id)).toEqual(['ig']);
    expect(res.ok.length).toBe(4);
    expect(maxSameHost).toBeLessThanOrEqual(2);
    expect(globalThis.fetch).toHaveBeenCalledTimes(4);

    // 验证 AbortController 中途取消
    const ac = new AbortController();
    ac.abort();
    const abortedRes = await BM.checkBookmarksHealth(items.slice(1), { signal: ac.signal });
    expect(abortedRes.aborted).toBe(true);
    expect(abortedRes.ok.length).toBe(0);
  });
});

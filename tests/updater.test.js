import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractChangelogForVersion, generateVersionManifest } from '../scripts/generate-version-manifest.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
const constantsCode = readFileSync(join(root, 'js', 'constants.js'), 'utf8');
const updaterCode = readFileSync(join(root, 'js', 'updater.js'), 'utf8');

function loadUpdater() {
  const sandbox = {};
  new Function('self', constantsCode)(sandbox);
  new Function('self', updaterCode)(sandbox);
  return sandbox.BMUpdater;
}

function createMockChrome(manifest, initialStorage) {
  const store = { ...(initialStorage || {}) };
  let badgeText = '';
  const tabsCreated = [];
  const reload = vi.fn();

  const api = {
    runtime: {
      id: 'abcdefghijklmnopabcdefghijklmnop',
      getManifest: () => ({ version: '1.0.3', ...(manifest || {}) }),
      reload
    },
    storage: {
      local: {
        get: vi.fn(async keys => {
          if (typeof keys === 'string') return { [keys]: store[keys] };
          if (Array.isArray(keys)) {
            return Object.fromEntries(keys.map(k => [k, store[k]]));
          }
          return { ...store };
        }),
        set: vi.fn(async items => {
          Object.assign(store, items);
        }),
        remove: vi.fn(async keys => {
          const arr = Array.isArray(keys) ? keys : [keys];
          arr.forEach(k => delete store[k]);
        })
      }
    },
    action: {
      setBadgeText: vi.fn(async ({ text }) => {
        badgeText = text;
      }),
      setBadgeBackgroundColor: vi.fn(async () => {})
    },
    tabs: {
      create: vi.fn(opts => {
        tabsCreated.push(opts.url);
      })
    }
  };

  return {
    api,
    store,
    tabsCreated,
    reload,
    getBadge: () => badgeText
  };
}

const VALID_SHA = 'a'.repeat(64);
const tempDirs = [];

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop(), { recursive: true, force: true });
});

describe('BMUpdater 在线更新引擎', () => {
  it('准确比较语义化版本号与带 v 前缀版本', () => {
    const U = loadUpdater();
    expect(U.compareVersions('1.0.3', '1.0.4')).toBe(1);
    expect(U.compareVersions('v1.0.3', 'v1.1.0')).toBe(1);
    expect(U.compareVersions('1.0.3', '1.0.3')).toBe(0);
    expect(U.compareVersions('1.2.0', '1.1.9')).toBe(-1);
  });

  it('仅放行本仓库 GitHub Release 与内置可信镜像链接', () => {
    const U = loadUpdater();
    const okRaw =
      'https://github.com/cfdywds/chrome-bookmark-manager/releases/download/v1.0.4/bookmark-manager-1.0.4.zip';
    expect(U.isAllowedReleaseUrl(okRaw)).toBe(true);
    expect(U.isAllowedReleaseUrl('https://gh-proxy.com/' + okRaw)).toBe(true);
    expect(U.isAllowedReleaseUrl('https://evil.example.com/' + okRaw)).toBe(false);
    expect(
      U.isAllowedReleaseUrl('https://github.com/other/repo/releases/download/v1.0.4/a.zip')
    ).toBe(false);
  });

  it('多源并发竞速采纳首个有效节点、中止在途请求并同步缓存与角标', async () => {
    const U = loadUpdater();
    const env = createMockChrome({ version: '1.0.3' });
    let aborted = 0;

    const fakeFetch = vi.fn(async (url, init) => {
      if (url.includes('github.io')) {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aborted += 1;
            reject(new Error('Aborted'));
          });
        });
      }
      if (url.includes('jsdelivr')) {
        return { ok: false, status: 502, json: async () => ({}) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          version: '1.0.4',
          versionTag: 'v1.0.4',
          changelog: '支持在线热更新',
          extensionSha256: VALID_SHA,
          extensionDownloadUrl:
            'https://github.com/cfdywds/chrome-bookmark-manager/releases/download/v1.0.4/bookmark-manager-1.0.4.zip'
        })
      };
    });

    const info = await U.checkForUpdate(env.api, { fetchImpl: fakeFetch, timeoutMs: 2000 });
    expect(info.hasUpdate).toBe(true);
    expect(info.latestVersion).toBe('1.0.4');
    expect(info.sha256).toBe(VALID_SHA);
    expect(aborted).toBe(1);
    expect(env.getBadge()).toBe('NEW');

    const cached = await U.getCachedUpdate(env.api);
    expect(cached.info.latestVersion).toBe('1.0.4');
  });

  it('商店托管扩展（manifest 含 update_url）自动跳过 GitHub 检测', async () => {
    const U = loadUpdater();
    const env = createMockChrome({
      version: '1.0.3',
      update_url: 'https://clients2.google.com/service/update2/crx'
    });
    const fakeFetch = vi.fn();
    const res = await U.checkForUpdate(env.api, { fetchImpl: fakeFetch });
    expect(res.skipped).toBe(true);
    expect(res.storeManaged).toBe(true);
    expect(fakeFetch).not.toHaveBeenCalled();
  });

  it('拒绝缺少 SHA-256 或非白名单 URL 的自动覆写请求', async () => {
    const U = loadUpdater();
    const env = createMockChrome({ version: '1.0.3' });
    const nativeFn = vi.fn();

    const noSha = await U.runBackgroundUpdateTask(
      env.api,
      {
        latestVersion: '1.0.4',
        directDownloadUrl:
          'https://github.com/cfdywds/chrome-bookmark-manager/releases/download/v1.0.4/bookmark-manager-1.0.4.zip'
      },
      nativeFn
    );
    expect(noSha.success).toBe(false);
    expect(noSha.message).toContain('SHA-256');
    expect(nativeFn).not.toHaveBeenCalled();

    const badUrl = await U.runBackgroundUpdateTask(
      env.api,
      {
        latestVersion: '1.0.4',
        sha256: VALID_SHA,
        directDownloadUrl: 'https://evil.example.com/pkg.zip'
      },
      nativeFn
    );
    expect(badUrl.success).toBe(false);
    expect(badUrl.message).toContain('白名单');
    expect(nativeFn).not.toHaveBeenCalled();
  });

  it('后台单例托管更新、等待同步队列空闲并热重载扩展', async () => {
    const U = loadUpdater();
    const env = createMockChrome({ version: '1.0.3' });
    let nativeCalls = 0;
    let idleWaited = false;
    const payload = {
      latestVersion: '1.0.4',
      sha256: VALID_SHA,
      directDownloadUrl:
        'https://github.com/cfdywds/chrome-bookmark-manager/releases/download/v1.0.4/bookmark-manager-1.0.4.zip'
    };

    const nativeFn = async () => {
      nativeCalls += 1;
      await new Promise(r => setTimeout(r, 30));
      return { status: 'ok', message: '已热更新至 v1.0.4' };
    };

    const [r1, r2] = await Promise.all([
      U.runBackgroundUpdateTask(env.api, payload, nativeFn, {
        reloadDelayMs: 15,
        progressIntervalMs: 10,
        waitIdleFn: async () => {
          idleWaited = true;
        }
      }),
      U.runBackgroundUpdateTask(env.api, payload, nativeFn, {
        reloadDelayMs: 15,
        progressIntervalMs: 10
      })
    ]);

    expect(nativeCalls).toBe(1);
    expect(idleWaited).toBe(true);
    expect(r1.success).toBe(true);
    expect(r2.success).toBe(true);
    expect(env.getBadge()).toBe('');

    await new Promise(r => setTimeout(r, 30));
    expect(env.reload).toHaveBeenCalledTimes(1);
  });

  it('未安装本地助手时进入 needs_native 引导态，显式降级时拉起浏览器下载', async () => {
    const U = loadUpdater();
    const env = createMockChrome({ version: '1.0.3' });
    const rawUrl =
      'https://github.com/cfdywds/chrome-bookmark-manager/releases/download/v1.0.4/bookmark-manager-1.0.4.zip';

    const guide = await U.runBackgroundUpdateTask(
      env.api,
      { latestVersion: '1.0.4', sha256: VALID_SHA, directDownloadUrl: rawUrl },
      async () => null,
      { progressIntervalMs: 10 }
    );
    expect(guide.success).toBe(false);
    expect(guide.needsNativeSetup).toBe(true);
    expect(env.tabsCreated).toEqual([]);

    const fallback = await U.runBackgroundUpdateTask(
      env.api,
      {
        mode: 'fallback_download',
        latestVersion: '1.0.4',
        downloadUrl: 'https://gh-proxy.com/' + rawUrl,
        directDownloadUrl: rawUrl
      },
      async () => null
    );
    expect(fallback.fallbackDownload).toBe(true);
    expect(env.tabsCreated).toEqual(['https://gh-proxy.com/' + rawUrl]);
  });
});

describe('generate-version-manifest 发布元数据生成', () => {
  it('按版本提取 CHANGELOG 并计算真实 SHA-256 生成 version.json 与 SHA256SUMS.txt', () => {
    const base = mkdtempSync(join(tmpdir(), 'bm-version-manifest-'));
    tempDirs.push(base);
    const artifactsDir = join(base, 'assets');
    const outputDir = join(base, 'pages');
    mkdirSync(artifactsDir);

    writeFileSync(join(artifactsDir, 'bookmark-manager-1.0.4.zip'), 'mock-zip-content');
    writeFileSync(
      join(artifactsDir, 'BookmarkManager-Updater-Setup-1.0.4-windows-x64.exe'),
      'mock-exe-content'
    );
    const changelogPath = join(base, 'CHANGELOG.md');
    writeFileSync(
      changelogPath,
      '# Changelog\n\n## [1.0.4] - 2026-12-21\n- 新增在线热更新\n\n## [1.0.3] - 2026-11-01\n- 旧版本\n'
    );

    const parsed = generateVersionManifest({
      tag: 'v1.0.4',
      repo: 'cfdywds/chrome-bookmark-manager',
      artifactsDir,
      outputDir,
      changelogPath
    });

    expect(parsed.version).toBe('1.0.4');
    expect(parsed.extensionSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(parsed.changelog).toContain('新增在线热更新');
    expect(parsed.changelog).not.toContain('旧版本');
    expect(parsed.helpers.windowsInstaller.name).toBe(
      'BookmarkManager-Updater-Setup-1.0.4-windows-x64.exe'
    );

    const sums = readFileSync(join(outputDir, 'SHA256SUMS.txt'), 'utf8');
    expect(sums).toContain(parsed.extensionSha256 + '  bookmark-manager-1.0.4.zip');
    expect(extractChangelogForVersion('## [1.0.4]\n- ok', '1.0.4')).toBe('- ok');
  });
});

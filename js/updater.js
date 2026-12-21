// js/updater.js —— 零构建在线更新引擎（Service Worker / Options / Popup 共享，挂 globalThis.BMUpdater）
// 参考多源并发竞速 + Native Messaging 原地热覆写方案，并强制校验下载包 SHA-256 与来源白名单。
(function (global) {
  'use strict';

  const C = global.BM_CONST || {};
  const KEYS = C.STORAGE_KEYS || {};
  const LIMITS = C.LIMITS || {};

  const UPDATE_REPO = LIMITS.UPDATE_REPO || 'cfdywds/chrome-bookmark-manager';
  const UPDATE_NATIVE_HOST = LIMITS.UPDATE_NATIVE_HOST || 'com.bookmarkmanager.updater';
  const UPDATE_CACHE_KEY = KEYS.UPDATE_CACHE || 'bmUpdateCache';
  const UPDATE_TASK_KEY = KEYS.UPDATE_TASK || 'bmUpdateTask';
  const AUTO_UPDATE_KEY = KEYS.AUTO_UPDATE_ENABLED || 'bmAutoUpdateEnabled';
  const UPDATE_DISMISSED_KEY = KEYS.UPDATE_DISMISSED || 'bmUpdateDismissedVersion';
  const UPDATE_CACHE_TTL_MS = LIMITS.UPDATE_CACHE_TTL_MS || 10 * 60 * 1000;
  const UPDATE_TASK_STALE_MS = LIMITS.UPDATE_TASK_STALE_MS || 90 * 1000;
  const REQUEST_TIMEOUT_MS = 3500;
  const DEFAULT_MIRROR_PREFIX = 'https://gh-proxy.com/';
  const TRUSTED_MIRROR_PREFIXES = Object.freeze([
    'https://gh-proxy.com/',
    'https://ghproxy.net/',
    'https://mirror.ghproxy.com/'
  ]);
  const SHA256_RE = /^[0-9a-f]{64}$/i;

  let activeBackgroundUpdatePromise = null;

  function resolveApi(api) {
    return api || (typeof chrome !== 'undefined' ? chrome : null);
  }

  function cleanVersion(version) {
    return String(version || '')
      .trim()
      .replace(/^v/i, '');
  }

  function isValidSha256(value) {
    return SHA256_RE.test(String(value || '').trim());
  }

  /**
   * 比较两个语义化版本号（支持 3 段或 4 段数字）。
   * 返回值：1 表示 latest 更新；0 表示同版本；-1 表示 current 更新。
   */
  function compareVersions(current, latest) {
    const left = cleanVersion(current);
    const right = cleanVersion(latest);
    if (!left || !right) return 0;
    const cParts = left.split('.').map(part => parseInt(part, 10) || 0);
    const lParts = right.split('.').map(part => parseInt(part, 10) || 0);
    const maxLen = Math.max(cParts.length, lParts.length);
    for (let i = 0; i < maxLen; i += 1) {
      const cVal = cParts[i] || 0;
      const lVal = lParts[i] || 0;
      if (lVal > cVal) return 1;
      if (lVal < cVal) return -1;
    }
    return 0;
  }

  function getCurrentManifest(api) {
    const target = resolveApi(api);
    try {
      if (target && target.runtime && typeof target.runtime.getManifest === 'function') {
        return target.runtime.getManifest() || {};
      }
    } catch (e) {
      /* noop */
    }
    return {};
  }

  function getCurrentVersion(api) {
    const manifest = getCurrentManifest(api);
    return cleanVersion(manifest.version_name || manifest.version || '0.0.0');
  }

  /**
   * 通过商店安装的扩展由浏览器自动注入 update_url，由商店负责后台静默更新，不走本地热覆写。
   */
  function isStoreManaged(api) {
    const manifest = getCurrentManifest(api);
    return typeof manifest.update_url === 'string' && manifest.update_url.trim().length > 0;
  }

  function buildVersionCandidateUrls(repo, timestamp) {
    const targetRepo = String(repo || UPDATE_REPO).trim();
    const parts = targetRepo.split('/');
    const owner = parts[0] || 'cfdywds';
    const name = parts[1] || 'chrome-bookmark-manager';
    const ts = Number.isFinite(timestamp) ? timestamp : Date.now();
    const rawUrl = `https://raw.githubusercontent.com/${owner}/${name}/gh-pages/version.json?t=${ts}`;
    return [
      `https://${owner}.github.io/${name}/version.json?t=${ts}`,
      `https://cdn.jsdelivr.net/gh/${owner}/${name}@gh-pages/version.json?t=${ts}`,
      rawUrl,
      `${DEFAULT_MIRROR_PREFIX}${rawUrl}`
    ];
  }

  /**
   * 校验下载链接是否属于当前仓库 Release 或内置可信镜像包装后的本仓库 Release。
   */
  function isAllowedReleaseUrl(rawUrl, repo) {
    const urlText = String(rawUrl || '').trim();
    if (!urlText) return false;
    const targetRepo = String(repo || UPDATE_REPO)
      .trim()
      .toLowerCase();
    const canonicalPrefix = `https://github.com/${targetRepo}/releases/download/`;
    const lower = urlText.toLowerCase();
    if (lower.startsWith(canonicalPrefix)) return true;
    for (const prefix of TRUSTED_MIRROR_PREFIXES) {
      if (lower.startsWith((prefix + canonicalPrefix).toLowerCase())) return true;
    }
    return false;
  }

  function toAcceleratedUrl(rawUrl, repo) {
    const clean = String(rawUrl || '').trim();
    if (!clean || !isAllowedReleaseUrl(clean, repo)) return '';
    if (TRUSTED_MIRROR_PREFIXES.some(prefix => clean.toLowerCase().startsWith(prefix))) {
      return clean;
    }
    return DEFAULT_MIRROR_PREFIX + clean;
  }

  /**
   * 多源并发竞速请求静态 version.json：采纳首个有效响应并立即中止其余在途请求。
   */
  async function fetchFirstValidVersionJson(urls, fetchImpl, timeoutMs) {
    const list = Array.isArray(urls) ? urls.filter(Boolean) : [];
    const doFetch = fetchImpl || (typeof fetch === 'function' ? fetch : null);
    if (!list.length || !doFetch) return null;

    const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : REQUEST_TIMEOUT_MS;
    const controllers = list.map(() =>
      typeof AbortController === 'function' ? new AbortController() : null
    );
    const timers = controllers.map(controller =>
      controller ? setTimeout(() => controller.abort(), timeout) : null
    );

    try {
      const tasks = list.map(async (url, idx) => {
        try {
          const init = controllers[idx]
            ? { signal: controllers[idx].signal, cache: 'no-store' }
            : { cache: 'no-store' };
          const response = await doFetch(url, init);
          if (!response || !response.ok) {
            throw new Error('HTTP ' + (response ? response.status : 'unknown'));
          }
          const payload = await response.json();
          if (
            !payload ||
            typeof payload !== 'object' ||
            (!payload.version && !payload.versionTag)
          ) {
            throw new Error('无效的 version.json 载荷');
          }
          controllers.forEach((ctrl, i) => {
            if (i !== idx && ctrl) ctrl.abort();
          });
          return payload;
        } finally {
          if (timers[idx]) clearTimeout(timers[idx]);
        }
      });

      return await Promise.any(tasks);
    } catch (e) {
      return null;
    } finally {
      timers.forEach(timer => {
        if (timer) clearTimeout(timer);
      });
    }
  }

  function extractExtensionArtifact(remoteData, versionTag, repo) {
    const targetRepo = String(repo || UPDATE_REPO).trim();
    const version = cleanVersion(versionTag);
    const defaultName = `bookmark-manager-${version}.zip`;
    const defaultUrl = `https://github.com/${targetRepo}/releases/download/${versionTag}/${defaultName}`;
    const artifacts =
      remoteData && remoteData.artifacts && typeof remoteData.artifacts === 'object'
        ? remoteData.artifacts
        : {};
    const extArtifact =
      artifacts.extension ||
      artifacts[defaultName] ||
      Object.values(artifacts).find(
        item =>
          item &&
          typeof item === 'object' &&
          typeof item.name === 'string' &&
          /^bookmark-manager-.*\.zip$/i.test(item.name)
      ) ||
      null;

    const rawUrl =
      (extArtifact && extArtifact.downloadUrl) || remoteData.extensionDownloadUrl || defaultUrl;
    const safeRawUrl = isAllowedReleaseUrl(rawUrl, targetRepo) ? rawUrl : defaultUrl;
    const sha256 = String((extArtifact && extArtifact.sha256) || remoteData.extensionSha256 || '')
      .trim()
      .toLowerCase();

    return {
      name: (extArtifact && extArtifact.name) || defaultName,
      downloadUrl: safeRawUrl,
      acceleratedDownloadUrl: toAcceleratedUrl(safeRawUrl, targetRepo),
      sha256: isValidSha256(sha256) ? sha256 : '',
      size: Number(extArtifact && extArtifact.size) || 0,
      sizeText: String((extArtifact && extArtifact.sizeText) || '')
    };
  }

  function extractHelperDownloads(remoteData, versionTag, repo) {
    const targetRepo = String(repo || UPDATE_REPO).trim();
    const version = cleanVersion(versionTag);
    const helpers =
      remoteData && remoteData.helpers && typeof remoteData.helpers === 'object'
        ? remoteData.helpers
        : {};

    const normalizeHelper = (entry, fallbackName) => {
      const rawUrl =
        (entry && entry.downloadUrl) ||
        `https://github.com/${targetRepo}/releases/download/${versionTag}/${fallbackName}`;
      const safeUrl = isAllowedReleaseUrl(rawUrl, targetRepo) ? rawUrl : '';
      const sha256 = String((entry && entry.sha256) || '')
        .trim()
        .toLowerCase();
      return {
        name: (entry && entry.name) || fallbackName,
        downloadUrl: safeUrl,
        acceleratedDownloadUrl: safeUrl ? toAcceleratedUrl(safeUrl, targetRepo) : '',
        sha256: isValidSha256(sha256) ? sha256 : '',
        sizeText: String((entry && entry.sizeText) || '')
      };
    };

    return {
      windowsInstaller: normalizeHelper(
        helpers.windowsInstaller,
        `BookmarkManager-Updater-Setup-${version}-windows-x64.exe`
      ),
      windowsBinary: normalizeHelper(
        helpers.windowsBinary,
        `bookmark-manager-updater-${version}-windows-amd64.exe`
      ),
      macosArm64: normalizeHelper(
        helpers.macosArm64,
        `bookmark-manager-updater-${version}-darwin-arm64.tar.gz`
      ),
      macosAmd64: normalizeHelper(
        helpers.macosAmd64,
        `bookmark-manager-updater-${version}-darwin-amd64.tar.gz`
      ),
      linuxAmd64: normalizeHelper(
        helpers.linuxAmd64,
        `bookmark-manager-updater-${version}-linux-amd64.tar.gz`
      )
    };
  }

  function parseVersionPayload(remoteData, currentVersion, repo) {
    const targetRepo = String(repo || UPDATE_REPO).trim();
    const latestVersion = cleanVersion(remoteData.version || remoteData.versionTag);
    const versionTag = String(remoteData.versionTag || `v${latestVersion}`).trim();
    const current = cleanVersion(currentVersion);
    const hasUpdate = compareVersions(current, latestVersion) > 0;
    const ext = extractExtensionArtifact(remoteData, versionTag, targetRepo);
    const helpers = extractHelperDownloads(remoteData, versionTag, targetRepo);
    const releasePageUrl = `https://github.com/${targetRepo}/releases/tag/${versionTag}`;

    return {
      hasUpdate,
      currentVersion: current,
      latestVersion,
      versionTag,
      title: String(remoteData.title || `书签管家 ${versionTag}`).trim(),
      // SECURITY.md 规定 release notes 为不可信输入，此处统一收口为纯文本并限制长度
      changelog: String(remoteData.changelog || '常规功能优化与稳定性修复')
        .trim()
        .slice(0, 2000),
      publishedAt: String(remoteData.publishedAt || '').trim(),
      releasePageUrl:
        typeof remoteData.htmlUrl === 'string' &&
        remoteData.htmlUrl
          .toLowerCase()
          .startsWith(`https://github.com/${targetRepo.toLowerCase()}/`)
          ? remoteData.htmlUrl
          : releasePageUrl,
      downloadUrl: ext.downloadUrl,
      acceleratedDownloadUrl: ext.acceleratedDownloadUrl,
      sha256: ext.sha256,
      size: ext.size,
      sizeText: ext.sizeText,
      helpers
    };
  }

  async function syncUpdateBadge(api, hasUpdate) {
    const target = resolveApi(api);
    if (!target || !target.action || typeof target.action.setBadgeText !== 'function') return;
    try {
      await target.action.setBadgeText({ text: hasUpdate ? 'NEW' : '' });
      if (hasUpdate && typeof target.action.setBadgeBackgroundColor === 'function') {
        await target.action.setBadgeBackgroundColor({ color: '#10b981' });
      }
    } catch (e) {
      /* noop */
    }
  }

  async function getCachedUpdate(api) {
    const target = resolveApi(api);
    if (!target || !target.storage || !target.storage.local) return null;
    try {
      const stored = await target.storage.local.get(UPDATE_CACHE_KEY);
      const cached = stored && stored[UPDATE_CACHE_KEY];
      if (
        !cached ||
        !cached.info ||
        !cached.info.latestVersion ||
        typeof cached.checkedAt !== 'number'
      ) {
        return null;
      }
      const currentVersion = getCurrentVersion(target);
      // 扩展升级或降级后，旧版本上下文缓存立即失效
      if (cleanVersion(cached.info.currentVersion) !== currentVersion) {
        return null;
      }
      const hasUpdate = compareVersions(currentVersion, cached.info.latestVersion) > 0;
      return {
        info: {
          ...cached.info,
          currentVersion,
          hasUpdate
        },
        checkedAt: cached.checkedAt
      };
    } catch (e) {
      return null;
    }
  }

  async function saveCachedUpdate(api, info) {
    const target = resolveApi(api);
    if (!target || !target.storage || !target.storage.local) return;
    try {
      await target.storage.local.set({
        [UPDATE_CACHE_KEY]: {
          info,
          checkedAt: Date.now()
        }
      });
    } catch (e) {
      /* noop */
    }
  }

  function isUpdateCacheStale(cached, ttlMs) {
    if (!cached || typeof cached.checkedAt !== 'number') return true;
    const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : UPDATE_CACHE_TTL_MS;
    return Date.now() - cached.checkedAt >= ttl;
  }

  async function saveUpdateTaskState(api, task) {
    const target = resolveApi(api);
    if (!target || !target.storage || !target.storage.local) return;
    try {
      await target.storage.local.set({ [UPDATE_TASK_KEY]: task });
    } catch (e) {
      /* noop */
    }
  }

  async function clearUpdateTaskState(api) {
    const target = resolveApi(api);
    if (!target || !target.storage || !target.storage.local) return;
    try {
      await target.storage.local.remove(UPDATE_TASK_KEY);
    } catch (e) {
      /* noop */
    }
  }

  async function getUpdateTaskState(api) {
    const target = resolveApi(api);
    if (!target || !target.storage || !target.storage.local) return null;
    try {
      const stored = await target.storage.local.get(UPDATE_TASK_KEY);
      const task = stored && stored[UPDATE_TASK_KEY];
      if (!task || !task.status || task.status === 'idle') return null;

      const currentVersion = getCurrentVersion(target);
      if (task.targetVersion && compareVersions(currentVersion, task.targetVersion) <= 0) {
        await clearUpdateTaskState(target);
        return null;
      }

      const lastTouched = Number(task.updatedAt || task.startedAt || 0);
      if (!lastTouched || Date.now() - lastTouched > UPDATE_TASK_STALE_MS) {
        await clearUpdateTaskState(target);
        return null;
      }

      return task;
    } catch (e) {
      return null;
    }
  }

  async function isAutoUpdateEnabled(api) {
    const target = resolveApi(api);
    if (!target || !target.storage || !target.storage.local) return true;
    try {
      const stored = await target.storage.local.get(AUTO_UPDATE_KEY);
      return stored[AUTO_UPDATE_KEY] !== false;
    } catch (e) {
      return true;
    }
  }

  async function checkForUpdate(api, options) {
    const target = resolveApi(api);
    const opts = options || {};
    if (isStoreManaged(target) && !opts.ignoreStoreFlag) {
      return {
        skipped: true,
        storeManaged: true,
        hasUpdate: false,
        currentVersion: getCurrentVersion(target)
      };
    }

    const repo = opts.repo || UPDATE_REPO;
    const urls = opts.urls || buildVersionCandidateUrls(repo, opts.timestamp);
    const remoteData = await fetchFirstValidVersionJson(urls, opts.fetchImpl, opts.timeoutMs);
    if (!remoteData) return null;

    const info = parseVersionPayload(remoteData, getCurrentVersion(target), repo);
    await saveCachedUpdate(target, info);
    await syncUpdateBadge(target, info.hasUpdate);
    return info;
  }

  /**
   * 在 Background Service Worker 中单例托管扩展热更新流程：
   * 即使侧边栏或设置页关闭，后台仍继续执行下载、校验、覆写并热重载。
   */
  function runBackgroundUpdateTask(api, payload, sendNativeFn, options) {
    if (activeBackgroundUpdatePromise) {
      return activeBackgroundUpdatePromise;
    }

    const target = resolveApi(api);
    const opts = options || {};
    const reloadDelayMs = Number.isFinite(opts.reloadDelayMs) ? opts.reloadDelayMs : 800;
    const progressIntervalMs = Number.isFinite(opts.progressIntervalMs)
      ? opts.progressIntervalMs
      : 450;
    const waitIdleFn = typeof opts.waitIdleFn === 'function' ? opts.waitIdleFn : null;
    const req = payload || {};
    const targetVersion = cleanVersion(req.latestVersion || '');
    const sha256 = String(req.sha256 || '')
      .trim()
      .toLowerCase();
    const repo = opts.repo || UPDATE_REPO;
    const startedAt = Date.now();

    activeBackgroundUpdatePromise = (async () => {
      let progressPercent = 12;
      let settled = false;
      let progressTimer = null;

      const writeProgress = async (status, stageText, percent, extra) => {
        await saveUpdateTaskState(target, {
          status,
          targetVersion,
          stageText,
          percent,
          startedAt,
          updatedAt: Date.now(),
          ...(extra || {})
        });
      };

      try {
        const rawDownloadUrl = String(req.directDownloadUrl || req.downloadUrl || '').trim();
        const accelDownloadUrl = String(req.downloadUrl || rawDownloadUrl).trim();
        const allowFallback = Boolean(req.allowFallbackDownload);

        // 显式要求浏览器下载离线 ZIP 时，不走原生代理（同样做白名单校验）
        if (req.mode === 'fallback_download') {
          const safeUrl = isAllowedReleaseUrl(accelDownloadUrl, repo)
            ? accelDownloadUrl
            : isAllowedReleaseUrl(rawDownloadUrl, repo)
              ? rawDownloadUrl
              : '';
          if (!safeUrl) {
            const errMsg = '更新包下载地址未通过仓库白名单校验，已拒绝下载';
            await writeProgress('error', errMsg, 100, { isNative: false, message: errMsg });
            return { success: false, isNative: false, message: errMsg };
          }
          const msg = '已拉起浏览器下载离线更新包，解压覆盖扩展目录后点击重新加载即可';
          await writeProgress('fallback', msg, 100, { isNative: false, message: msg });
          if (target && target.tabs && typeof target.tabs.create === 'function') {
            target.tabs.create({ url: safeUrl });
          }
          return { success: false, isNative: false, fallbackDownload: true, message: msg };
        }

        // 供应链安全底线：执行原生原地覆写前必须携带合法 64 位 SHA-256 摘要与白名单地址
        if (!isValidSha256(sha256)) {
          const errMsg = '远端版本元数据缺少有效的 SHA-256 校验值，已拒绝自动覆写';
          await writeProgress('error', errMsg, 100, { isNative: false, message: errMsg });
          return { success: false, isNative: false, message: errMsg };
        }
        if (!isAllowedReleaseUrl(rawDownloadUrl, repo)) {
          const errMsg = '更新包下载地址不在可信发布源白名单内，已拒绝自动覆写';
          await writeProgress('error', errMsg, 100, { isNative: false, message: errMsg });
          return { success: false, isNative: false, message: errMsg };
        }

        await writeProgress('updating', '正在连接本地原生更新助手…', progressPercent);
        if (target && target.action && typeof target.action.setBadgeText === 'function') {
          try {
            await target.action.setBadgeText({ text: 'UPD' });
          } catch (e) {
            /* noop */
          }
        }

        progressTimer = setInterval(() => {
          if (settled) return;
          if (progressPercent < 88) {
            const step = progressPercent < 40 ? 9 : progressPercent < 70 ? 6 : 3;
            progressPercent = Math.min(88, progressPercent + step);
          }
          const stageText =
            progressPercent < 36
              ? '正在连接本地原生更新助手…'
              : progressPercent < 68
                ? '正在下载更新包并校验 SHA-256 摘要…'
                : '正在原子替换扩展目录…';
          writeProgress('updating', stageText, progressPercent).catch(() => {});
        }, progressIntervalMs);

        const nativeRes = await sendNativeFn({
          downloadUrl: isAllowedReleaseUrl(accelDownloadUrl, repo)
            ? accelDownloadUrl
            : rawDownloadUrl,
          directDownloadUrl: rawDownloadUrl,
          latestVersion: targetVersion,
          sha256,
          extensionId: req.extensionId || (target && target.runtime && target.runtime.id) || ''
        }).catch(() => null);

        settled = true;
        clearInterval(progressTimer);
        progressTimer = null;

        if (nativeRes && nativeRes.status === 'ok') {
          if (waitIdleFn) {
            await writeProgress('updating', '等待后台同步队列收尾…', 94, { isNative: true });
            try {
              await waitIdleFn();
            } catch (e) {
              /* 不阻塞热重载 */
            }
          }
          const msg = nativeRes.message || `已更新至 v${targetVersion}，正在热重载扩展`;
          await writeProgress('reloading', '本地文件已安全替换，正在热重载扩展…', 100, {
            isNative: true,
            message: msg
          });
          if (target && target.storage && target.storage.local) {
            try {
              await target.storage.local.remove(UPDATE_CACHE_KEY);
            } catch (e) {
              /* noop */
            }
          }
          await syncUpdateBadge(target, false);
          setTimeout(() => {
            try {
              if (target && target.runtime && typeof target.runtime.reload === 'function') {
                target.runtime.reload();
              }
            } catch (e) {
              /* noop */
            }
          }, reloadDelayMs);

          return {
            success: true,
            isNative: true,
            message: msg
          };
        }

        // 区分「助手已连通但执行失败（如哈希不匹配/目录未找到）」与「未安装原生助手」
        if (nativeRes && nativeRes.status === 'error') {
          const errMsg = nativeRes.message || '本地更新助手执行失败';
          await writeProgress('error', errMsg, 100, { isNative: true, message: errMsg });
          await syncUpdateBadge(target, true);
          return {
            success: false,
            isNative: true,
            message: errMsg
          };
        }

        if (allowFallback) {
          const fallbackUrl = isAllowedReleaseUrl(accelDownloadUrl, repo)
            ? accelDownloadUrl
            : rawDownloadUrl;
          const fallbackMsg = '未检测到本地更新助手，已通过浏览器下载更新包，解压覆盖后重载即可';
          await writeProgress('fallback', fallbackMsg, 100, {
            isNative: false,
            message: fallbackMsg
          });
          await syncUpdateBadge(target, true);
          if (fallbackUrl && target && target.tabs && typeof target.tabs.create === 'function') {
            target.tabs.create({ url: fallbackUrl });
          }
          return {
            success: false,
            isNative: false,
            fallbackDownload: true,
            message: fallbackMsg
          };
        }

        const guideMsg =
          '未检测到本地更新助手，安装一次即可支持一键无感热更新（也可直接下载 ZIP 手动覆盖）';
        await writeProgress('needs_native', guideMsg, 100, {
          isNative: false,
          message: guideMsg
        });
        await syncUpdateBadge(target, true);
        return {
          success: false,
          isNative: false,
          needsNativeSetup: true,
          message: guideMsg
        };
      } finally {
        settled = true;
        if (progressTimer) clearInterval(progressTimer);
        activeBackgroundUpdatePromise = null;
      }
    })();

    return activeBackgroundUpdatePromise;
  }

  global.BMUpdater = Object.freeze({
    UPDATE_REPO,
    UPDATE_NATIVE_HOST,
    UPDATE_CACHE_KEY,
    UPDATE_TASK_KEY,
    AUTO_UPDATE_KEY,
    UPDATE_DISMISSED_KEY,
    UPDATE_CACHE_TTL_MS,
    UPDATE_TASK_STALE_MS,
    TRUSTED_MIRROR_PREFIXES,
    cleanVersion,
    isValidSha256,
    compareVersions,
    getCurrentVersion,
    isStoreManaged,
    buildVersionCandidateUrls,
    isAllowedReleaseUrl,
    toAcceleratedUrl,
    fetchFirstValidVersionJson,
    parseVersionPayload,
    syncUpdateBadge,
    getCachedUpdate,
    saveCachedUpdate,
    isUpdateCacheStale,
    getUpdateTaskState,
    saveUpdateTaskState,
    clearUpdateTaskState,
    isAutoUpdateEnabled,
    checkForUpdate,
    runBackgroundUpdateTask
  });
})(typeof self !== 'undefined' ? self : globalThis);

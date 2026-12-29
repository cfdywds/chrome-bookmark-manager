// ===== 书签管家 · 通用工具库 (lib.js) =====
// 暴露到全局 window.BM，供 analyzer.js / popup.js 使用
(function (global) {
  'use strict';

  const G = typeof self !== 'undefined' ? self : globalThis;
  const C = G.BM_CONST || {};
  const R = G.BM_RULES || {};

  // 常见多级公共后缀（简化版 Public Suffix List，覆盖主流场景）
  const PUB_SUFFIXES = new Set([
    'co.uk',
    'org.uk',
    'gov.uk',
    'ac.uk',
    'me.uk',
    'com.au',
    'net.au',
    'org.au',
    'gov.au',
    'edu.au',
    'co.jp',
    'ne.jp',
    'or.jp',
    'go.jp',
    'ac.jp',
    'ad.jp',
    'com.cn',
    'net.cn',
    'org.cn',
    'gov.cn',
    'edu.cn',
    'com.tw',
    'net.tw',
    'org.tw',
    'gov.tw',
    'edu.tw',
    'com.hk',
    'org.hk',
    'gov.hk',
    'edu.hk',
    'com.br',
    'com.mx',
    'co.in',
    'net.in',
    'org.in',
    'gov.in',
    'com.sg',
    'co.kr',
    'or.kr',
    'co.za',
    'com.tr',
    'co.nz'
  ]);

  // 提取注册域名（eTLD+1）。失败时回退到完整 hostname。
  function getRegisteredDomain(hostname) {
    if (!hostname) return '';
    let h = hostname
      .toLowerCase()
      .replace(/^www\./, '')
      .trim();
    const parts = h.split('.').filter(Boolean);
    if (parts.length <= 1) return h;
    const last2 = parts.slice(-2).join('.');
    if (PUB_SUFFIXES.has(last2) && parts.length >= 3) {
      return parts.slice(-3).join('.');
    }
    return last2;
  }

  function normalizeHost(host) {
    return (host || '').toLowerCase().replace(/^www\./, '');
  }

  function normalizeHttpUrl(rawUrl) {
    const raw = String(rawUrl == null ? '' : rawUrl).trim();
    if (!raw) throw new Error('网址不能为空');
    if (/^[a-z][a-z\d+.-]*:/i.test(raw) && !/^https?:/i.test(raw)) {
      throw new Error('仅支持 http 或 https 网址');
    }
    let url;
    try {
      url = new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw);
    } catch (e) {
      throw new Error('网址格式不正确');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('仅支持 http 或 https 网址');
    }
    return url;
  }

  function isHttpUrl(rawUrl) {
    try {
      normalizeHttpUrl(rawUrl);
      return true;
    } catch (e) {
      return false;
    }
  }

  function isLoopbackHost(hostname) {
    const host = String(hostname || '').toLowerCase();
    return host === 'localhost' || host === '127.0.0.1';
  }

  function normalizeLlmBaseUrl(rawBaseUrl) {
    const url = normalizeHttpUrl(rawBaseUrl);
    if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
      throw new Error('LLM 服务必须使用 HTTPS；本地 Ollama 可使用 localhost 的 HTTP 地址');
    }
    return url.href.replace(/\/+$/, '');
  }

  function getLlmHostPermission(rawBaseUrl) {
    const url = new URL(normalizeLlmBaseUrl(rawBaseUrl));
    return url.protocol + '//' + url.hostname + '/*';
  }

  async function hasLlmHostPermission(rawBaseUrl) {
    const origin = getLlmHostPermission(rawBaseUrl);
    if (!global.chrome || !global.chrome.permissions || !global.chrome.permissions.contains)
      return true;
    return global.chrome.permissions.contains({ origins: [origin] });
  }

  async function requestLlmHostPermission(rawBaseUrl) {
    const origin = getLlmHostPermission(rawBaseUrl);
    if (!global.chrome || !global.chrome.permissions || !global.chrome.permissions.request)
      return true;
    const granted = await global.chrome.permissions.request({ origins: [origin] });
    if (!granted) throw new Error('未授予该 LLM 服务的网络访问权限');
    return true;
  }

  // URL 脱敏（发送给 LLM 前调用）：一律移除 query 与 fragment，仅保留 origin + pathname。

  function sanitizeUrlForAI(rawUrl) {
    try {
      const u = new URL(rawUrl);
      // chrome://、javascript:、data: 等非 http(s) 链接，origin 会返回 "null" 字符串，
      // 此时退化为 protocol://host，避免把 "null" 发给 LLM
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        return u.protocol + '//' + (u.host || u.pathname.replace(/^\/+/, ''));
      }
      u.search = '';
      u.hash = '';
      return u.origin + u.pathname;
    } catch (e) {
      return String(rawUrl || '')
        .split('#')[0]
        .split('?')[0];
    }
  }

  // 精确重复判定键：忽略协议、www.、末尾斜杠和普通锚点，保留非默认端口。
  // `#/...` / `#!/...` 是 SPA 的实际路由，须保留以区分不同页面。
  function hashRouteOf(url) {
    return /^#!?\//.test(url.hash) ? url.hash.toLowerCase() : '';
  }

  function urlKeyFromParsedUrl(url) {
    const host = normalizeHost(url.hostname);
    // 非默认端口属于地址的一部分，不能与默认端口或其他服务合并。
    const port = url.port ? ':' + url.port : '';
    const path = url.pathname.replace(/\/+$/, '');
    const hashRoute = hashRouteOf(url);
    return (host + port + path + url.search + hashRoute).toLowerCase();
  }

  function urlKey(rawUrl) {
    try {
      const u = new URL(rawUrl);
      return urlKeyFromParsedUrl(u);
    } catch (e) {
      return rawUrl.trim().toLowerCase();
    }
  }

  // ---- 智能分类规则（v2 专业细分版，25 类）----
  // 匹配优先级 = 数组顺序（先声明的类先匹配，用于消解泛词冲突）。
  // 匹配方式：hay = host + url + title（小写），任一 key 命中（子串包含）即归类。
  // 设计原则：
  //  1. 优先使用域名级/品牌级 key（区分度高、误判少）
  //  2. 短词（≤3 字符）与泛词（book/read/tea/rag 等）不放或后置
  //  3. 同域多义时用具体子域（mail.qq.com→邮箱 / y.qq.com→音乐 / v.qq.com→视频 / news.qq.com→新闻）
  const CATEGORY_RULES = R.CATEGORY_RULES || [];

  // 分类规则是静态数据，首次调用时才懒编译正则，避免新标签页冷启动期间白耗正则编译时间。
  const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let categoryMatchers = null;

  function getCategoryMatchers() {
    if (!categoryMatchers) {
      categoryMatchers = CATEGORY_RULES.map(
        rule => new RegExp(rule.keys.map(key => escapeRegExp(key.toLowerCase())).join('|'), 'u')
      );
    }
    return categoryMatchers;
  }

  function categorizeWithHay(host, hay, domain) {
    // 域名规则的首个标签优先作为分类名，其余走默认分类规则。
    const dg = matchDomainGroup(host, domain);
    if (dg) return dg;
    const matchers = getCategoryMatchers();
    for (let i = 0; i < CATEGORY_RULES.length; i++) {
      if (matchers[i].test(hay)) return CATEGORY_RULES[i].cat;
    }
    return '未分类';
  }

  function categorize(host, url, title) {
    return categorizeWithHay(host, (host + ' ' + url + ' ' + title).toLowerCase());
  }

  // ---- AI 隐私保护：仅拦截有明确高风险信号的 HTTP(S) 书签 ----
  // 这些结果只用于决定是否允许发送至用户配置的 LLM，不作为独立安全评分。
  const LOGIN_HOST_LABELS = new Set([
    'login',
    'signin',
    'sign-in',
    'auth',
    'sso',
    'oauth',
    'passport',
    'accounts'
  ]);
  const LOGIN_PATH_SEGMENTS = new Set([
    'login',
    'signin',
    'sign-in',
    'auth',
    'sso',
    'oauth',
    'passport'
  ]);
  const SENSITIVE_PARAM_KEYS = new Set([
    'token',
    'access_token',
    'refresh_token',
    'session',
    'sess',
    'sid',
    'phpsessid',
    'jsessionid',
    'password',
    'pwd',
    'passwd',
    'api_key',
    'apikey',
    'secret',
    'authorization',
    'code',
    'ticket',
    'jwt',
    'bearer'
  ]);
  const FINANCIAL_HOST_LABELS = new Set([
    'bank',
    'banking',
    'paypal',
    'alipay',
    'metamask',
    'binance',
    'coinbase',
    'okx',
    'kraken',
    'bybit'
  ]);
  const FINANCIAL_TITLE_PATTERN =
    /(网上银行|银行账户|支付账户|证券账户|加密钱包|数字钱包|crypto wallet)/i;

  function decodePathSegment(segment) {
    try {
      return decodeURIComponent(segment).toLowerCase();
    } catch (e) {
      return segment.toLowerCase();
    }
  }

  function isLoginEndpoint(url, hostLabels) {
    const labels = hostLabels || url.hostname.toLowerCase().split('.');
    if (labels.some(label => LOGIN_HOST_LABELS.has(label))) return true;
    return url.pathname
      .split('/')
      .filter(Boolean)
      .some(segment => {
        const normalized = decodePathSegment(segment).replace(/\.(?:html?|php|aspx?)$/, '');
        return LOGIN_PATH_SEGMENTS.has(normalized);
      });
  }

  function hasSensitiveUrlParameter(url) {
    if (!url.search && !url.hash) return false;
    const values = [];
    if (url.search) values.push(url.search.slice(1));
    const fragment = url.hash ? url.hash.slice(1) : '';
    if (fragment) {
      values.push(fragment);
      const queryIndex = fragment.indexOf('?');
      if (queryIndex >= 0) values.push(fragment.slice(queryIndex + 1));
    }
    return values.some(value => {
      if (!value) return false;
      const params = new URLSearchParams(value);
      for (const [key, paramValue] of params) {
        if (SENSITIVE_PARAM_KEYS.has(key.toLowerCase()) && paramValue) return true;
      }
      return false;
    });
  }

  function isFinancialOrWalletService(url, title, hostLabels) {
    const labels = hostLabels || url.hostname.toLowerCase().split('.');
    return (
      labels.some(label => FINANCIAL_HOST_LABELS.has(label)) ||
      FINANCIAL_TITLE_PATTERN.test(title || '')
    );
  }

  const SENSITIVE_RULES = [
    { label: '登录入口', sev: 'high', test: (url, _title, labels) => isLoginEndpoint(url, labels) },
    { label: '含访问凭据参数', sev: 'high', test: url => hasSensitiveUrlParameter(url) },
    {
      label: '金融 / 钱包服务',
      sev: 'high',
      test: (url, title, labels) => isFinancialOrWalletService(url, title, labels)
    }
  ];

  function detectSensitiveFromParsedUrl(url, title) {
    if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return [];
    const hostLabels = url.hostname.toLowerCase().split('.');
    const safeTitle = title || '';
    const hits = [];
    for (let i = 0; i < SENSITIVE_RULES.length; i++) {
      const rule = SENSITIVE_RULES[i];
      if (rule.test(url, safeTitle, hostLabels)) {
        hits.push({ label: rule.label, sev: rule.sev });
      }
    }
    return hits;
  }

  function detectSensitive(host, rawUrl, title) {
    let url;
    try {
      url = new URL(rawUrl);
    } catch (e) {
      return [];
    }
    return detectSensitiveFromParsedUrl(url, title || host || '');
  }

  // ---- 分类体系（供 AI prompt 使用）----
  function getCategoryNames() {
    return CATEGORY_RULES.map(r => r.cat);
  }

  // ---- 域名分类名由统一的域名标签规则派生 ----
  // 每条域名规则的第一个标签同时作为概览分类名；其余标签只参与打标。
  let domainGroupsCache = null; // null = 尚未从 storage 加载
  let domainGroupMatchers = null;

  function buildDomainGroupMatchers(groups) {
    return Object.entries(groups || {}).flatMap(([rawSignal, category]) => {
      const signal = String(rawSignal || '')
        .trim()
        .toLowerCase()
        .replace(/^www\./, '');
      if (!signal || !category) return [];
      return [{ signal, isDomain: signal.includes('.'), category }];
    });
  }

  function computeDomainGroups(rules, fixedTags) {
    const fixedLowerMap = new Map();
    for (const poolTag of fixedTags || []) {
      if (poolTag !== FALLBACK_TAG) {
        const key = String(poolTag).toLowerCase();
        if (!fixedLowerMap.has(key)) fixedLowerMap.set(key, poolTag);
      }
    }
    const groups = {};
    for (const [domain, tags] of Object.entries((rules && rules.domain) || {})) {
      const list = Array.isArray(tags) ? tags : [];
      for (let i = 0; i < list.length; i++) {
        const category = fixedLowerMap.get(String(list[i]).toLowerCase());
        if (category) {
          groups[domain] = category;
          break;
        }
      }
    }
    return groups;
  }

  async function loadDomainGroups() {
    if (domainGroupsCache) return domainGroupsCache;
    try {
      const [rules, fixedTags] = await Promise.all([loadTagRules(), loadFixedTags()]);
      domainGroupsCache = computeDomainGroups(rules, fixedTags);
    } catch (e) {
      domainGroupsCache = {};
    }
    domainGroupMatchers = buildDomainGroupMatchers(domainGroupsCache);
    return domainGroupsCache;
  }

  // 统一域名规则变更后调用，强制下次重新读取
  function invalidateDomainGroups() {
    domainGroupsCache = null;
    domainGroupMatchers = null;
  }

  // 同步读取（可能尚未加载，返回 null）
  function getDomainGroups() {
    return domainGroupsCache;
  }

  // 域名边界匹配：含 `.` 的域名信号按完整主机名或子域名匹配，避免短域名（如 t.co）误命中；
  // 不含 `.` 的品牌关键字保留子串包含匹配。
  function matchesDomainSignal(host, signal) {
    const h = normalizeHost(host);
    const s = String(signal || '')
      .trim()
      .toLowerCase()
      .replace(/^www\./, '');
    if (!h || !s) return false;
    if (s.includes('.')) return h === s || h.endsWith('.' + s);
    return h.includes(s);
  }

  // 域名规则按声明顺序匹配；首个命中的首个有效标签即概览分类。
  function matchDomainGroup(host) {
    const matchers =
      domainGroupMatchers ||
      (domainGroupsCache && (domainGroupMatchers = buildDomainGroupMatchers(domainGroupsCache)));
    if (!matchers || !matchers.length) return '';
    const h = normalizeHost(host);
    if (!h) return '';
    for (let i = 0; i < matchers.length; i++) {
      const { signal, isDomain, category } = matchers[i];
      if (isDomain ? h === signal || h.endsWith('.' + signal) : h.includes(signal)) {
        return category;
      }
    }
    return '';
  }

  // 同步版全部候选分类：默认 26 类 + 域名规则首个标签（供下拉框使用）
  function getAllCategoryNames() {
    const names = getCategoryNames();
    const g = domainGroupsCache;
    if (g) {
      Object.keys(g).forEach(k => {
        const v = g[k];
        if (v && !names.includes(v)) names.push(v);
      });
    }
    return names;
  }

  // async 版：确保配置加载后再取（AI 分类的候选集包含域名规则首个标签）
  async function getCategoryNamesWithDomains() {
    await loadDomainGroups();
    return getAllCategoryNames();
  }

  // ---- 标签体系（多标签，作为主组织方式）----
  // 存储：chrome.storage.local 的 bmTags = { bookmarkId: ['标签1', '标签2'] }
  // 与「分类」不同：一个书签可有多个标签；删除书签时需联动清理。
  const TAGS_KEY = C.STORAGE_KEYS?.TAGS || 'bmTags';
  const TAG_MUTATION_MESSAGE = C.MESSAGES?.TAG_MUTATION || 'bmTagMutation';
  const MAX_TAGS_PER_BOOKMARK = C.LIMITS?.MAX_TAGS_PER_BOOKMARK || 6; // 单书签标签数上限
  const MAX_TAG_LEN = C.LIMITS?.MAX_TAG_LEN || 20; // 单个标签长度上限
  // AI 初始化标签池：标签是分类名词，比普通标签更短；数量与默认池（24 个）同量级
  const SUGGEST_TAG_MAX_LEN = 12;
  const SUGGEST_TAGS_MAX = 25;
  const SUGGEST_SITES_MAX = 80;

  let tagsCache = null; // null = 未加载

  async function loadTags() {
    if (tagsCache) return tagsCache;
    try {
      const r = await chrome.storage.local.get(TAGS_KEY);
      tagsCache = r[TAGS_KEY] && typeof r[TAGS_KEY] === 'object' ? r[TAGS_KEY] : {};
    } catch (e) {
      tagsCache = {};
    }
    return tagsCache;
  }

  // popup/options 修改标签后调用，强制下次重新读取
  function invalidateTags() {
    tagsCache = null;
  }

  const sameTagList = (left, right) =>
    left.length === right.length && left.every((tag, index) => tag === right[index]);

  // 合并多份标签列表为并集：已有标签优先（先到先保留），去除「其他」兜底，再限数。
  // 用于把同一地址的多个书签的标签收敛为一致集合，避免同址不同标。
  function unionTagLists(lists) {
    const seen = [];
    (lists || []).forEach(list => {
      (list || []).forEach(tag => {
        const t = normalizeTag(tag);
        if (!t || t === FALLBACK_TAG) return;
        if (!seen.includes(t) && seen.length < MAX_TAGS_PER_BOOKMARK) seen.push(t);
      });
    });
    return seen;
  }

  function applyTagChangesLocally(map, changes, mode) {
    let changed = false;
    Object.entries(changes || {}).forEach(([id, value]) => {
      const current = map[id] || [];
      let next = null;
      if (mode === 'merge' && Array.isArray(value))
        next = [...new Set([...current, ...value])].slice(0, MAX_TAGS_PER_BOOKMARK);
      else if (mode === 'remove' && Array.isArray(value)) {
        const remove = new Set(value);
        next = current.filter(tag => !remove.has(tag));
      } else if (Array.isArray(value)) next = [...new Set(value)].slice(0, MAX_TAGS_PER_BOOKMARK);
      if (next && next.length) {
        if (!sameTagList(current, next)) {
          map[id] = next;
          changed = true;
        }
      } else if (Object.prototype.hasOwnProperty.call(map, id)) {
        delete map[id];
        changed = true;
      }
    });
    return changed;
  }

  // 所有 UI 标签写入交由后台 Service Worker 串行化，避免与原生收藏自动打标互相覆盖。
  async function persistTagChanges(changes, mode) {
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
        const result = await chrome.runtime.sendMessage({
          type: TAG_MUTATION_MESSAGE,
          changes,
          mode
        });
        if (result && result.ok) {
          invalidateTags();
          return result;
        }
      }
    } catch (e) {
      /* Service Worker 重启时回退本地写入 */
    }
    try {
      const stored = await chrome.storage.local.get(TAGS_KEY);
      const next =
        stored[TAGS_KEY] && typeof stored[TAGS_KEY] === 'object' ? { ...stored[TAGS_KEY] } : {};
      const changed = applyTagChangesLocally(next, changes, mode);
      if (changed) await chrome.storage.local.set({ [TAGS_KEY]: next });
      tagsCache = next;
      return { ok: true, changed };
    } catch (e) {
      return { ok: false, changed: false };
    }
  }

  // 同步读（可能尚未加载，返回 null）
  function getTags() {
    return tagsCache;
  }

  // 规范化单个标签：去首尾空白、折叠内部空白、限长；非法返回空串
  function normalizeTag(raw) {
    return String(raw == null ? '' : raw)
      .trim()
      .replace(/\s+/g, ' ')
      .slice(0, MAX_TAG_LEN);
  }

  // ---- 固定标签池（收敛标签种类，最多 ~50 个）----
  // AI 打标 / 建议标签 / 写入归一化都只允许池内标签；池外一律归 FALLBACK_TAG。
  // 存储：chrome.storage.local 的 bmFixedTags（数组，可配置覆盖；未配置用默认）。
  const FIXED_TAGS_KEY = C.STORAGE_KEYS?.FIXED_TAGS || 'bmFixedTags';
  const TAG_RULES_KEY = C.STORAGE_KEYS?.TAG_RULES || 'bmTagRules';
  const LEGACY_DOMAIN_GROUPS_MIGRATED_KEY =
    C.STORAGE_KEYS?.DOMAIN_GROUPS_MIGRATED || 'bmDomainGroupsMigrated';
  const FALLBACK_TAG = C.LIMITS?.FALLBACK_TAG || '其他';

  const LEGACY_DEFAULT_FIXED_TAGS = R.LEGACY_DEFAULT_FIXED_TAGS || [];
  const DEFAULT_FIXED_TAGS = R.DEFAULT_FIXED_TAGS || [];
  const MAX_FIXED_TAGS = C.LIMITS?.MAX_FIXED_TAGS || 50;

  // 高置信域名规则优先于标题/路径泛词和 LLM。规则只产出固定池已有标签，
  // 因此用户自定义标签池仍是最终边界；数组顺序也是单书签标签的优先级。
  const DOMAIN_TAG_RULES = R.DOMAIN_TAG_RULES || [];

  let fixedTagsCache = null; // null = 未加载
  let tagRulesCache = null; // { domain: { keyword: tags[] }, keyword: { keyword: tags[] } }

  function upgradeDefaultFixedTags(tags) {
    if (!Array.isArray(tags) || tags.length !== LEGACY_DEFAULT_FIXED_TAGS.length) return tags;
    const isLegacyDefault = tags.every((tag, index) => tag === LEGACY_DEFAULT_FIXED_TAGS[index]);
    return isLegacyDefault ? [...DEFAULT_FIXED_TAGS] : tags;
  }

  function resolveFixedTagsFromRecord(r) {
    const hasStoredPool = r && Array.isArray(r[FIXED_TAGS_KEY]);
    const stored = hasStoredPool ? r[FIXED_TAGS_KEY].map(normalizeTag).filter(Boolean) : [];
    const cfg = hasStoredPool ? upgradeDefaultFixedTags(stored) : [...DEFAULT_FIXED_TAGS];
    // 用户配置（含「其他」兜底）；未配置用默认池
    const list = [...new Set(cfg)];
    if (!list.includes(FALLBACK_TAG)) list.push(FALLBACK_TAG);
    return list.slice(0, MAX_FIXED_TAGS);
  }

  async function loadFixedTags() {
    if (fixedTagsCache) return fixedTagsCache;
    try {
      const r = await chrome.storage.local.get(FIXED_TAGS_KEY);
      fixedTagsCache = resolveFixedTagsFromRecord(r);
    } catch (e) {
      fixedTagsCache = [...DEFAULT_FIXED_TAGS, FALLBACK_TAG];
    }
    return fixedTagsCache;
  }

  // options/popup 修改池后调用
  function invalidateFixedTags() {
    fixedTagsCache = null;
    invalidateDomainGroups();
  }

  // 同步读池（可能未加载，返回 null）
  function getFixedTags() {
    return fixedTagsCache;
  }

  function normalizeTagRuleMap(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const entries = [];
    Object.entries(raw).forEach(([rawKey, rawTags]) => {
      const key = String(rawKey || '').trim();
      if (!key) return;
      const values = Array.isArray(rawTags) ? rawTags : String(rawTags || '').split(/[,，、;；]/);
      const tags = [...new Set(values.map(normalizeTag).filter(Boolean))];
      if (tags.length) entries.push([key, tags]);
    });
    return Object.fromEntries(entries);
  }

  function mergeLegacyDomainGroups(rules, legacyGroups) {
    const merged = {
      domain: { ...rules.domain },
      keyword: { ...rules.keyword }
    };
    if (!legacyGroups || typeof legacyGroups !== 'object' || Array.isArray(legacyGroups))
      return merged;
    Object.entries(legacyGroups).forEach(([rawDomain, rawCategory]) => {
      const domain = String(rawDomain || '')
        .trim()
        .toLowerCase()
        .replace(/^www\./, '');
      const category = normalizeTag(rawCategory);
      if (!domain || !category) return;
      const existing = Object.keys(merged.domain).some(key => key.toLowerCase() === domain);
      if (!existing) merged.domain[domain] = [category];
    });
    return merged;
  }

  function normalizeTagRules(raw, legacyGroups) {
    raw = raw && typeof raw === 'object' ? raw : {};
    const rules = {
      domain: normalizeTagRuleMap(raw.domain),
      keyword: normalizeTagRuleMap(raw.keyword)
    };
    return mergeLegacyDomainGroups(rules, legacyGroups);
  }

  function resolveTagRulesFromRecord(r) {
    const legacyGroups = r && !r[LEGACY_DOMAIN_GROUPS_MIGRATED_KEY] ? r.bmDomainGroups : null;
    return normalizeTagRules(r && r[TAG_RULES_KEY], legacyGroups);
  }

  async function loadTagRules() {
    if (tagRulesCache) return tagRulesCache;
    try {
      const r = await chrome.storage.local.get([
        TAG_RULES_KEY,
        'bmDomainGroups',
        LEGACY_DOMAIN_GROUPS_MIGRATED_KEY
      ]);
      tagRulesCache = resolveTagRulesFromRecord(r);
    } catch (e) {
      tagRulesCache = normalizeTagRules();
    }
    return tagRulesCache;
  }

  function invalidateTagRules() {
    tagRulesCache = null;
    invalidateDomainGroups();
  }

  function getTagRules() {
    return tagRulesCache;
  }

  // 归一化任意标签到池：①精确 ②大小写不敏感 ③用户标签包含池标签（子串，防短词误伤）→ 池标签；否则 FALLBACK_TAG
  function normalizeToPool(tag) {
    const t = normalizeTag(tag);
    if (!t) return '';
    const pool = fixedTagsCache || [...DEFAULT_FIXED_TAGS, FALLBACK_TAG];
    if (pool.includes(t)) return t;
    const lower = t.toLowerCase();
    const byCase = pool.find(p => p.toLowerCase() === lower);
    if (byCase) return byCase;
    // 子串匹配：用户标签包含池标签才归并（"前端开发"→"前端"）；
    // 池标签为纯英文且 <3 字符（如 AI）不参与子串匹配，避免 "gmail"→"AI" 误伤；
    // 池标签含中文（如 前端）>=2 字符即可参与（中文 2 字是完整词）。
    if (lower.length >= 2) {
      const bySub = pool.find(p => {
        const pl = p.toLowerCase();
        if (pl === FALLBACK_TAG) return false;
        if (pl.length < 3 && !/[\u4e00-\u9fa5]/.test(pl)) return false; // 短英文池标签不做子串
        return pl.length <= lower.length && lower.includes(pl);
      });
      if (bySub) return bySub;
    }
    return FALLBACK_TAG;
  }

  function inferDomainTags(item, poolOverride) {
    let host = String((item && item.host) || '')
      .toLowerCase()
      .replace(/^www\./, '');
    if (!host && item && item.url) {
      try {
        host = new URL(item.url).hostname.toLowerCase().replace(/^www\./, '');
      } catch (e) {
        return [];
      }
    }
    if (!host) return [];
    const pool =
      Array.isArray(poolOverride) && poolOverride.length
        ? poolOverride
        : fixedTagsCache || [...DEFAULT_FIXED_TAGS, FALLBACK_TAG];
    const tags = [];
    const add = name => {
      const found = pool.find(tag => String(tag).toLowerCase() === name.toLowerCase());
      if (found && found !== FALLBACK_TAG && !tags.includes(found) && tags.length < 3)
        tags.push(found);
    };
    DOMAIN_TAG_RULES.forEach(rule => {
      if (rule.signals.some(signal => matchesDomainSignal(host, signal))) rule.tags.forEach(add);
    });
    return tags;
  }

  function matchCustomTagRules(item, rulesOverride, poolOverride) {
    const rules = normalizeTagRules(rulesOverride || tagRulesCache);
    const pool =
      Array.isArray(poolOverride) && poolOverride.length
        ? poolOverride
        : fixedTagsCache || [...DEFAULT_FIXED_TAGS, FALLBACK_TAG];
    let host = String((item && item.host) || '')
      .toLowerCase()
      .replace(/^www\./, '');
    let pathname = '';
    if (item && item.url) {
      try {
        const parsed = new URL(item.url);
        host = parsed.hostname.toLowerCase().replace(/^www\./, '') || host;
        try {
          pathname = decodeURIComponent(parsed.pathname);
        } catch (e) {
          pathname = parsed.pathname;
        }
      } catch (e) {
        /* 无效 URL 仍允许标题和显式 host 参与关键字规则 */
      }
    }
    const keywordText = [(item && item.title) || '', host, pathname].join(' ').toLowerCase();
    const findTags = (map, text, isDomain) => {
      const tags = [];
      Object.entries(map).forEach(([signal, values]) => {
        const matched = isDomain
          ? matchesDomainSignal(text, signal)
          : text.includes(signal.toLowerCase());
        if (!matched) return;
        values.forEach(value => {
          const found = pool.find(tag => String(tag).toLowerCase() === String(value).toLowerCase());
          if (
            found &&
            found !== FALLBACK_TAG &&
            !tags.includes(found) &&
            tags.length < MAX_TAGS_PER_BOOKMARK
          ) {
            tags.push(found);
          }
        });
      });
      return tags;
    };
    return {
      domain: findTags(rules.domain, host, true),
      keyword: findTags(rules.keyword, keywordText, false)
    };
  }

  function inferHighConfidenceTags(item, poolOverride) {
    const pool =
      Array.isArray(poolOverride) && poolOverride.length
        ? poolOverride
        : fixedTagsCache || [...DEFAULT_FIXED_TAGS, FALLBACK_TAG];
    const custom = matchCustomTagRules(item, tagRulesCache, pool);
    const tags = [];
    const add = value => {
      const found = pool.find(
        tag => String(tag).toLowerCase() === String(value || '').toLowerCase()
      );
      if (
        found &&
        found !== FALLBACK_TAG &&
        !tags.includes(found) &&
        tags.length < MAX_TAGS_PER_BOOKMARK
      ) {
        tags.push(found);
      }
    };
    custom.domain.forEach(add);
    inferDomainTags(item, pool).forEach(add);
    custom.keyword.forEach(add);
    return tags;
  }

  // 覆盖设置（新增/编辑抽屉保存用）：归一化到固定池、去重、限数
  async function setTags(id, tags) {
    if (!id) return false;
    await loadFixedTags();
    const clean = [...new Set((tags || []).map(t => normalizeToPool(t)).filter(Boolean))].slice(
      0,
      MAX_TAGS_PER_BOOKMARK
    );
    const result = await persistTagChanges({ [id]: clean.length ? clean : null });
    if (!result.ok) return false;
    // 标签原生同步开启时，由后台防抖写入内部书签目录。
    scheduleSyncTags();
    return true;
  }

  // 批量覆盖标签：先在内存中完成全部变更，再一次写入 local，避免大批操作反复序列化整张映射表。
  async function setTagsBatch(changes, mode) {
    await loadFixedTags();
    const next = {};
    Object.entries(changes || {}).forEach(([id, tags]) => {
      if (tags == null) {
        next[id] = null;
        return;
      }
      const clean = [
        ...new Set((tags || []).map(tag => normalizeToPool(tag)).filter(Boolean))
      ].slice(0, MAX_TAGS_PER_BOOKMARK);
      next[id] = clean.length ? clean : null;
    });
    if (!Object.keys(next).length) return true;
    const result = await persistTagChanges(next, mode);
    if (result.ok) {
      scheduleSyncTags();
      return true;
    }
    return false;
  }

  async function mergeTagsBatch(changes) {
    return setTagsBatch(changes, 'merge');
  }

  // ================= 标签原生同步（由 background 写入内部书签目录） =================
  // UI 仅通过消息请求后台同步，避免扩展 ID 和存储配额限制。
  const SYNC_STATUS_KEY = C.STORAGE_KEYS?.TAG_SYNC_STATUS || 'bmTagSyncStatus';
  const NATIVE_SYNC_ENABLED_KEY = C.STORAGE_KEYS?.NATIVE_SYNC_ENABLED || 'bmNativeTagSyncEnabled';
  const NATIVE_SYNC_REQUEST_KEY = C.STORAGE_KEYS?.NATIVE_SYNC_REQUEST || 'bmNativeTagSyncRequest';
  const NATIVE_SYNC_COMPLETED_REQUEST_KEY =
    C.STORAGE_KEYS?.NATIVE_SYNC_COMPLETED_REQUEST || 'bmNativeTagSyncCompletedRequest';
  const NATIVE_SYNC_CONFIG_REQUEST_KEY =
    C.STORAGE_KEYS?.NATIVE_SYNC_CONFIG_REQUEST || 'bmNativeTagSyncConfigRequest';
  const NATIVE_SYNC_MESSAGE = C.MESSAGES?.NATIVE_SYNC || 'bmNativeTagSync';
  const NATIVE_SYNC_WAKE_ACTION = C.MESSAGES?.NATIVE_SYNC_WAKE || 'wakePendingSetting';
  const NATIVE_SYNC_SETTING_ALARM = 'bm-native-sync-setting';
  const NATIVE_SYNC_SETTING_RETRY_PERIOD_MINUTES = 0.5;
  const NATIVE_SYNC_ROOT_TITLE = C.LIMITS?.NATIVE_SYNC_ROOT_TITLE || '书签管家同步数据（请勿修改）';

  function nativeSyncSettingAlarmName(requestId) {
    return NATIVE_SYNC_SETTING_ALARM + '-' + requestId;
  }

  function isNativeSyncRoot(node) {
    return !!node && !node.url && node.title === NATIVE_SYNC_ROOT_TITLE;
  }

  class NativeSyncResponseError extends Error {}

  async function requestNativeTagSync(action, payload) {
    if (!chrome.runtime || typeof chrome.runtime.sendMessage !== 'function')
      return { ok: false, changed: false };
    const result = await chrome.runtime.sendMessage({
      type: NATIVE_SYNC_MESSAGE,
      action,
      ...(payload || {})
    });
    if (!result || !result.ok) {
      throw new NativeSyncResponseError((result && result.error) || '原生标签同步失败');
    }
    return result;
  }

  const CLOSED_NATIVE_SYNC_CHANNEL =
    /(?:message (?:channel|port) closed|asynchronous response.*channel closed)/i;
  const LEGACY_CLOSED_NATIVE_SYNC_CHANNEL =
    /^A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received\.?$/i;
  let nativeHydrationRequest = null;
  let nativeSyncSettingIntent = 0;
  let nativeConfigWriteIntent = 0;

  function isClosedNativeSyncChannel(error) {
    return (
      !(error instanceof NativeSyncResponseError) &&
      CLOSED_NATIVE_SYNC_CHANNEL.test(String(error && (error.message || error)))
    );
  }

  function nativeSyncTransportErrorKind(status) {
    if (!status || !CLOSED_NATIVE_SYNC_CHANNEL.test(String(status.lastError || ''))) return '';
    if (status.errorKind === 'transport') return 'transport';
    // 旧版本未记录错误来源；只迁移 Chrome 固定的原始文案，避免误清业务错误。
    if (
      status.errorKind == null &&
      LEGACY_CLOSED_NATIVE_SYNC_CHANNEL.test(String(status.lastError))
    ) {
      return 'legacy-transport';
    }
    return '';
  }

  async function clearClosedNativeSyncStatus() {
    try {
      const stored = await chrome.storage.local.get(SYNC_STATUS_KEY);
      const status = stored[SYNC_STATUS_KEY];
      const errorKind = nativeSyncTransportErrorKind(status);
      if (!errorKind) return false;
      const result = await requestNativeTagSync('clearTransportError', {
        status: { lastError: status.lastError, at: status.at, errorKind }
      });
      return !!result.changed;
    } catch (e) {
      return false;
    }
  }

  function requestNativeTagHydration(configSnapshot) {
    // 设置页的快照请求不能与无快照的普通水合共用；后台要用它识别
    // 水合期间刚被用户保存的标签配置。
    if (configSnapshot) return requestNativeTagSync('hydrate', { configSnapshot });
    if (nativeHydrationRequest) return nativeHydrationRequest;
    const request = requestNativeTagSync('hydrate');
    nativeHydrationRequest = request;
    request
      .finally(() => {
        if (nativeHydrationRequest === request) nativeHydrationRequest = null;
      })
      .catch(() => {});
    return request;
  }

  function normalizeConfigFixedTags(tags) {
    if (!Array.isArray(tags)) return null;
    return [...new Set(tags.map(normalizeTag).filter(Boolean))].slice(0, MAX_FIXED_TAGS);
  }

  async function saveSyncedTagConfiguration(fixedTags, tagRules) {
    const normalized = normalizeConfigFixedTags(fixedTags);
    if (!normalized) throw new Error('固定标签格式无效');
    const requestId =
      globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function'
        ? 'config-' + globalThis.crypto.randomUUID()
        : 'config-' + Date.now().toString(36) + '-' + (++nativeConfigWriteIntent).toString(36);
    const rules = normalizeTagRules(tagRules);
    // 只先持久化请求，实际配置写入与远端水合在后台同一队列中串行执行。
    // 这样保存发生在水合期间时，用户值必定在该次水合之后落盘。
    await chrome.storage.local.set({
      [NATIVE_SYNC_CONFIG_REQUEST_KEY]: {
        id: requestId,
        fixedTags: normalized,
        tagRules: rules
      }
    });
    invalidateFixedTags();
    invalidateTagRules();
    try {
      await requestNativeTagSync('saveConfig', { id: requestId });
    } catch (e) {
      // 请求已经持久化；MV3 消息通道在重载时关闭也会由 storage 事件或下次启动补跑。
      if (!isClosedNativeSyncChannel(e)) throw e;
    }
    return true;
  }

  async function initializeSyncedTagConfiguration(configSnapshot) {
    try {
      await clearClosedNativeSyncStatus();
      const result = await requestNativeTagHydration(configSnapshot);
      if (result.changed) {
        invalidateFixedTags();
        invalidateTagRules();
      }
      return !!result.changed;
    } catch (e) {
      if (isClosedNativeSyncChannel(e)) {
        await clearClosedNativeSyncStatus();
        return false;
      }
      throw e;
    }
  }

  function watchTagConfiguration(onChange) {
    const onChanged = chrome.storage && chrome.storage.onChanged;
    if (!onChanged || typeof onChanged.addListener !== 'function') return;
    onChanged.addListener((changes, area) => {
      if (area !== 'local' || (!changes[FIXED_TAGS_KEY] && !changes[TAG_RULES_KEY])) return;
      if (onChange) onChange();
    });
  }

  let syncTimer = null;

  function wakePendingNativeSyncSetting() {
    try {
      if (!chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') return;
      const pending = chrome.runtime.sendMessage({
        type: NATIVE_SYNC_MESSAGE,
        action: NATIVE_SYNC_WAKE_ACTION
      });
      // 此消息仅用于唤醒后台，后台会同步确认接收；绝不等待书签读写结果。
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch (e) {
      /* storage 事件和闹钟仍会补跑持久化请求 */
    }
  }

  async function getTagSyncEnabled() {
    try {
      const local = await chrome.storage.local.get(NATIVE_SYNC_ENABLED_KEY);
      return local[NATIVE_SYNC_ENABLED_KEY] === true;
    } catch (e) {
      return false;
    }
  }

  async function setTagSyncEnabled(enabled) {
    const target = !!enabled;
    const requestId =
      globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function'
        ? 'setting-' + globalThis.crypto.randomUUID()
        : 'setting-' + Date.now().toString(36) + '-' + (++nativeSyncSettingIntent).toString(36);
    const at = Date.now();
    // 设置页不等待书签读写完成。请求先持久化，再用无等待唤醒、storage 事件和闹钟三路触发后台。
    await chrome.storage.local.set({
      [NATIVE_SYNC_ENABLED_KEY]: target,
      [NATIVE_SYNC_REQUEST_KEY]: { id: requestId, target, at },
      [SYNC_STATUS_KEY]: {
        lastError: '',
        at,
        pending: true,
        target,
        requestId,
        phase: 'queued',
        step: 1,
        totalSteps: 5
      }
    });
    wakePendingNativeSyncSetting();
    try {
      if (chrome.alarms && typeof chrome.alarms.create === 'function') {
        // 单次 alarm 触发时若 Worker 队列仍繁忙会被 Chrome 删除；保留短周期兜底，
        // 直到后台明确完成这次请求后才清理。
        await chrome.alarms.create(nativeSyncSettingAlarmName(requestId), {
          when: Date.now() + 100,
          periodInMinutes: NATIVE_SYNC_SETTING_RETRY_PERIOD_MINUTES
        });
        // storage.onChanged 可能在当前页面创建闹钟前已完成任务；只清理由该请求创建的
        // 闹钟，避免它之后每 30 秒无意义地唤醒 Service Worker。
        if (typeof chrome.alarms.clear === 'function') {
          const stored = await chrome.storage.local.get([
            NATIVE_SYNC_REQUEST_KEY,
            NATIVE_SYNC_COMPLETED_REQUEST_KEY
          ]);
          const request = stored[NATIVE_SYNC_REQUEST_KEY];
          if (
            !request ||
            request.id !== requestId ||
            stored[NATIVE_SYNC_COMPLETED_REQUEST_KEY] === requestId
          ) {
            await chrome.alarms.clear(nativeSyncSettingAlarmName(requestId));
          }
        }
      }
    } catch (e) {
      /* storage 事件和 Service Worker 启动恢复仍会处理该持久化请求 */
    }
    return target;
  }

  async function migrateTagSyncUrl(id, oldUrl, newUrl) {
    const result = await requestNativeTagSync('migrateUrl', { id, oldUrl, newUrl });
    return !!result.changed;
  }

  async function setTagSyncStatus(lastError) {
    const at = Date.now();
    const status = lastError
      ? { lastError: String(lastError), at, errorKind: 'sync' }
      : { lastError: '', at, lastSuccessAt: at };
    try {
      await chrome.storage.local.set({ [SYNC_STATUS_KEY]: status });
    } catch (e) {
      /* 状态写入不能掩盖真实同步错误 */
    }
  }

  async function pushTagsToCloud() {
    try {
      if (!(await getTagSyncEnabled())) return false;
      const result = await requestNativeTagSync('publish', { includeConfig: true });
      return !!result.changed;
    } catch (e) {
      if (isClosedNativeSyncChannel(e)) {
        await clearClosedNativeSyncStatus();
        return false;
      }
      await setTagSyncStatus((e && e.message) || e);
      throw e;
    }
  }

  async function forceResyncTags() {
    try {
      const result = await requestNativeTagSync('forceResync');
      return !!result.ok;
    } catch (e) {
      if (isClosedNativeSyncChannel(e)) {
        await clearClosedNativeSyncStatus();
        return false;
      }
      await setTagSyncStatus((e && e.message) || e);
      throw e;
    }
  }

  // UI 操作后的兜底发布；后台同时监听本地标签变更。
  function scheduleSyncTags() {
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = setTimeout(async () => {
      syncTimer = null;
      // 后台监听 bmTags 的变更并按 URL 分片写入；这里仅保留 UI 操作的兜底触发。
      try {
        await pushTagsToCloud();
      } catch (e) {
        /* 后台会持久化同步错误 */
      }
    }, 1500);
  }

  // 从原生书签内部目录拉取并应用最新 URL 标签记录。
  async function pullTagsFromCloud() {
    try {
      if (!(await getTagSyncEnabled())) return false;
      const result = await requestNativeTagHydration();
      return !!result.changed;
    } catch (e) {
      if (isClosedNativeSyncChannel(e)) {
        await clearClosedNativeSyncStatus();
        return false;
      }
      await setTagSyncStatus((e && e.message) || e);
      return false;
    }
  }

  // 注册本地标签变化监听，供 UI 在后台完成原生目录合并后刷新。
  function watchTagSync(onChange) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes[TAGS_KEY]) return;
      if (onChange) onChange();
    });
  }

  // 追加单个标签（归一化到池、去重、限数）；返回是否新增成功
  async function addTag(id, tag) {
    await loadFixedTags();
    const t = normalizeToPool(tag);
    if (!t || !id) return false;
    const result = await persistTagChanges({ [id]: [t] }, 'merge');
    const ok = !!(result.ok && result.changed);
    if (ok) scheduleSyncTags();
    return ok;
  }

  // 移除单个标签；空数组时删除该书的标签记录
  async function removeTag(id, tag) {
    if (!id) return;
    const result = await persistTagChanges({ [id]: [tag] }, 'remove');
    if (result && result.ok && result.changed) scheduleSyncTags();
  }

  // 删除书签时清理其标签记录
  async function clearTags(id) {
    if (!id) return;
    const result = await persistTagChanges({ [id]: null });
    if (result && result.ok && result.changed) scheduleSyncTags();
  }

  // 全部标签及计数：{ tag: count }（仅统计已加载的数据）
  function getTagStats() {
    const g = tagsCache;
    const stats = {};
    if (g) {
      Object.keys(g).forEach(id => {
        (g[id] || []).forEach(t => {
          stats[t] = (stats[t] || 0) + 1;
        });
      });
    }
    return stats;
  }

  // 本地建议优先级：用户域名规则 → 公共预设 → 用户关键字规则 → 通用分类。
  function suggestTags(item) {
    const tags = inferHighConfidenceTags(item);
    const cat = categorize(item.host || '', item.url || '', item.title || '');
    if (cat && cat !== '未分类') tags.push(cat);
    const dom = getRegisteredDomain(item.host || '');
    if (dom && !tags.includes(dom)) tags.push(dom);
    // 只保留池内且非「其他」的建议
    return [...new Set(tags.map(t => normalizeToPool(t)))]
      .filter(t => t && t !== FALLBACK_TAG)
      .slice(0, MAX_TAGS_PER_BOOKMARK);
  }

  // ---- 隐藏书签：从日常视图（New Tab/标签页/清理统计）排除，但不删除 ----
  // 存储：chrome.storage.local 的 bmHiddenIds（书签 id 数组）与 bmHiddenUrls（URL 键数组）。
  // Chrome 在重启、重新登录或书签同步冲突后会重新分配书签 ID，只按 ID 记录会让隐藏
  // 在这之后失效。URL 键跟随书签本体，因此两份都写，判定时任一命中即视为隐藏。
  const HIDDEN_KEY = C.STORAGE_KEYS?.HIDDEN_IDS || 'bmHiddenIds';
  const HIDDEN_URLS_KEY = C.STORAGE_KEYS?.HIDDEN_URLS || 'bmHiddenUrls';
  let hiddenCache = null; // Set 或 null（书签 id）
  let hiddenUrlCache = null; // Set 或 null（URL 键，与 background.syncUrlKey 同算法）
  // 缓存是否落后于 storage。这里只标记「需要重读」而不清空缓存：清空会让 isHidden
  // 在重读完成前对所有书签返回 false，界面表现为隐藏书签整批突然又显示出来。
  let hiddenStale = false;
  // 失效代数。读取进行中又有新写入时，读完的结果可能已经过期，必须继续标记落后，
  // 否则读到一半就被「读到的最新」错觉覆盖，此后再也不重读。
  let hiddenStaleEpoch = 0;
  let hiddenLoading = null;
  // 隐藏的读改写必须串行：两个并发的切换各自持有一份独立快照时，后写会覆盖先写，
  // 表现为「隐藏成功之后又有一部分隐藏书签回来了」。
  let hiddenMutationQueue = Promise.resolve();

  function queueHiddenMutation(task) {
    const result = hiddenMutationQueue.then(task, task);
    hiddenMutationQueue = result.catch(() => {});
    return result;
  }

  function normalizeHiddenUrlList(raw) {
    return Array.isArray(raw)
      ? raw
          .map(item =>
            String(item || '')
              .trim()
              .toLowerCase()
          )
          .filter(Boolean)
      : [];
  }

  // 读取失败时保留上一次成功读取的快照（若有），不缓存空集合：空集合会让 isHidden
  // 对所有书签返回 false，并且此后不再重读。
  async function loadHiddenIds() {
    if (hiddenCache && !hiddenStale) return hiddenCache;
    // 并发调用共用一个请求：两次并发读取可能一旧一新，后完成的那次会覆盖新值。
    if (hiddenLoading) return hiddenLoading;
    let epoch = hiddenStaleEpoch;
    const task = (async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const r = await chrome.storage.local.get([HIDDEN_KEY, HIDDEN_URLS_KEY]);
          // 读盘期间如果又有新写入或失效标记，说明刚读到的是过期快照：
          // 禁止拿旧数据反盖新缓存，优先重读或保留当前可信内存快照。
          if (hiddenStaleEpoch !== epoch) {
            epoch = hiddenStaleEpoch;
            if (attempt < 2) continue;
            if (hiddenCache) {
              hiddenStale = true;
              return hiddenCache;
            }
          }
          hiddenCache = new Set(Array.isArray(r[HIDDEN_KEY]) ? r[HIDDEN_KEY].map(String) : []);
          hiddenUrlCache = new Set(normalizeHiddenUrlList(r[HIDDEN_URLS_KEY]));
          hiddenStale = hiddenStaleEpoch !== epoch;
          return hiddenCache;
        } catch (e) {
          // 首次读取失败时再试一次，避免扩展刚唤醒时把整库隐藏误判为全部可见。
          if (attempt === 2) {
            if (!hiddenCache) return new Set();
            return hiddenCache;
          }
        }
      }
      return hiddenCache || new Set();
    })();
    hiddenLoading = task;
    try {
      return await task;
    } finally {
      if (hiddenLoading === task) hiddenLoading = null;
    }
  }

  // 已隐藏的 URL 键集合（未加载时返回空集合，调用前应先 loadHiddenIds）。
  async function loadHiddenUrls() {
    await loadHiddenIds();
    return hiddenUrlCache || new Set();
  }

  // ---- 常用书签统计（本地打开次数与最近使用时间，用于新标签页搜索排序）----
  const BOOKMARK_USAGE_KEY = C.STORAGE_KEYS?.BOOKMARK_USAGE || 'bmBookmarkUsage';
  const USAGE_MAX_ENTRIES = C.LIMITS?.USAGE_MAX_ENTRIES || 2000;
  let usageCache = null;
  let usageStale = false;
  let usageLoading = null;
  let usageMutationQueue = Promise.resolve();

  function queueUsageMutation(task) {
    const result = usageMutationQueue.then(task, task);
    usageMutationQueue = result.catch(() => {});
    return result;
  }

  function normalizeUsageEntry(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const count = Number(raw.count);
    const lastUsed = Number(raw.lastUsed);
    const safeCount = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
    const safeLastUsed = Number.isFinite(lastUsed) && lastUsed > 0 ? Math.floor(lastUsed) : 0;
    if (!safeCount && !safeLastUsed) return null;
    return { count: safeCount, lastUsed: safeLastUsed };
  }

  function normalizeUsageMap(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object') return out;
    for (const [k, v] of Object.entries(raw)) {
      const key = String(k || '')
        .trim()
        .toLowerCase();
      if (!key) continue;
      const entry = normalizeUsageEntry(v);
      if (entry) out[key] = entry;
    }
    return out;
  }

  function pruneUsageMap(map) {
    const entries = Object.entries(map);
    if (entries.length <= USAGE_MAX_ENTRIES) return map;
    entries.sort((a, b) => {
      const lastDiff = (b[1].lastUsed || 0) - (a[1].lastUsed || 0);
      if (lastDiff !== 0) return lastDiff;
      return (b[1].count || 0) - (a[1].count || 0);
    });
    const pruned = {};
    for (let i = 0; i < USAGE_MAX_ENTRIES; i++) {
      pruned[entries[i][0]] = entries[i][1];
    }
    return pruned;
  }

  function getBookmarkUsageKey(itemOrUrl, fallbackId) {
    if (itemOrUrl && typeof itemOrUrl === 'object') {
      const rawKey = String(itemOrUrl.key || '')
        .trim()
        .toLowerCase();
      if (rawKey) return rawKey;
      const derived = itemOrUrl.url ? urlKey(itemOrUrl.url) : '';
      if (derived) return derived;
      if (itemOrUrl.id != null && String(itemOrUrl.id).trim()) {
        return 'id:' + String(itemOrUrl.id).trim().toLowerCase();
      }
    } else if (typeof itemOrUrl === 'string' && itemOrUrl.trim()) {
      const derived = urlKey(itemOrUrl);
      if (derived) return derived;
    }
    if (fallbackId != null && String(fallbackId).trim()) {
      return 'id:' + String(fallbackId).trim().toLowerCase();
    }
    return '';
  }

  async function loadBookmarkUsage() {
    if (usageCache && !usageStale) return usageCache;
    if (usageLoading) return usageLoading;
    const task = (async () => {
      try {
        const record = await chrome.storage.local.get(BOOKMARK_USAGE_KEY);
        usageCache = normalizeUsageMap(record && record[BOOKMARK_USAGE_KEY]);
        usageStale = false;
        return usageCache;
      } catch (e) {
        return usageCache || {};
      }
    })();
    usageLoading = task;
    try {
      return await task;
    } finally {
      if (usageLoading === task) usageLoading = null;
    }
  }

  function invalidateBookmarkUsage() {
    usageStale = true;
  }

  function getBookmarkUsage(itemOrUrl, fallbackId) {
    if (!usageCache) return { count: 0, lastUsed: 0 };
    const key = getBookmarkUsageKey(itemOrUrl, fallbackId);
    if (key && usageCache[key]) return usageCache[key];
    // 兼容仅有 id 兜底记录的历史情况
    const idFallback =
      itemOrUrl && typeof itemOrUrl === 'object' && itemOrUrl.id != null
        ? 'id:' + String(itemOrUrl.id).trim().toLowerCase()
        : fallbackId != null
          ? 'id:' + String(fallbackId).trim().toLowerCase()
          : '';
    if (idFallback && usageCache[idFallback]) return usageCache[idFallback];
    return { count: 0, lastUsed: 0 };
  }

  function recordBookmarkUsage(itemOrUrl, fallbackId, timestamp) {
    const key = getBookmarkUsageKey(itemOrUrl, fallbackId);
    if (!key) return Promise.resolve(null);
    const now = typeof timestamp === 'number' && timestamp > 0 ? Math.floor(timestamp) : Date.now();
    // 乐观更新内存缓存（新建对象避免与已持久化快照共享引用），确保当前页下一次搜索立刻生效
    if (usageCache) {
      const prev = usageCache[key] || { count: 0, lastUsed: 0 };
      usageCache = {
        ...usageCache,
        [key]: {
          count: (prev.count || 0) + 1,
          lastUsed: Math.max(prev.lastUsed || 0, now)
        }
      };
    }
    return queueUsageMutation(async () => {
      let current = {};
      try {
        const record = await chrome.storage.local.get(BOOKMARK_USAGE_KEY);
        current = normalizeUsageMap(record && record[BOOKMARK_USAGE_KEY]);
      } catch (e) {
        current = usageCache ? normalizeUsageMap(usageCache) : {};
      }
      const prev = current[key] || { count: 0, lastUsed: 0 };
      const nextEntry = {
        count: (prev.count || 0) + 1,
        lastUsed: Math.max(prev.lastUsed || 0, now)
      };
      current[key] = nextEntry;
      const pruned = pruneUsageMap(current);
      usageCache = normalizeUsageMap(pruned);
      usageStale = false;
      try {
        await chrome.storage.local.set({ [BOOKMARK_USAGE_KEY]: pruned });
      } catch (e) {
        /* 落盘失败不影响当前跳转 */
      }
      return nextEntry;
    });
  }

  // 单次批量预热分析所需配置（tags / fixedTags / tagRules / domainGroups / hiddenIds / bookmarkUsage），
  // 将原本 4-6 次独立 chrome.storage.local.get IPC 合并为 1 次往返，同时保留各分支原有竞态防护。
  async function preloadAnalysisConfig() {
    const needTags = !tagsCache;
    const needFixedTags = !fixedTagsCache;
    const needTagRules = !tagRulesCache;
    const needHidden = (!hiddenCache || hiddenStale) && !hiddenLoading;
    const needUsage = (!usageCache || usageStale) && !usageLoading;
    const keys = [];
    if (needTags) keys.push(TAGS_KEY);
    if (needFixedTags) keys.push(FIXED_TAGS_KEY);
    if (needTagRules) {
      keys.push(TAG_RULES_KEY, 'bmDomainGroups', LEGACY_DOMAIN_GROUPS_MIGRATED_KEY);
    }
    if (needHidden) {
      keys.push(HIDDEN_KEY, HIDDEN_URLS_KEY);
    }
    if (needUsage) {
      keys.push(BOOKMARK_USAGE_KEY);
    }
    if (keys.length) {
      const hiddenEpoch = hiddenStaleEpoch;
      try {
        const record = await chrome.storage.local.get(keys);
        if (record && typeof record === 'object') {
          if (needTags && !tagsCache) {
            tagsCache =
              record[TAGS_KEY] && typeof record[TAGS_KEY] === 'object' ? record[TAGS_KEY] : {};
          }
          if (needFixedTags && !fixedTagsCache) {
            fixedTagsCache = resolveFixedTagsFromRecord(record);
          }
          if (needTagRules && !tagRulesCache) {
            tagRulesCache = resolveTagRulesFromRecord(record);
          }
          if (needHidden && hiddenStaleEpoch === hiddenEpoch && !hiddenLoading) {
            hiddenCache = new Set(
              Array.isArray(record[HIDDEN_KEY]) ? record[HIDDEN_KEY].map(String) : []
            );
            hiddenUrlCache = new Set(normalizeHiddenUrlList(record[HIDDEN_URLS_KEY]));
            hiddenStale = hiddenStaleEpoch !== hiddenEpoch;
          }
          if (needUsage && !usageLoading) {
            usageCache = normalizeUsageMap(record[BOOKMARK_USAGE_KEY]);
            usageStale = false;
          }
        }
      } catch (e) {
        /* 单次预热失败时交由下方的独立加载器按原有重试/兜底路径补齐 */
      }
    }
    const [domainGroups, tags, fixedTags, tagRules, hiddenIds, bookmarkUsage] = await Promise.all([
      loadDomainGroups().catch(() => ({})),
      loadTags().catch(() => ({})),
      loadFixedTags().catch(() => [...DEFAULT_FIXED_TAGS, FALLBACK_TAG]),
      loadTagRules().catch(() => normalizeTagRules()),
      loadHiddenIds().catch(() => hiddenCache || new Set()),
      loadBookmarkUsage().catch(() => usageCache || {})
    ]);
    return { domainGroups, tags, fixedTags, tagRules, hiddenIds, bookmarkUsage };
  }

  // 标记缓存落后，下次读取时重读。坚持不清空，避免出现「全部可见」的空窗。
  function invalidateHiddenIds() {
    hiddenStale = true;
    hiddenStaleEpoch++;
  }

  // 同步判断（可能未加载，返回 false）。urlKey 命中说明该网址曾被隐藏过，
  // 即使书签 ID 已被 Chrome 重新分配也仍然成立。
  function isHidden(id, urlKey) {
    if (!hiddenCache) return false;
    if (id && hiddenCache.has(String(id))) return true;
    if (urlKey && hiddenUrlCache) return hiddenUrlCache.has(String(urlKey).toLowerCase());
    return false;
  }

  // 把「已隐藏但只记录了 ID」的历史数据补上 URL 键。entries: [{ id, key }]，
  // key 由 urlKey(bookmark.url) 得到。迁移只增不减：解析不出 URL 的 ID 保持原样，
  // 绝不因为拿不到地址而丢掉已有的隐藏记录。
  async function ensureHiddenUrls(entries) {
    if (!Array.isArray(entries) || !entries.length) return false;
    // 与切换隐藏共用同一个串行队列：迁移只增不减，但写入必须排在切换之后，
    // 否则它基于旧快照算出的并集会覆盖掉刚隐藏的网址。
    return queueHiddenMutation(async () => {
      await loadHiddenIds();
      if (!hiddenCache) return false;
      const urls = hiddenUrlCache || new Set();
      let added = false;
      entries.forEach(entry => {
        if (!entry || !entry.id || !entry.key) return;
        if (!hiddenCache.has(String(entry.id))) return;
        const key = String(entry.key).toLowerCase();
        if (urls.has(key)) return;
        urls.add(key);
        added = true;
      });
      if (!added) return false;
      try {
        // 写入前再读一次最新集合：另一个页面可能刚隐藏了新的网址，不能把它覆盖掉。
        const latest = await chrome.storage.local.get(HIDDEN_URLS_KEY);
        const latestUrls = new Set(normalizeHiddenUrlList(latest[HIDDEN_URLS_KEY]));
        urls.forEach(key => latestUrls.add(key));
        await chrome.storage.local.set({ [HIDDEN_URLS_KEY]: [...latestUrls] });
        hiddenUrlCache = latestUrls;
        // 这里只写了 urls、没有重读 ids，无权断言缓存已经是最新：
        // 保持（或设置）落后标记，让下一轮扫描重新对齐 storage。
        hiddenStale = true;
        hiddenStaleEpoch++;
      } catch (e) {
        // 迁移失败不影响本次判定，保持缓存原样，下次扫描会再试。
        return false;
      }
      return true;
    });
  }

  // 设置隐藏状态；返回操作后的状态（true = 已隐藏）。
  // urlKey 让隐藏跟随网址而不是书签 ID：ID 被 Chrome 重新分配后仍能判定与取消。
  // desiredHidden 是界面此刻显示的「点击后应有的状态」：显式传入它，而不是让本函数
  // 自己按 storage 反转。两者不一致时（另一页面刚改过、或 URL 键已命中），自行反转
  // 会让「点隐藏」执行成「取消隐藏」，表现为同一次操作要点两次才生效。
  // relatedIds 用于传入同网址的重复书签 ID，取消隐藏时一并清理，防止扫描重建 URL 键回弹。
  async function toggleHidden(id, urlKey, desiredHidden, relatedIds) {
    if (!id) return false;
    return queueHiddenMutation(async () => {
      const key = urlKey ? String(urlKey).trim().toLowerCase() : '';
      const related = Array.isArray(relatedIds)
        ? relatedIds.map(item => String(item || '')).filter(Boolean)
        : [];
      const targetIds = [...new Set([String(id), ...related])];
      // 读改写直接从 storage 取独立快照，不依赖（也不清空）页面缓存：
      // 既避免用陈旧集合整表覆盖，也不会在写回前留下「全部可见」的空窗。
      const stored = await chrome.storage.local.get([HIDDEN_KEY, HIDDEN_URLS_KEY]);
      const ids = new Set(Array.isArray(stored[HIDDEN_KEY]) ? stored[HIDDEN_KEY].map(String) : []);
      const urls = new Set(normalizeHiddenUrlList(stored[HIDDEN_URLS_KEY]));
      const currentlyHidden =
        targetIds.some(targetId => ids.has(targetId)) || (key && urls.has(key));
      const nowHidden = typeof desiredHidden === 'boolean' ? desiredHidden : !currentlyHidden;
      const alreadyConverged = nowHidden
        ? targetIds.every(targetId => ids.has(targetId)) && (!key || urls.has(key))
        : targetIds.every(targetId => !ids.has(targetId)) && (!key || !urls.has(key));
      if (alreadyConverged) {
        // 已经是目标状态：不重复写盘，但把缓存对齐到刚才读到的 storage 快照。
        hiddenCache = ids;
        hiddenUrlCache = urls;
        hiddenStale = true;
        hiddenStaleEpoch++;
        return nowHidden;
      }
      if (nowHidden) {
        targetIds.forEach(targetId => ids.add(targetId));
        if (key) urls.add(key);
      } else {
        targetIds.forEach(targetId => ids.delete(targetId));
        if (key) urls.delete(key);
      }
      // 写入失败必须向上抛出：静默吞掉会让界面显示「已隐藏」，重开页面后又出现。
      await chrome.storage.local.set({ [HIDDEN_KEY]: [...ids], [HIDDEN_URLS_KEY]: [...urls] });
      // 写入成功后才同步内存快照，中途失败时界面仍按上一次可信状态渲染。
      hiddenCache = ids;
      hiddenUrlCache = urls;
      // 写入值来自本页面读到的快照；其它页面可能紧接着又写过 storage。标记落后，
      // 让下一轮扫描重新对齐，避免本页面长期停留在「少了别人那条隐藏」的状态。
      hiddenStale = true;
      hiddenStaleEpoch++;
      // 与 setTags 保持一致：显式触发一次防抖发布。MV3 下 storage.onChanged
      // 不会唤醒已休眠的 Service Worker，仅靠后台监听可能漏掉隐藏状态变更，
      // 导致标签已同步而隐藏状态从未写入内部书签目录。
      scheduleSyncTags();
      return nowHidden;
    });
  }

  // 批量设置隐藏状态：一次读改写，供「全部取消隐藏」这类操作使用。
  // 逐条调用 toggleHidden 会被串行队列串起来（每条一次 storage 读写 + 一次广播），
  // 隐藏数量上百时明显卡顿。
  async function setHiddenBulk(entries, desiredHidden) {
    const list = Array.isArray(entries) ? entries.filter(Boolean) : [];
    if (!list.length) return false;
    const nowHidden = desiredHidden === true;
    return queueHiddenMutation(async () => {
      const stored = await chrome.storage.local.get([HIDDEN_KEY, HIDDEN_URLS_KEY]);
      const ids = new Set(Array.isArray(stored[HIDDEN_KEY]) ? stored[HIDDEN_KEY].map(String) : []);
      const urls = new Set(normalizeHiddenUrlList(stored[HIDDEN_URLS_KEY]));
      list.forEach(entry => {
        const id = entry && entry.id ? String(entry.id) : '';
        const key = entry && entry.key ? String(entry.key).toLowerCase() : '';
        if (nowHidden) {
          if (id) ids.add(id);
          if (key) urls.add(key);
        } else {
          if (id) ids.delete(id);
          if (key) urls.delete(key);
        }
      });
      await chrome.storage.local.set({ [HIDDEN_KEY]: [...ids], [HIDDEN_URLS_KEY]: [...urls] });
      hiddenCache = ids;
      hiddenUrlCache = urls;
      hiddenStale = true;
      hiddenStaleEpoch++;
      // 与 toggleHidden 一致：显式触发一次防抖发布，让隐藏状态写进原生书签目录
      scheduleSyncTags();
      return nowHidden;
    });
  }

  // 编辑已隐藏书签修改网址后迁移 bmHiddenUrls：保留新网址隐藏，并按库内是否还有同旧网址书签清理旧键。
  async function migrateHiddenUrl(id, oldUrl, newUrl, hasOtherSameOldUrl) {
    const oldKey = oldUrl ? urlKey(oldUrl) : '';
    const newKey = newUrl ? urlKey(newUrl) : '';
    if (!id || !oldKey || !newKey || oldKey === newKey) return false;
    return queueHiddenMutation(async () => {
      const stored = await chrome.storage.local.get([HIDDEN_KEY, HIDDEN_URLS_KEY]);
      const ids = new Set(Array.isArray(stored[HIDDEN_KEY]) ? stored[HIDDEN_KEY].map(String) : []);
      const urls = new Set(normalizeHiddenUrlList(stored[HIDDEN_URLS_KEY]));
      const strId = String(id);
      if (!ids.has(strId) && !urls.has(oldKey)) return false;
      ids.add(strId);
      urls.add(newKey);
      if (!hasOtherSameOldUrl) urls.delete(oldKey);
      await chrome.storage.local.set({ [HIDDEN_KEY]: [...ids], [HIDDEN_URLS_KEY]: [...urls] });
      hiddenCache = ids;
      hiddenUrlCache = urls;
      hiddenStale = true;
      hiddenStaleEpoch++;
      return true;
    });
  }

  // 同域名+同路由检测用的路由键：普通页面取路径第一段（/index.html 视为首页）。
  // hash 路由携带实际页面位置，保留完整路由及参数，避免将不同 SPA 页面误判为同一路由。
  function routeKeyFromParsedUrl(url) {
    const hashRoute = hashRouteOf(url);
    if (hashRoute) return hashRoute;
    let segs = url.pathname.split('/').filter(Boolean);
    if (segs[0] === 'index.html') segs = [];
    return segs.length ? segs[0].toLowerCase() : '(首页)';
  }

  function routeKeyOf(url) {
    try {
      return routeKeyFromParsedUrl(new URL(url));
    } catch (e) {
      return '(无效)';
    }
  }

  // 轻量级元数据（仅解析 host 与归一化 key，供新标签页极速首屏跳过分类/敏感/路由计算）
  function getBookmarkLightMetadata(rawUrl) {
    const url = String(rawUrl || '');
    let host = '';
    let key = url.trim().toLowerCase();
    try {
      const parsed = new URL(url);
      host = parsed.hostname;
      key = urlKeyFromParsedUrl(parsed);
    } catch (e) {
      /* 与 urlKey 的无效 URL 回退一致 */
    }
    return { host, key };
  }

  // 分析器热路径：一次 URL 解析生成全部派生字段，避免 host/key/route/敏感检测各自重新解析。
  function getBookmarkMetadata(rawUrl, title) {
    const url = String(rawUrl || '');
    const safeTitle = String(title || '');
    let host = '';
    let domain = '';
    let key = url.trim().toLowerCase();
    let route = '(无效)';
    let parsed = null;
    try {
      parsed = new URL(url);
      host = parsed.hostname;
      domain = getRegisteredDomain(host);
      key = urlKeyFromParsedUrl(parsed);
      route = routeKeyFromParsedUrl(parsed);
    } catch (e) {
      /* 与 urlKey / routeKeyOf 的无效 URL 回退一致 */
    }
    const searchText = (host + ' ' + url + ' ' + safeTitle).toLowerCase();
    return {
      host,
      domain,
      key,
      route,
      category: categorizeWithHay(host, searchText, domain),
      sensitive: parsed ? detectSensitiveFromParsedUrl(parsed, safeTitle || host || '') : [],
      searchText
    };
  }

  // ---- LLM 服务商预设（popup.js / options.js 共享，DRY）----
  const PROVIDERS = {
    openai: { base: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
    deepseek: { base: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
    grok: { base: 'https://api.x.ai/v1', model: 'grok-2-latest' },
    groq: { base: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile' },
    gemini: {
      base: 'https://generativelanguage.googleapis.com/v1beta/openai',
      model: 'gemini-2.0-flash'
    },
    ollama: { base: 'http://localhost:11434/v1', model: 'llama3' },
    custom: { base: '', model: '' }
  };

  // 归一化模型返回的分类名：优先精确匹配，其次子串包含，否则回退「未分类」
  function normalizeCategory(cat, validSet) {
    cat = String(cat || '').trim();
    if (!cat) return '未分类';
    if (validSet.has(cat)) return cat;
    for (const c of validSet) {
      if (cat.includes(c) || c.includes(cat)) return c;
    }
    return '未分类';
  }

  // 容错解析 LLM 返回的 JSON：支持 {"results":[{id,category}]} 或 {"<id>":"<cat>"}，
  // 自动剥离 ```json 代码围栏，并只保留传入 items 中存在的 id。
  // validSet：合法分类集合（默认 26 类；AI 分类时应传入含域名组的候选集）
  function parseAiCategories(content, items, validSet) {
    let txt = String(content || '').trim();
    const fence = txt.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) txt = fence[1].trim();
    const s = txt.indexOf('{');
    const e = txt.lastIndexOf('}');
    if (s >= 0 && e > s) txt = txt.slice(s, e + 1);
    let obj;
    try {
      obj = JSON.parse(txt);
    } catch (err) {
      throw new Error('无法解析 LLM 返回的 JSON：' + txt.slice(0, 120));
    }
    if (!validSet) validSet = new Set(getCategoryNames());
    const map = {};
    const arr = Array.isArray(obj) ? obj : obj.results || obj.data || null;
    if (Array.isArray(arr)) {
      arr.forEach(r => {
        if (r && r.id != null && r.category != null) {
          map[String(r.id)] = normalizeCategory(r.category, validSet);
        }
      });
    } else if (obj && typeof obj === 'object') {
      Object.keys(obj).forEach(k => {
        if (k === 'results' || k === 'data') return;
        map[String(k)] = normalizeCategory(obj[k], validSet);
      });
    }
    const ids = new Set(items.map(i => String(i.id)));
    Object.keys(map).forEach(k => {
      if (!ids.has(k)) delete map[k];
    });
    return map;
  }

  // 启发式检测：Base URL 是否疑似「网页版」地址（chat./platform./console. 等前端子域，
  // 或已知的网页端域名）。这类地址当 API 端点请求必然返回 HTML。
  function isWebUiBaseUrl(base) {
    try {
      const host = new URL(base).hostname.toLowerCase();
      if (/^(chat|platform|console|studio)\./i.test(host)) return true;
      if (
        /(chatgpt\.com|claude\.ai|gemini\.google\.com|perplexity\.ai|poe\.com|aistudio\.google\.com)$/i.test(
          host
        )
      )
        return true;
    } catch (e) {
      /* noop */
    }
    return false;
  }

  // 生成候选 API 端点：兼容服务商「带/不带 /v1」两种格式（deepseek / openai 等均支持）。
  // 填 https://api.deepseek.com 或 https://api.deepseek.com/v1 都能工作。
  function candidateEndpoints(base) {
    const b = normalizeLlmBaseUrl(base);
    const out = [b + '/chat/completions'];
    if (b.endsWith('/v1')) out.push(b.replace(/\/v1$/, '') + '/chat/completions');
    else out.push(b + '/v1/chat/completions');
    return [...new Set(out)];
  }

  // 统一响应解析：处理「HTTP 200 但返回 HTML/非 JSON」的常见误配置场景。
  // 直接 resp.json() 会抛 "Unexpected token '<'"，对用户毫无提示。
  // 这里先看 Content-Type，再尝试 json()，失败时抓取响应片段给出可操作的诊断。
  async function parseJsonResp(resp, ctx, baseUrl) {
    const shown = baseUrl ? '（你填的 Base URL：' + baseUrl + '）' : '';
    const webHint =
      baseUrl && isWebUiBaseUrl(baseUrl)
        ? '检测到该地址疑似「网页版」前缀（chat./platform./console.），请改为 API 端点，如 https://api.deepseek.com/v1。'
        : '通常是 Base URL 填错：请填 API 端点（如 https://api.deepseek.com/v1），而不是网页地址（如 chat.deepseek.com / chatgpt.com）。';
    const ct = resp.headers.get('content-type') || '';
    if (ct.includes('text/html') || ct.includes('text/plain')) {
      let snippet = '';
      try {
        snippet = (await resp.text()).replace(/\s+/g, ' ').slice(0, 100);
      } catch (e) {
        /* noop */
      }
      throw new Error(
        ctx +
          '返回了 HTML 页面而非 JSON（HTTP ' +
          resp.status +
          '）' +
          shown +
          '。' +
          webHint +
          '页面片段：' +
          snippet
      );
    }
    try {
      return await resp.json();
    } catch (e) {
      let snippet = '';
      try {
        snippet = (await resp.text()).replace(/\s+/g, ' ').slice(0, 100);
      } catch (e2) {
        /* noop */
      }
      throw new Error(
        ctx +
          '返回的不是合法 JSON（HTTP ' +
          resp.status +
          '）' +
          shown +
          '：' +
          snippet +
          '——请检查 Base URL / API Key / 模型名 是否正确'
      );
    }
  }

  // 发起一次 OpenAI 兼容请求
  async function fetchChatOnce(endpoint, body, cfg) {
    return fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + cfg.apiKey
      },
      body: JSON.stringify(body)
    });
  }

  function modelEndpointCandidates(rawBaseUrl, provider) {
    const base = normalizeLlmBaseUrl(rawBaseUrl);
    const endpoints = [];
    const add = (url, auth) => {
      const key = url + '|' + (auth || 'bearer');
      if (!endpoints.some(item => item.key === key))
        endpoints.push({ url, auth: auth || 'bearer', key });
    };
    let parsed;
    try {
      parsed = new URL(base);
    } catch (e) {
      parsed = null;
    }

    // Ollama exposes richer names through /api/tags; keep the OpenAI-compatible
    // endpoint as a fallback for proxies and newer Ollama versions.
    if (provider === 'ollama') {
      if (parsed) add(new URL('/api/tags', parsed.origin).href, 'none');
      add(base + '/models');
    } else if (provider === 'gemini' && parsed) {
      // Gemini's native endpoint returns models[].name while its OpenAI layer
      // may not expose /models. The API key is sent in a header, not the URL.
      const native = new URL(parsed.href);
      native.pathname = native.pathname.replace(/\/openai\/?$/, '') + '/models';
      native.search = '';
      add(native.href, 'google');
      add(base + '/models');
    } else {
      add(base + '/models');
    }
    if (base.endsWith('/v1')) add(base.replace(/\/v1$/, '') + '/models');
    else add(base + '/v1/models');
    return endpoints;
  }

  function modelNameFromEntry(entry) {
    if (typeof entry === 'string') return entry.trim();
    if (!entry || typeof entry !== 'object') return '';
    const raw = entry.id || entry.name || entry.model || entry.model_name || '';
    return String(raw)
      .trim()
      .replace(/^models\//i, '');
  }

  function parseModelList(data) {
    const entries = Array.isArray(data)
      ? data
      : data && Array.isArray(data.data)
        ? data.data
        : data && Array.isArray(data.models)
          ? data.models
          : [];
    return [...new Set(entries.map(modelNameFromEntry).filter(Boolean))].sort((left, right) =>
      left.localeCompare(right, undefined, { sensitivity: 'base' })
    );
  }

  async function fetchModelsOnce(endpoint, cfg) {
    const headers = { Accept: 'application/json' };
    if (endpoint.auth === 'google') {
      if (cfg.apiKey) headers['x-goog-api-key'] = cfg.apiKey;
    } else if (endpoint.auth !== 'none' && cfg.apiKey) {
      headers.Authorization = 'Bearer ' + cfg.apiKey;
    }
    return fetch(endpoint.url, { method: 'GET', headers });
  }

  // 拉取服务商模型列表。优先兼容 OpenAI /models，同时支持 Ollama 和 Gemini 原生格式。
  async function listModels(cfg) {
    if (!cfg || !cfg.baseUrl) throw new Error('请先填写 Base URL');
    const base = normalizeLlmBaseUrl(cfg.baseUrl);
    const endpoints = modelEndpointCandidates(base, cfg.provider);
    let lastError = null;
    for (const endpoint of endpoints) {
      let resp;
      try {
        resp = await fetchModelsOnce(endpoint, cfg);
      } catch (e) {
        lastError = e;
        continue;
      }
      if (!resp.ok) {
        let detail = '';
        try {
          const errorData = await resp.json();
          detail = errorData && errorData.error && (errorData.error.message || errorData.error);
        } catch (e) {
          /* 非 JSON 错误响应 */
        }
        lastError = new Error(
          '端点 ' + endpoint.url + ' 返回 HTTP ' + resp.status + (detail ? '：' + detail : '')
        );
        if (resp.status === 401 || resp.status === 403) break;
        continue;
      }
      try {
        const data = await parseJsonResp(resp, '模型列表', base);
        const models = parseModelList(data);
        if (models.length) return models;
        lastError = new Error('端点 ' + endpoint.url + ' 未返回可用模型');
      } catch (e) {
        lastError = e;
      }
    }
    if (!lastError) throw new Error('模型列表请求失败');
    throw new Error('获取模型列表失败：' + (lastError.message || lastError));
  }

  function isAiEligibleItem(item) {
    if (!item || !isHttpUrl(item.url)) return false;
    return !getBookmarkMetadata(item.url, item.title).sensitive.some(hit => hit.sev === 'high');
  }

  // 公共请求：候选端点逐个尝试（兼容带/不带 /v1；HTML 响应与 4xx 换端点重试）。
  // 返回 200 + 非 HTML 的可用 resp；全部失败抛出带诊断的错误。
  async function chatWithFallback(body, cfg) {
    const base = normalizeLlmBaseUrl(cfg.baseUrl);
    const endpoints = candidateEndpoints(base);
    let resp = null;
    let lastErr = null;
    for (const ep of endpoints) {
      try {
        resp = await fetchChatOnce(ep, body, cfg);
      } catch (e) {
        lastErr = e;
        continue; // 网络错误：试下一个端点
      }
      const ct = resp.headers.get('content-type') || '';
      if (resp.ok && !ct.includes('text/html') && !ct.includes('text/plain')) return resp; // 200 + JSON：命中
      lastErr = new Error(
        '端点 ' + ep + ' 返回 HTTP ' + resp.status + (ct.includes('html') ? '（HTML 页面）' : '')
      );
      if (resp.status === 401 || resp.status === 403) break; // 认证错误换端点无用
    }
    if (!resp) {
      throw new Error(
        '网络请求失败（可能是 Base URL 错误或 CORS/网络问题）：' +
          ((lastErr && lastErr.message) || lastErr)
      );
    }
    if (isWebUiBaseUrl(base)) {
      throw new Error(
        '你填的 Base URL（' +
          base +
          '）疑似「网页版」地址（chat./platform./console. 前缀）。请改为 API 端点，例如：\n· DeepSeek: https://api.deepseek.com/v1\n· OpenAI: https://api.openai.com/v1'
      );
    }
    let detail = '';
    try {
      const j = await resp.json();
      detail = (j.error && (j.error.message || j.error)) || JSON.stringify(j);
    } catch (e) {
      detail = resp.statusText;
    }
    throw new Error('LLM 返回 HTTP ' + resp.status + '：' + detail + '（Base URL：' + base + '）');
  }

  // 调用 OpenAI 兼容协议的 LLM 对书签做分类
  // items: [{id, title, url}]（函数内会过滤高敏感和非 HTTP(S) 书签）
  // cfg:   { baseUrl, apiKey, model }
  // 返回: Promise<{ "<id>": "<分类名>" }>
  async function aiClassify(items, cfg) {
    if (!cfg || !cfg.apiKey || !cfg.baseUrl || !cfg.model) {
      throw new Error('未配置 API：请在「⚙️ 设置」中填写 Base URL、API Key 与模型名');
    }
    const eligibleItems = (items || []).filter(isAiEligibleItem);
    if (!eligibleItems.length) return {};
    const base = normalizeLlmBaseUrl(cfg.baseUrl);
    // 候选分类包含域名组（await 确保 storage 配置已加载），LLM 才知道 linux.do→Linux.do
    const cats = await getCategoryNamesWithDomains();
    const system = [
      '你是一个浏览器书签分类助手。我会给你一批书签（id、标题、网址）。',
      '请为每个书签判断最合适的中文分类。',
      '必须从下面的候选分类中严格选择其一，不要自创分类；若都不合适，选「未分类」。',
      '候选分类：' + cats.join('、') + '。',
      '只返回 JSON，不要任何额外说明，格式：',
      '{"results":[{"id":"<书签id>","category":"<分类名>"}]}'
    ].join('\n');
    const list = eligibleItems
      .map(
        (it, i) =>
          `${i + 1}. [id=${it.id}] ${(it.title || '').slice(0, 80)} — ${sanitizeUrlForAI(it.url)}`
      )
      .join('\n');
    const user = '请分类以下书签：\n' + list;

    const body = {
      model: cfg.model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user }
      ],
      temperature: 0.2
    };
    // 部分服务商支持 json 模式；不支持时忽略（靠容错解析兜底）
    try {
      body.response_format = { type: 'json_object' };
    } catch (e) {
      /* noop */
    }

    const resp = await chatWithFallback(body, cfg);
    const data = await parseJsonResp(resp, 'LLM', base);
    let content = '';
    try {
      content = data.choices[0].message.content || '';
    } catch (e) {
      throw new Error('LLM 响应格式异常（缺少 choices[0].message.content）');
    }
    return parseAiCategories(content, eligibleItems, new Set(cats));
  }

  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // AI 分批分类：按 batchSize 分批调用，遇 429/限流 指数退避重试，避免单次 token 超限
  // opts: { batchSize=50, retries=2, onProgress(ratio, done, total) }
  // 返回: { "<id>": "<分类名>" }
  async function aiClassifyBatched(items, cfg, opts) {
    opts = opts || {};
    const batchSize = opts.batchSize || 50;
    const retries = opts.retries == null ? 2 : opts.retries;
    const out = {};
    const total = items.length;
    for (let i = 0; i < total; i += batchSize) {
      const batch = items.slice(i, i + batchSize);
      let map = null,
        lastErr = null;
      for (let attempt = 0; attempt <= retries; attempt++) {
        try {
          map = await aiClassify(batch, cfg);
          break;
        } catch (e) {
          lastErr = e;
          const msg = String((e && e.message) || e);
          if (/429|限流|rate|too many|quota/i.test(msg)) {
            if (attempt < retries) await sleep(Math.min(8000, 500 * Math.pow(2, attempt)));
            else break;
          } else {
            break; // 非限流错误不重试
          }
        }
      }
      if (!map && lastErr) throw lastErr;
      Object.assign(out, map || {});
      if (opts.onProgress) {
        opts.onProgress(
          Math.min(i + batch.length, total) / total,
          Math.min(i + batch.length, total),
          total
        );
      }
    }
    return out;
  }

  // 轻量连通性测试：发一个最简消息验证 key / base / model 是否可用
  async function testLLM(cfg) {
    if (!cfg || !cfg.apiKey || !cfg.baseUrl || !cfg.model) {
      throw new Error('请先填写 Base URL、API Key 与模型名');
    }
    const base = normalizeLlmBaseUrl(cfg.baseUrl);
    const body = {
      model: cfg.model,
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 8
    };
    try {
      const resp = await chatWithFallback(body, cfg);
      await parseJsonResp(resp, 'LLM', base);
    } catch (e) {
      // 统一前缀，便于设置页识别是「测试」流程
      throw new Error('测试失败：' + (e.message || e));
    }
    return true;
  }

  // ---- AI 初始化标签池：按站点聚合出样本，让 LLM 归纳一套分类标签 ----
  // 只发送「域名 + 标题样本」，不发全量书签；高敏书签沿用 isAiEligibleItem 判定，连域名一起跳过。
  async function collectAiTagSamples(opts) {
    opts = opts || {};
    const maxSites = opts.maxSites || SUGGEST_SITES_MAX;
    const tree = await chrome.bookmarks.getTree();
    const byDomain = new Map();
    let total = 0;
    let skippedSensitive = 0;
    const walk = nodes => {
      (nodes || []).forEach(node => {
        if (node.children) {
          // 内部同步目录不是用户书签，整棵跳过
          if (node.title === NATIVE_SYNC_ROOT_TITLE) return;
          walk(node.children);
          return;
        }
        if (!node.url) return;
        // 只统计普通网页：chrome://、javascript: 等既不是书签主题，也不该算进「高敏已排除」
        if (!isHttpUrl(node.url)) return;
        total++;
        const item = { id: node.id, title: node.title || '', url: node.url };
        if (!isAiEligibleItem(item)) {
          skippedSensitive++;
          return;
        }
        let host = '';
        try {
          host = new URL(node.url).hostname.replace(/^www\./, '');
        } catch (e) {
          return;
        }
        if (!host) return;
        let entry = byDomain.get(host);
        if (!entry) {
          entry = { domain: host, count: 0, titles: [] };
          byDomain.set(host, entry);
        }
        entry.count++;
        if (entry.titles.length < 2 && item.title) entry.titles.push(item.title.slice(0, 60));
      });
    };
    walk(tree);
    const samples = [...byDomain.values()]
      .sort((a, b) => b.count - a.count || a.domain.localeCompare(b.domain))
      .slice(0, maxSites);
    return { samples, total, skippedSensitive, sites: byDomain.size };
  }

  // 解析 AI 返回的标签池：容忍 {tags:[]} / {results:[]} / 纯数组，过滤兜底词、重复与过长项
  function parseSuggestedTags(content) {
    const text = String(content || '').trim();
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      const matched = text.match(/[{[][\s\S]*[}\]]/);
      if (matched) {
        try {
          parsed = JSON.parse(matched[0]);
        } catch (e2) {
          parsed = null;
        }
      }
    }
    let list = [];
    if (Array.isArray(parsed)) list = parsed;
    else if (parsed && typeof parsed === 'object') {
      const key = ['tags', 'results', 'labels', 'categories', 'pool'].find(k =>
        Array.isArray(parsed[k])
      );
      if (key) list = parsed[key];
    }
    const out = [];
    list.forEach(item => {
      const raw =
        typeof item === 'string' ? item : (item && (item.tag || item.name || item.label)) || '';
      // 标签既入库也会渲染到设置页：去掉 HTML 元字符，避免 AI 返回的怪内容被当成标记
      const tag = normalizeTag(raw)
        .replace(/[<>&"'`\\]/g, '')
        .trim();
      if (!tag || tag === FALLBACK_TAG) return;
      if (tag.length > SUGGEST_TAG_MAX_LEN) return;
      if (!out.includes(tag)) out.push(tag);
    });
    return out.slice(0, SUGGEST_TAGS_MAX);
  }

  // 让 AI 根据站点样本给出 15-25 个分类标签；返回 string[]
  async function suggestFixedTags(samples, cfg) {
    if (!cfg || !cfg.apiKey || !cfg.baseUrl || !cfg.model) {
      throw new Error('未配置 API：请在「⚙️ 设置」中填写 Base URL、API Key 与模型名');
    }
    const list = (samples || []).filter(s => s && s.domain && s.count > 0);
    if (!list.length) throw new Error('没有可用于归纳的书签样本');
    const pool = (await loadFixedTags()).filter(t => t !== FALLBACK_TAG);
    const system = [
      '你是一个浏览器书签分类助手。我会给你一批书签站点的域名、书签数量和标题样本。',
      '请归纳出 15-25 个中文分类标签，覆盖这些站点的主要主题与使用场景。',
      '每个标签用 2-4 个汉字的通用名词（如「代码」「设计」「资讯」），不要用站点名，不要出现“其他 / 杂项 / 未分类”这类兜底词，不要重复。',
      pool.length ? '现有标签：' + pool.join('、') + '。仍然适用的请沿用原词，不足的再补充。' : '',
      '只返回 JSON，不要任何额外说明，格式：',
      '{"tags":["标签1","标签2"]}'
    ]
      .filter(Boolean)
      .join('\n');
    const user =
      '站点样本（域名｜书签数｜标题样本）：\n' +
      list
        .map(
          (s, i) =>
            `${i + 1}. ${s.domain} | ${s.count} | ${(s.titles || []).join(' / ').slice(0, 120)}`
        )
        .join('\n');
    const body = {
      model: cfg.model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user }
      ],
      temperature: 0.3
    };
    try {
      body.response_format = { type: 'json_object' };
    } catch (e) {
      /* noop */
    }
    const base = normalizeLlmBaseUrl(cfg.baseUrl);
    const resp = await chatWithFallback(body, cfg);
    const data = await parseJsonResp(resp, 'LLM', base);
    let content = '';
    try {
      content = data.choices[0].message.content || '';
    } catch (e) {
      throw new Error('LLM 响应格式异常（缺少 choices[0].message.content）');
    }
    const tags = parseSuggestedTags(content);
    if (!tags.length) throw new Error('AI 没有返回可用的标签，请重试或换一个模型');
    return tags;
  }

  // ---- AI 多标签：LLM 为书签生成 1-3 个标签（强制从固定池选择）----
  // 返回: Promise<{ "<id>": ["标签1", "标签2"] }>
  async function aiTag(items, cfg) {
    if (!cfg || !cfg.apiKey || !cfg.baseUrl || !cfg.model) {
      throw new Error('未配置 API：请在「⚙️ 设置」中填写 Base URL、API Key 与模型名');
    }
    const eligibleItems = (items || []).filter(isAiEligibleItem);
    if (!eligibleItems.length) return {};
    // 固定标签池：AI 只能从池里选，禁止自创（收敛标签种类）
    const [pool] = await Promise.all([loadFixedTags(), loadTagRules()]);
    const poolNoFallback = pool.filter(t => t !== FALLBACK_TAG);
    const ruleTags = {};
    eligibleItems.forEach(item => {
      ruleTags[String(item.id)] = inferHighConfidenceTags(item, pool);
    });
    const system = [
      '你是一个浏览器书签打标签助手。我会给你一批书签（id、标题、网址）。',
      '请为每个书签从下面的候选标签中选择 1-3 个最贴切的，不要自创任何新标签。',
      '优先依据域名判断站点的实际用途，标题和路径只作补充；代码托管选代码，论坛平台选论坛，设计协作选设计/工作，组网或运维平台选运维/工具。',
      '输入中若提供“本地高置信标签”，必须保留这些标签，再补充其余候选标签。',
      '候选标签：' + poolNoFallback.join('、') + '。',
      '只返回 JSON，不要任何额外说明，格式：',
      '{"results":[{"id":"<书签id>","tags":["标签1","标签2"]}]}'
    ].join('\n');
    const list = eligibleItems
      .map((it, i) => {
        const known = ruleTags[String(it.id)];
        const hint = known.length ? `；本地高置信标签=${known.join('、')}` : '';
        return `${i + 1}. [id=${it.id}] ${(it.title || '').slice(0, 80)} — ${sanitizeUrlForAI(it.url)}${hint}`;
      })
      .join('\n');
    const user = '请给以下书签打标签：\n' + list;
    const body = {
      model: cfg.model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user }
      ],
      temperature: 0.2
    };
    try {
      body.response_format = { type: 'json_object' };
    } catch (e) {
      /* noop */
    }
    const ruleOnly = Object.fromEntries(Object.entries(ruleTags).filter(([, tags]) => tags.length));
    try {
      const base = normalizeLlmBaseUrl(cfg.baseUrl);
      const resp = await chatWithFallback(body, cfg);
      const data = await parseJsonResp(resp, 'LLM', base);
      let content = '';
      try {
        content = data.choices[0].message.content || '';
      } catch (e) {
        throw new Error('LLM 响应格式异常（缺少 choices[0].message.content）');
      }
      const aiTags = parseAiTags(content, eligibleItems);
      const merged = {};
      eligibleItems.forEach(item => {
        const id = String(item.id);
        const tags = [...new Set([...(ruleTags[id] || []), ...(aiTags[id] || [])])];
        const meaningful = tags.filter(tag => tag !== FALLBACK_TAG);
        const clean = (meaningful.length ? meaningful : tags).slice(0, 3);
        if (clean.length) merged[id] = clean;
      });
      return merged;
    } catch (e) {
      if (Object.keys(ruleOnly).length === eligibleItems.length) return ruleOnly;
      const error = e instanceof Error ? e : new Error(String(e));
      error.ruleTags = ruleOnly;
      throw error;
    }
  }

  // AI 批量打标：分批调用 aiTag，遇 429/限流指数退避重试，避免单次 token 超限
  // opts: { batchSize=40, retries=2, onBatch(map, done, total), onProgress(ratio, done, total), shouldStop() }
  // onBatch 可异步持久化当前成功批次；shouldStop 每批开始前调用，返回 true 立即终止。
  // 返回: { "<id>": ["标签1", "标签2"] }
  async function aiTagBatched(items, cfg, opts) {
    opts = opts || {};
    const batchSize = opts.batchSize || 40;
    const retries = opts.retries == null ? 2 : opts.retries;
    const out = {};
    const total = items.length;
    for (let i = 0; i < total; i += batchSize) {
      // 终止检查：用户点「终止打标」后，不再发起新的批次请求
      if (opts.shouldStop && opts.shouldStop()) break;
      const batch = items.slice(i, i + batchSize);
      let map = null,
        lastErr = null;
      for (let attempt = 0; attempt <= retries; attempt++) {
        try {
          map = await aiTag(batch, cfg);
          break;
        } catch (e) {
          lastErr = e;
          const msg = String((e && e.message) || e);
          if (/429|限流|rate|too many|quota/i.test(msg)) {
            if (attempt < retries) await sleep(Math.min(8000, 500 * Math.pow(2, attempt)));
            else break;
          } else {
            break; // 非限流错误不重试
          }
        }
      }
      if (!map && lastErr) {
        const ruleTags = lastErr.ruleTags || {};
        if (Object.keys(ruleTags).length) {
          if (opts.onBatch) await opts.onBatch(ruleTags, Math.min(i + batch.length, total), total);
          Object.assign(out, ruleTags);
        }
        throw lastErr;
      }
      if (opts.onBatch) {
        await opts.onBatch(map || {}, Math.min(i + batch.length, total), total);
      }
      Object.assign(out, map || {});
      if (opts.onProgress) {
        opts.onProgress(
          Math.min(i + batch.length, total) / total,
          Math.min(i + batch.length, total),
          total
        );
      }
    }
    return out;
  }

  // 容错解析 LLM 返回的多标签 JSON：
  // {"results":[{"id":"1","tags":["a","b"]}]}、{"1":["a","b"]} 或 {"1":{"tags":["a"]}}
  function parseAiTags(content, items) {
    let txt = String(content || '').trim();
    const fence = txt.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) txt = fence[1].trim();
    const s = txt.indexOf('{');
    const e = txt.lastIndexOf('}');
    if (s >= 0 && e > s) txt = txt.slice(s, e + 1);
    let obj;
    try {
      obj = JSON.parse(txt);
    } catch (err) {
      throw new Error('无法解析 LLM 返回的 JSON：' + txt.slice(0, 120));
    }
    const map = {};
    const collect = (id, tags) => {
      if (id == null) return;
      // 兼容 tags:["a"] / tag:"a" / tags:"a,b" / 对象 {tags:[...]}
      let arr = null;
      if (Array.isArray(tags)) arr = tags;
      else if (typeof tags === 'string') arr = tags.split(/[,，、;；]/);
      else if (tags && typeof tags === 'object' && Array.isArray(tags.tags)) arr = tags.tags;
      // 归一化到固定池（AI 自创标签 → FALLBACK_TAG），去重、限数
      const clean = [...new Set((arr || []).map(t => normalizeToPool(t)).filter(Boolean))].slice(
        0,
        MAX_TAGS_PER_BOOKMARK
      );
      if (clean.length) map[String(id)] = clean;
    };
    const arr = Array.isArray(obj) ? obj : obj.results || obj.data || null;
    if (Array.isArray(arr)) {
      arr.forEach(r => {
        if (r && r.id != null) collect(r.id, r.tags != null ? r.tags : r.tag);
      });
    } else if (obj && typeof obj === 'object') {
      Object.keys(obj).forEach(k => {
        if (k !== 'results' && k !== 'data') collect(k, obj[k]);
      });
    }
    const ids = new Set(items.map(i => String(i.id)));
    Object.keys(map).forEach(k => {
      if (!ids.has(k)) delete map[k];
    });
    return map;
  }

  // ---- 回收站（软删除）：删除前备份 → 30 天内可恢复 → 到期自动清除 ----
  // 存储于 chrome.storage.local 的 bmTrash 数组；仅保护「书签管家」内的删除操作。
  const TRASH_KEY = C.STORAGE_KEYS?.TRASH || 'bmTrash';
  const TRASH_MAX = C.LIMITS?.TRASH_MAX || 5000;
  const TRASH_TTL_DAYS = C.LIMITS?.TRASH_TTL_DAYS || 30;
  const TRASH_MUTATION_MESSAGE = C.MESSAGES?.TRASH_MUTATION || 'bmTrashMutation';

  async function getTrash() {
    try {
      const r = await chrome.storage.local.get(TRASH_KEY);
      return Array.isArray(r[TRASH_KEY]) ? r[TRASH_KEY] : [];
    } catch (e) {
      return [];
    }
  }

  async function requestTrashMutation(action, payload) {
    if (!chrome.runtime || !chrome.runtime.sendMessage) {
      throw new Error('回收站后台服务不可用，请重新加载扩展');
    }
    const response = await chrome.runtime.sendMessage(
      Object.assign(
        {
          type: TRASH_MUTATION_MESSAGE,
          action
        },
        payload || {}
      )
    );
    if (!response || !response.ok) {
      throw new Error((response && response.error) || '回收站操作失败');
    }
    return response;
  }

  // 删除前调用：把书签信息（含原位置）写入回收站；已存在的 id 不重复入站
  // 入站时先清理已过期记录（保证 30 天内记录不被上限挤出），再按 TRASH_MAX 截断
  async function addToTrash(items, opts) {
    if (!items || !items.length) return 0;
    const remote = await requestTrashMutation('add', {
      items,
      deletionPending: !!(opts && opts.deletionPending)
    });
    return remote.added || 0;
  }

  // 物理删除完成后一次性确认成功项，移除失败项的预写回收站记录。
  async function completeTrashDelete(removedIds, failedIds) {
    await requestTrashMutation('completeDelete', {
      removedIds: [...new Set(removedIds || [])],
      failedIds: [...new Set(failedIds || [])]
    });
  }

  // 删除页面仍在运行时续期后台保护，避免恢复操作与物理删除交错。
  async function touchTrashDelete(ids) {
    await requestTrashMutation('heartbeatDelete', {
      ids: [...new Set(ids || [])]
    });
  }

  // 恢复：重建书签（优先原文件夹，已删则回退书签栏）；成功即移出回收站
  async function restoreTrashItem(trash) {
    const result = await restoreTrashItems([trash]);
    if (result.persistenceError) throw result.persistenceError;
    if (!result.restored) {
      const failure = result.failed[0];
      throw (failure && failure.error) || new Error('该记录无法恢复');
    }
    return { created: result.created[0], fallback: result.fallback > 0 };
  }

  // 批量恢复由后台串行执行：先持久化恢复标记，创建后逐项移除成功记录。
  // 中断或保存失败时标记仍保留，下次恢复会先检查已创建书签，避免重复创建。
  async function restoreTrashItems(items, opts) {
    opts = opts || {};
    const requestedIds = new Set((items || []).map(item => item && item.id).filter(Boolean));
    const requested = requestedIds.size
      ? [...requestedIds]
      : (await getTrash()).map(item => item.id);
    const result = await requestTrashMutation('restore', { ids: requested });
    const total = result.total || requested.length;
    if (typeof opts.onProgress === 'function' && total) {
      try {
        opts.onProgress({ done: total, total, restored: result.restored || 0 });
      } catch (e) {
        /* 进度回调失败不影响恢复 */
      }
    }
    return {
      restored: result.restored || 0,
      fallback: result.fallback || 0,
      failed: result.failed || [],
      created: [],
      persistenceError: result.persistenceError ? new Error(result.persistenceError) : null
    };
  }

  // 永久删除（丢弃记录，不调用 bookmarks API——书签早已物理删除）
  async function discardTrashItem(id) {
    await requestTrashMutation('discard', { id });
  }

  async function clearTrash() {
    await requestTrashMutation('clear');
  }

  // 清理过期项（超过 TTL 天数的记录直接丢弃），返回清理条数
  async function purgeExpiredTrash() {
    try {
      const remote = await requestTrashMutation('purge');
      return remote.purged || 0;
    } catch (e) {
      // Popup 初始化可能与 MV3 Service Worker 重启同时发生。清理是惰性优化，
      // 后台 alarm 会再次执行，不能因此污染用户日志或阻断书签扫描。
      if (
        /Receiving end does not exist|message (?:channel|port) closed|asynchronous response.*channel closed/i.test(
          String(e && (e.message || e))
        )
      )
        return 0;
      throw e;
    }
  }

  // ---- 书签备份 / 恢复（JSON 导出 / 导入） ----
  const BACKUP_APP = 'bookmark-manager';
  const BACKUP_VERSION = 4;
  const BACKUP_IMPORT_MESSAGE = C.MESSAGES?.BACKUP_IMPORT || 'bmBackupImportBookmark';

  async function sendBackupImportMessage(action, parentId, url, bookmarkId) {
    try {
      if (!chrome.runtime || !chrome.runtime.sendMessage) return;
      const message = {
        type: BACKUP_IMPORT_MESSAGE,
        action,
        parentId,
        url
      };
      if (bookmarkId) message.bookmarkId = bookmarkId;
      await chrome.runtime.sendMessage(message);
    } catch (e) {
      /* 消息通道不可用时降级，保持原有恢复能力 */
    }
  }

  function countBookmarks(nodes) {
    let n = 0;
    for (const node of nodes || []) {
      if (isNativeSyncRoot(node)) continue;
      if (node.url) n++;
      if (node.children) n += countBookmarks(node.children);
    }
    return n;
  }

  // V4 节点：文件夹 [标题, 子节点, 原文件夹 ID]；书签 [标题, URL, 标签?, 已隐藏?]。
  // 仅保留恢复所需字段，标签与隐藏状态直接跟随书签，避免保存原始 Chrome 节点和 ID 映射。
  // hidden 为 { ids, urls }：任一命中即按已隐藏导出，避免书签 ID 变化后备份丢掉隐藏。
  function makeHiddenMatcher(hidden) {
    const ids = hidden && hidden.ids instanceof Set ? hidden.ids : new Set();
    const urls = hidden && hidden.urls instanceof Set ? hidden.urls : new Set();
    return node => {
      if (!node) return false;
      if (ids.has(String(node.id))) return true;
      if (!urls.size || !node.url) return false;
      try {
        return urls.has(urlKey(node.url));
      } catch (e) {
        return false;
      }
    };
  }

  function encodeBackupNodes(nodes, tags, isNodeHidden) {
    return (nodes || []).flatMap(node => {
      if (!node) return [];
      if (isNativeSyncRoot(node)) return [];
      if (node.url) {
        const entry = [String(node.title || ''), String(node.url)];
        const itemTags = Array.isArray(tags[node.id]) ? tags[node.id] : [];
        const hidden = isNodeHidden(node);
        if (itemTags.length || hidden) {
          entry.push(itemTags);
          if (hidden) entry.push(1);
        }
        return [entry];
      }
      if (!Array.isArray(node.children)) return [];
      return [
        [
          String(node.title || ''),
          encodeBackupNodes(node.children, tags, isNodeHidden),
          String(node.id || '')
        ]
      ];
    });
  }

  function encodeBackupRoots(tree, tags, hidden) {
    const isNodeHidden = makeHiddenMatcher(hidden);
    const root = tree && tree[0];
    return ((root && root.children) || []).flatMap(node => {
      if (!node || isNativeSyncRoot(node) || node.url || !Array.isArray(node.children)) return [];
      return [
        [
          String(node.id || ''),
          String(node.title || ''),
          encodeBackupNodes(node.children, tags, isNodeHidden)
        ]
      ];
    });
  }

  // 回收站的旧书签 ID 在另一台设备上无效。备份 ID 必须跨重新导出保持稳定，
  // 才能让同一回收站记录在多次导入时去重。
  function backupTrashId(sourceId, exportedAt) {
    const id = String(sourceId || '');
    return id.startsWith('backup:') ? id : `backup:${exportedAt}:${id}`;
  }

  function encodeBackupTrash(trash, exportedAt) {
    return (trash || []).flatMap(item => {
      if (!item || !item.id || !item.url) return [];
      return [
        [
          backupTrashId(item.id, exportedAt),
          String(item.title || ''),
          String(item.url),
          String(item.parentId || ''),
          Number(item.deletedAt) || 0,
          Array.isArray(item.path) ? item.path : []
        ]
      ];
    });
  }

  function decodeBackupTrashRecords(records, exportedAt) {
    const result = [];
    const ids = new Set();
    (records || []).forEach(raw => {
      if (
        !Array.isArray(raw) ||
        raw.length < 5 ||
        typeof raw[0] !== 'string' ||
        typeof raw[2] !== 'string' ||
        !raw[2]
      )
        return;
      let url;
      try {
        url = normalizeHttpUrl(raw[2]).href;
      } catch (e) {
        return;
      }
      const id = backupTrashId(raw[0], exportedAt);
      if (ids.has(id)) return;
      ids.add(id);
      result.push({
        id,
        title: typeof raw[1] === 'string' ? raw[1] : url,
        url,
        sourceParentId: typeof raw[3] === 'string' ? raw[3] : '',
        deletedAt: Number(raw[4]) || 0,
        path: Array.isArray(raw[5]) ? raw[5] : []
      });
    });
    return result;
  }

  // 导出全部根目录、扩展数据和回收站为 JSON 字符串。
  async function exportBookmarksJSON() {
    const tree = await chrome.bookmarks.getTree();
    const trash = await getTrash();
    const tags = (await loadTags()) || {};
    const hidden = {
      ids: new Set(await loadHiddenIds()),
      urls: new Set(await loadHiddenUrls())
    };
    const fixedTags = (await loadFixedTags()).filter(t => t !== FALLBACK_TAG);
    const tagRules = (await loadTagRules()) || {};
    const exportedAt = Date.now();
    const data = {
      app: BACKUP_APP,
      version: BACKUP_VERSION,
      exportedAt,
      roots: encodeBackupRoots(tree, tags, hidden),
      trash: encodeBackupTrash(trash, exportedAt),
      fixedTags,
      tagRules
    };
    return { json: JSON.stringify(data), count: countBookmarks(tree) };
  }

  function decodeBackupRoot(raw) {
    if (
      !Array.isArray(raw) ||
      raw.length !== 3 ||
      typeof raw[0] !== 'string' ||
      typeof raw[1] !== 'string' ||
      !Array.isArray(raw[2])
    )
      return null;
    return { sourceId: raw[0], title: raw[1], children: raw[2] };
  }

  function decodeBackupNode(raw) {
    if (!Array.isArray(raw) || raw.length < 2 || typeof raw[0] !== 'string') return null;
    if (Array.isArray(raw[1])) {
      return {
        type: 'folder',
        title: raw[0],
        children: raw[1],
        sourceId: typeof raw[2] === 'string' ? raw[2] : ''
      };
    }
    if (typeof raw[1] !== 'string') return null;
    return {
      type: 'bookmark',
      title: raw[0],
      url: raw[1],
      tags: Array.isArray(raw[2]) ? raw[2] : [],
      hidden: raw[3] === 1
    };
  }

  function countBackupBookmarks(nodes) {
    let count = 0;
    (nodes || []).forEach(raw => {
      const node = decodeBackupNode(raw);
      if (!node) return;
      if (node.type === 'bookmark') count++;
      else count += countBackupBookmarks(node.children);
    });
    return count;
  }

  async function restoreBackupTrash(records, folderIdMap, exportedAt) {
    if (!Array.isArray(records) || !records.length) return;
    const current = await getTrash();
    const ids = new Set(current.map(item => String(item.id)));
    const imported = decodeBackupTrashRecords(records, exportedAt)
      .filter(item => !ids.has(item.id))
      .map(item => ({
        id: item.id,
        title: item.title,
        url: item.url,
        parentId: folderIdMap.get(item.sourceParentId) || '',
        deletedAt: item.deletedAt,
        path: item.path
      }));
    if (imported.length) {
      if (current.length + imported.length > TRASH_MAX) {
        throw new Error('回收站空间不足，请先清理现有回收站记录后再恢复备份');
      }
      await chrome.storage.local.set({ [TRASH_KEY]: current.concat(imported) });
    }
  }

  async function ensureBackupTrashCapacity(records, exportedAt) {
    const current = await getTrash();
    const ids = new Set(current.map(item => String(item.id)));
    const required = decodeBackupTrashRecords(records, exportedAt).filter(
      item => !ids.has(item.id)
    ).length;
    if (current.length + required > TRASH_MAX) {
      throw new Error('回收站空间不足，请先清理现有回收站记录后再恢复备份');
    }
  }

  // 导入书签备份：默认合并完整 URL 相同的书签；keepDuplicates=true 时保留副本。
  // dryRun=true 仅统计不写入；返回 { folders, bookmarks, merged, skipped, reused }
  async function importBookmarksJSON(json, opts) {
    opts = opts || {};
    const dryRun = !!opts.dryRun;
    const keepDuplicates = !!opts.keepDuplicates;
    let data;
    try {
      data = JSON.parse(json);
    } catch (e) {
      throw new Error('JSON 解析失败：' + (e.message || e));
    }
    if (
      !data ||
      data.app !== BACKUP_APP ||
      data.version !== BACKUP_VERSION ||
      !Array.isArray(data.roots)
    ) {
      throw new Error('不是当前版本导出的有效书签管家备份文件');
    }
    if (!dryRun) await ensureBackupTrashCapacity(data.trash, data.exportedAt);
    const stats = { folders: 0, bookmarks: 0, merged: 0, skipped: 0, reused: 0 };
    const tree = await chrome.bookmarks.getTree();
    const targetRoots = (tree[0] && tree[0].children) || [];
    if (!targetRoots.length) throw new Error('未找到书签根目录');
    // 与手动新增一致，只按完整规范化 URL 合并；不同协议、查询参数或路由仍是不同书签。
    const bookmarksByUrl = new Map();
    function indexBookmarks(nodes) {
      (nodes || []).forEach(node => {
        if (node.url) {
          try {
            const url = normalizeHttpUrl(node.url).href;
            if (!bookmarksByUrl.has(url)) bookmarksByUrl.set(url, node);
          } catch (e) {
            /* 忽略现有的非 HTTP(S) 书签 */
          }
        }
        if (node.children) indexBookmarks(node.children);
      });
    }
    indexBookmarks(tree);
    const targetRootsById = new Map(targetRoots.map(root => [String(root.id), root]));
    const targetRootsByTitle = new Map(targetRoots.map(root => [root.title || '', root]));
    function indexTopLevelFolders(nodes) {
      const folders = new Map();
      (nodes || []).forEach(node => {
        const title = node && !node.url ? node.title || '' : '';
        if (node && !node.url && !folders.has(title)) folders.set(title, node);
      });
      return folders;
    }
    const topLevelFoldersByRoot = new Map(
      targetRoots.map(root => [String(root.id), indexTopLevelFolders(root.children)])
    );
    const folderIdMap = new Map();
    const restoredTags = {};
    const restoredHiddenIds = new Set();
    const restoredHiddenUrls = new Set();

    function restoreBookmarkMetadata(node, bookmarkId) {
      if (node.tags.length) {
        const tags = node.tags.filter(tag => typeof tag === 'string' && tag.trim());
        if (tags.length)
          restoredTags[bookmarkId] = [...new Set([...(restoredTags[bookmarkId] || []), ...tags])];
      }
      if (node.hidden) {
        restoredHiddenIds.add(bookmarkId);
        // 同时记录 URL 键：换设备/换浏览器导入后书签 ID 必然不同，只有 URL 键能延续隐藏。
        try {
          restoredHiddenUrls.add(urlKey(node.url));
        } catch (e) {
          /* 地址无法解析时只保留 ID 记录 */
        }
      }
    }

    // 递归创建（同根目录顶级同名文件夹复用，深层总是新建）。
    async function walk(nodes, parentId, depth) {
      for (const raw of nodes || []) {
        const node = decodeBackupNode(raw);
        if (!node) {
          stats.skipped++;
          continue;
        }
        // 内部同步目录不是用户书签；即使误导入旧备份，也绝不能创建或覆盖它。
        if (node.type === 'folder' && isNativeSyncRoot({ title: node.title })) {
          stats.skipped += countBackupBookmarks(node.children);
          continue;
        }
        if (node.type === 'bookmark') {
          let url;
          try {
            url = normalizeHttpUrl(node.url).href;
          } catch (e) {
            stats.skipped++;
            continue;
          }
          const existing = !keepDuplicates && bookmarksByUrl.get(url);
          if (existing) {
            if (!dryRun) restoreBookmarkMetadata(node, existing.id);
            stats.merged++;
            continue;
          }
          if (dryRun) {
            stats.bookmarks++;
            // 让同一备份内后续相同 URL 也计入合并预览。
            bookmarksByUrl.set(url, { id: 'preview-' + stats.bookmarks });
            continue;
          }
          const createInfo = { parentId, title: node.title || url, url };
          await sendBackupImportMessage('reserve', createInfo.parentId, createInfo.url);
          try {
            const created = await chrome.bookmarks.create(createInfo);
            bookmarksByUrl.set(url, created);
            await sendBackupImportMessage(
              'confirm',
              createInfo.parentId,
              createInfo.url,
              created.id
            );
            restoreBookmarkMetadata(node, created.id);
            stats.bookmarks++;
          } catch (e) {
            await sendBackupImportMessage('cancel', createInfo.parentId, createInfo.url);
            stats.skipped++;
          }
          continue;
        }
        if (dryRun) {
          stats.folders++;
          await walk(node.children, parentId, depth + 1);
          continue;
        }
        let pid = parentId;
        if (depth === 0) {
          // 顶级文件夹：同根目录同名则复用，避免重复导入。
          const folderTitle = node.title || '';
          const folders = topLevelFoldersByRoot.get(String(parentId)) || new Map();
          const dup = folders.get(folderTitle);
          if (dup) {
            pid = dup.id;
            if (node.sourceId) folderIdMap.set(node.sourceId, pid);
            stats.reused++;
          } else {
            try {
              const f = await chrome.bookmarks.create({
                parentId,
                title: node.title || '(未命名)'
              });
              pid = f.id;
              folders.set(folderTitle, f);
              topLevelFoldersByRoot.set(String(parentId), folders);
              if (node.sourceId) folderIdMap.set(node.sourceId, f.id);
              stats.folders++;
            } catch (e) {
              stats.skipped++;
              continue;
            }
          }
        } else {
          try {
            const f = await chrome.bookmarks.create({ parentId, title: node.title || '(未命名)' });
            pid = f.id;
            if (node.sourceId) folderIdMap.set(node.sourceId, f.id);
            stats.folders++;
          } catch (e) {
            stats.skipped++;
            continue;
          }
        }
        await walk(node.children, pid, depth + 1);
      }
    }
    for (const rawRoot of data.roots) {
      const root = decodeBackupRoot(rawRoot);
      if (!root) {
        stats.skipped++;
        continue;
      }
      const target = targetRootsById.get(root.sourceId) || targetRootsByTitle.get(root.title);
      if (!target) {
        stats.skipped += countBackupBookmarks(root.children);
        continue;
      }
      folderIdMap.set(root.sourceId, target.id);
      await walk(root.children, target.id, 0);
    }

    // ---- 恢复内联元数据和扩展配置 ----
    if (!dryRun) {
      if (Array.isArray(data.fixedTags)) {
        try {
          await chrome.storage.local.set({ [FIXED_TAGS_KEY]: data.fixedTags });
          invalidateFixedTags();
        } catch (e) {
          /* ignore */
        }
      }
      if (Object.keys(restoredTags).length) {
        try {
          await mergeTagsBatch(restoredTags);
        } catch (e) {
          /* ignore */
        }
      }
      if (restoredHiddenIds.size || restoredHiddenUrls.size) {
        try {
          const cur = new Set(await loadHiddenIds());
          const curUrls = new Set(await loadHiddenUrls());
          restoredHiddenIds.forEach(id => cur.add(String(id)));
          restoredHiddenUrls.forEach(key => curUrls.add(key));
          await chrome.storage.local.set({
            [HIDDEN_KEY]: [...cur],
            [HIDDEN_URLS_KEY]: [...curUrls]
          });
          invalidateHiddenIds();
        } catch (e) {
          /* ignore */
        }
      }
      if (data.tagRules && typeof data.tagRules === 'object' && !Array.isArray(data.tagRules)) {
        try {
          const rules = normalizeTagRules(data.tagRules);
          await chrome.storage.local.set({
            [TAG_RULES_KEY]: rules,
            [LEGACY_DOMAIN_GROUPS_MIGRATED_KEY]: true
          });
          invalidateTagRules();
        } catch (e) {
          /* ignore */
        }
      }
      await restoreBackupTrash(data.trash, folderIdMap, data.exportedAt);
    }
    return stats;
  }

  // ===== 标准 Netscape HTML 书签导出与导入 =====

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function escapeHtmlAttr(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function exportBookmarksHTML(tree, tagsById) {
    let out = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<!-- This is an automatically generated file.
     It will be read and overwritten.
     DO NOT EDIT! -->
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE>
<H1>Bookmarks</H1>

<DL><p>
`;
    let count = 0;
    function walk(nodes, indent) {
      const pad = '    '.repeat(indent);
      for (const node of nodes || []) {
        if (!node) continue;
        if (isNativeSyncRoot(node)) continue;
        if (node.url) {
          count++;
          const tags = (tagsById && tagsById[node.id]) || [];
          const tagsAttr = tags.length ? ` TAGS="${escapeHtmlAttr(tags.join(','))}"` : '';
          const addDate = node.dateAdded ? ` ADD_DATE="${Math.floor(node.dateAdded / 1000)}"` : '';
          out += `${pad}<DT><A HREF="${escapeHtmlAttr(node.url)}"${addDate}${tagsAttr}>${escapeHtml(node.title || node.url)}</A>\n`;
        } else if (node.children) {
          const addDate = node.dateAdded ? ` ADD_DATE="${Math.floor(node.dateAdded / 1000)}"` : '';
          out += `${pad}<DT><H3${addDate}>${escapeHtml(node.title || 'Bookmarks')}</H3>\n`;
          out += `${pad}<DL><p>\n`;
          walk(node.children, indent + 1);
          out += `${pad}</DL><p>\n`;
        }
      }
    }
    const root = tree && tree[0];
    const roots = (root && root.children) || [];
    walk(roots, 1);
    out += `</DL><p>\n`;
    return { html: out, count };
  }

  function parseNetscapeHtml(htmlText) {
    if (!htmlText || typeof htmlText !== 'string') return [];

    if (typeof DOMParser !== 'undefined') {
      try {
        const parser = new DOMParser();
        const doc = parser.parseFromString(htmlText, 'text/html');
        function parseDl(dl) {
          const items = [];
          for (const child of dl.children) {
            if (child.tagName === 'DT') {
              const h3 = child.querySelector(':scope > H3, :scope > h3');
              const a = child.querySelector(':scope > A, :scope > a');
              let subDl = child.querySelector(':scope > DL, :scope > dl');
              if (!subDl && child.nextElementSibling && child.nextElementSibling.tagName === 'DL') {
                subDl = child.nextElementSibling;
              }
              if (h3) {
                const subChildren = subDl ? parseDl(subDl) : [];
                items.push({
                  type: 'folder',
                  title: h3.textContent.trim() || '(未命名)',
                  dateAdded: (Number(h3.getAttribute('ADD_DATE')) || 0) * 1000,
                  children: subChildren
                });
              } else if (a) {
                const tagsRaw = a.getAttribute('TAGS') || a.getAttribute('tags') || '';
                const tags = tagsRaw
                  .split(',')
                  .map(t => t.trim())
                  .filter(Boolean);
                items.push({
                  type: 'bookmark',
                  title: a.textContent.trim() || a.getAttribute('HREF') || a.getAttribute('href'),
                  url: a.getAttribute('HREF') || a.getAttribute('href'),
                  tags,
                  dateAdded: (Number(a.getAttribute('ADD_DATE')) || 0) * 1000
                });
              }
            }
          }
          return items;
        }
        const topDl = doc.querySelector('dl, DL');
        if (topDl) {
          const parsed = parseDl(topDl);
          if (parsed.length) return parsed;
        }
      } catch (e) {
        /* fallback to regex tokenizer */
      }
    }

    const tokenRegex =
      /(<DT><H3[^>]*>.*?<\/H3>|<H3[^>]*>.*?<\/H3>|<DT><A[^>]*>.*?<\/A>|<A[^>]*>.*?<\/A>|<DL[^>]*>|<\/DL>)/gis;
    const tokens = htmlText.match(tokenRegex) || [];
    const root = { type: 'folder', title: 'root', children: [] };
    const stack = [root];
    let pendingFolder = null;

    for (const token of tokens) {
      if (/^<DL/i.test(token)) {
        if (pendingFolder) {
          stack[stack.length - 1].children.push(pendingFolder);
          stack.push(pendingFolder);
          pendingFolder = null;
        }
      } else if (/^<\/DL/i.test(token)) {
        if (stack.length > 1) {
          stack.pop();
        }
      } else if (/<H3/i.test(token)) {
        if (pendingFolder) {
          stack[stack.length - 1].children.push(pendingFolder);
        }
        const titleMatch = token.match(/<H3[^>]*>(.*?)<\/H3>/i);
        const title = titleMatch ? titleMatch[1].replace(/<[^>]+>/g, '').trim() : '(未命名)';
        const dateMatch = token.match(/ADD_DATE=["']?(\d+)/i);
        const dateAdded = dateMatch ? Number(dateMatch[1]) * 1000 : 0;
        pendingFolder = {
          type: 'folder',
          title,
          dateAdded,
          children: []
        };
      } else if (/<A/i.test(token)) {
        if (pendingFolder) {
          stack[stack.length - 1].children.push(pendingFolder);
          pendingFolder = null;
        }
        const hrefMatch = token.match(/HREF=["']([^"']*)["']/i);
        const url = hrefMatch ? hrefMatch[1] : '';
        const titleMatch = token.match(/<A[^>]*>(.*?)<\/A>/i);
        const title = titleMatch ? titleMatch[1].replace(/<[^>]+>/g, '').trim() : url;
        const tagsMatch = token.match(/TAGS=["']([^"']*)["']/i);
        const tags = tagsMatch
          ? tagsMatch[1]
              .split(',')
              .map(t => t.trim())
              .filter(Boolean)
          : [];
        const dateMatch = token.match(/ADD_DATE=["']?(\d+)/i);
        const dateAdded = dateMatch ? Number(dateMatch[1]) * 1000 : 0;
        if (url) {
          stack[stack.length - 1].children.push({
            type: 'bookmark',
            title,
            url,
            tags,
            dateAdded
          });
        }
      }
    }
    if (pendingFolder) {
      stack[stack.length - 1].children.push(pendingFolder);
    }
    return root.children;
  }

  function collectHttpBookmarks(nodes, out) {
    for (const node of nodes || []) {
      if (!node || isNativeSyncRoot(node)) continue;
      if (node.url) out.push(node);
      if (node.children) collectHttpBookmarks(node.children, out);
    }
    return out;
  }

  async function importBookmarksHTML(htmlText, options = {}) {
    const dryRun = !!options.dryRun;
    const keepDuplicates = !!options.keepDuplicates;
    const nodes = parseNetscapeHtml(htmlText);
    if (!nodes || !nodes.length) {
      throw new Error('未识别到有效的 HTML 书签内容');
    }

    const stats = { folders: 0, bookmarks: 0, merged: 0, skipped: 0 };
    const tree = await chrome.bookmarks.getTree();
    const existingItems = collectHttpBookmarks(tree, []);
    const bookmarksByUrl = new Map();
    for (const item of existingItems) {
      try {
        const normalized = normalizeHttpUrl(item.url).href;
        if (!bookmarksByUrl.has(normalized)) bookmarksByUrl.set(normalized, item);
      } catch (e) {
        /* 忽略现有的非 HTTP(S) 书签 */
      }
    }

    const rootChildren = (tree[0] && tree[0].children) || [];
    const bookmarkBar =
      rootChildren.find(c => c.id === '1' || /书签栏|bookmarks bar/i.test(c.title)) ||
      rootChildren[0];
    const defaultParentId = bookmarkBar ? bookmarkBar.id : '1';

    const restoredTags = {};
    if (!dryRun) {
      await Promise.all([loadTags(), loadFixedTags()]);
    }

    async function walk(list, parentId) {
      for (const node of list) {
        if (node.type === 'folder') {
          if (isNativeSyncRoot({ title: node.title })) continue;
          if (dryRun) {
            stats.folders++;
            await walk(node.children || [], parentId);
            continue;
          }
          let folderId;
          try {
            const created = await chrome.bookmarks.create({
              parentId,
              title: node.title || '(未命名)'
            });
            folderId = created.id;
            stats.folders++;
          } catch (e) {
            stats.skipped++;
            continue;
          }
          await walk(node.children || [], folderId);
        } else if (node.type === 'bookmark') {
          let url;
          try {
            url = normalizeHttpUrl(node.url).href;
          } catch (e) {
            stats.skipped++;
            continue;
          }
          const existing = !keepDuplicates && bookmarksByUrl.get(url);
          if (existing) {
            stats.merged++;
            if (!dryRun && Array.isArray(node.tags) && node.tags.length) {
              const tags = node.tags.filter(tag => typeof tag === 'string' && tag.trim());
              if (tags.length) {
                restoredTags[existing.id] = [
                  ...new Set([...(restoredTags[existing.id] || []), ...tags])
                ];
              }
            }
            continue;
          }
          if (dryRun) {
            stats.bookmarks++;
            bookmarksByUrl.set(url, { id: 'preview-' + stats.bookmarks });
            continue;
          }
          const createInfo = { parentId, title: node.title || url, url };
          await sendBackupImportMessage('reserve', createInfo.parentId, createInfo.url);
          try {
            const created = await chrome.bookmarks.create(createInfo);
            bookmarksByUrl.set(url, created);
            await sendBackupImportMessage(
              'confirm',
              createInfo.parentId,
              createInfo.url,
              created.id
            );
            if (Array.isArray(node.tags) && node.tags.length) {
              const tags = node.tags.filter(tag => typeof tag === 'string' && tag.trim());
              if (tags.length) {
                restoredTags[created.id] = [
                  ...new Set([...(restoredTags[created.id] || []), ...tags])
                ];
              }
            }
            stats.bookmarks++;
          } catch (e) {
            await sendBackupImportMessage('cancel', createInfo.parentId, createInfo.url);
            stats.skipped++;
          }
        }
      }
    }

    await walk(nodes, defaultParentId);

    if (!dryRun && Object.keys(restoredTags).length) {
      await mergeTagsBatch(restoredTags);
    }

    return stats;
  }

  // ===== 书签健康体检医生 (Health Doctor) · 高置信防误杀体系 =====

  const KNOWN_PROXY_DOMAINS = [
    'google.com',
    'google.co',
    'googleapis.com',
    'gstatic.com',
    'github.com',
    'githubusercontent.com',
    'github.io',
    'youtube.com',
    'youtu.be',
    'ytimg.com',
    'twitter.com',
    'x.com',
    't.co',
    'twimg.com',
    'facebook.com',
    'fbcdn.net',
    'instagram.com',
    'medium.com',
    'wikipedia.org',
    'reddit.com',
    'stackoverflow.com',
    'stackexchange.com',
    'openai.com',
    'anthropic.com',
    'docker.com'
  ];

  const KNOWN_AUTH_PROTECTED_DOMAINS = [
    'feishu.cn',
    'larksuite.com',
    'larkoffice.com',
    'dingtalk.com',
    'yuque.com',
    'docs.qq.com',
    'work.weixin.qq.com',
    'kdocs.cn',
    'wps.cn',
    'notion.so',
    'notion.site',
    'atlassian.net',
    'linear.app',
    'figma.com',
    'miro.com',
    'airtable.com',
    'trello.com',
    'replit.com',
    'replit.app'
  ];

  const AUTH_PROTECTED_SUBDOMAIN_RE =
    /^(console|admin|portal|dashboard|workbench|manage|oa|erp|sso|idp|gitlab|jira|wiki|confluence|jenkins|harbor|kibana|grafana|prometheus|argo|nacos|apollo|zentao|tapd)\./i;

  const AUTH_REDIRECT_HOST_RE = /^(accounts?|login|signin|sso|auth|passport|oauth|id)\./i;
  const AUTH_REDIRECT_PATH_RE =
    /\/(login|signin|sign-in|sso|oauth\d?|passport|auth|authorize|captcha|verify|challenge|waf)(?:\/|$|\?)/i;

  const WAF_BLOCK_HEADERS = [
    'cf-mitigated',
    'x-waf-event',
    'x-denied-reason',
    'x-blocked-by',
    'x-amzn-errortype',
    'x-sucuri-block'
  ];

  const HEALTH_IGNORED_URLS_KEY = C.STORAGE_KEYS?.HEALTH_IGNORED_URLS || 'bmHealthIgnoredUrls';
  let healthIgnoredCache = null;

  function normalizeHealthIgnoredKey(urlOrItem) {
    if (!urlOrItem) return '';
    if (typeof urlOrItem === 'object') {
      if (urlOrItem.key) return String(urlOrItem.key).trim().toLowerCase();
      if (urlOrItem.url) return urlKey(urlOrItem.url);
      return '';
    }
    return urlKey(String(urlOrItem));
  }

  async function loadHealthIgnoredUrls() {
    if (healthIgnoredCache) return healthIgnoredCache;
    try {
      const record = await chrome.storage.local.get(HEALTH_IGNORED_URLS_KEY);
      const list = Array.isArray(record && record[HEALTH_IGNORED_URLS_KEY])
        ? record[HEALTH_IGNORED_URLS_KEY]
        : [];
      healthIgnoredCache = new Set(
        list
          .map(v =>
            String(v || '')
              .trim()
              .toLowerCase()
          )
          .filter(Boolean)
      );
    } catch (e) {
      healthIgnoredCache = new Set();
    }
    return healthIgnoredCache;
  }

  function invalidateHealthIgnoredUrls() {
    healthIgnoredCache = null;
  }

  async function saveHealthIgnoredUrls(set) {
    const arr = Array.from(set).filter(Boolean);
    healthIgnoredCache = new Set(arr);
    try {
      await chrome.storage.local.set({ [HEALTH_IGNORED_URLS_KEY]: arr });
    } catch (e) {
      /* 持久化失败保留内存状态 */
    }
    return healthIgnoredCache;
  }

  async function addHealthIgnoredUrl(urlOrItem) {
    const key = normalizeHealthIgnoredKey(urlOrItem);
    if (!key) return loadHealthIgnoredUrls();
    const set = new Set(await loadHealthIgnoredUrls());
    set.add(key);
    return saveHealthIgnoredUrls(set);
  }

  async function removeHealthIgnoredUrl(urlOrItem) {
    const key = normalizeHealthIgnoredKey(urlOrItem);
    if (!key) return loadHealthIgnoredUrls();
    const set = new Set(await loadHealthIgnoredUrls());
    set.delete(key);
    return saveHealthIgnoredUrls(set);
  }

  async function clearHealthIgnoredUrls() {
    return saveHealthIgnoredUrls(new Set());
  }

  function isHealthIgnoredUrl(urlOrItem, ignoredSet) {
    const set = ignoredSet || healthIgnoredCache;
    if (!set || !set.size) return false;
    const key = normalizeHealthIgnoredKey(urlOrItem);
    return Boolean(key && set.has(key));
  }

  function isLikelyProxyDomain(url) {
    try {
      const host = new URL(url).hostname.toLowerCase();
      return KNOWN_PROXY_DOMAINS.some(d => host === d || host.endsWith('.' + d));
    } catch (e) {
      return false;
    }
  }

  function isPrivateNetworkHost(url) {
    try {
      const parsed = new URL(url);
      const rawHost = parsed.hostname.toLowerCase();
      const host = rawHost.replace(/^\[|\]$/g, '');
      if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0')
        return true;
      if (/^192\.168\./.test(host)) return true;
      if (/^10\./.test(host)) return true;
      if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
      // CGNAT / Tailscale / 企业专网地址段与链路本地地址
      if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)) return true;
      if (/^169\.254\./.test(host)) return true;
      // IPv6 本地链路与唯一本地地址 (fc00::/7, fe80::/10)
      if (/^(fc|fd|fe[89ab])[0-9a-f]*:/i.test(host)) return true;
      // 常见企业内网/局域网后缀
      if (
        /\.(local|internal|lan|corp|intranet|home|home\.arpa|localhost|localdomain|oa|idc)$/i.test(
          host
        )
      ) {
        return true;
      }
      // 无点号的单段主机名（如 http://gitlab/、http://jenkins:8080/）属于局域网/内网服务
      if (host && !host.includes('.') && !host.includes(':')) return true;
      if (
        /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) &&
        parsed.port &&
        parsed.port !== '80' &&
        parsed.port !== '443'
      ) {
        return true;
      }
      return false;
    } catch (e) {
      return false;
    }
  }

  function isAuthProtectedSite(url) {
    try {
      const parsed = new URL(url);
      const host = parsed.hostname.toLowerCase();
      if (KNOWN_AUTH_PROTECTED_DOMAINS.some(d => host === d || host.endsWith('.' + d))) {
        return true;
      }
      if (AUTH_PROTECTED_SUBDOMAIN_RE.test(host)) return true;
      if (/^#\/?(login|signin|auth)\b/i.test(parsed.hash || '')) return true;
      return false;
    } catch (e) {
      return false;
    }
  }

  function isAuthRedirectUrl(originalUrl, finalUrl) {
    if (!finalUrl || finalUrl === originalUrl) return false;
    try {
      const orig = new URL(originalUrl);
      const dest = new URL(finalUrl, orig.href);
      if (dest.href === orig.href) return false;
      const destHost = dest.hostname.toLowerCase();
      const origHost = orig.hostname.toLowerCase();
      if (destHost !== origHost && AUTH_REDIRECT_HOST_RE.test(destHost)) return true;
      if (AUTH_REDIRECT_PATH_RE.test(dest.pathname + dest.search)) return true;
      return false;
    } catch (e) {
      return false;
    }
  }

  function hasWafOrChallengeHeader(headers) {
    if (!headers || typeof headers.get !== 'function') return false;
    for (let i = 0; i < WAF_BLOCK_HEADERS.length; i++) {
      if (headers.get(WAF_BLOCK_HEADERS[i])) return true;
    }
    return false;
  }

  function cancelResponseBody(res) {
    try {
      if (res && res.body && typeof res.body.cancel === 'function') {
        const task = res.body.cancel();
        if (task && typeof task.catch === 'function') task.catch(() => {});
      }
    } catch (e) {
      /* 忽略流取消异常 */
    }
  }

  async function checkUrlHealth(url, timeoutOrOptions = 8000) {
    if (!url || !/^https?:\/\//i.test(url)) {
      return { status: 'ok', code: 200, reason: '非 HTTP 协议' };
    }

    const opts =
      typeof timeoutOrOptions === 'object' && timeoutOrOptions !== null
        ? timeoutOrOptions
        : { timeoutMs: timeoutOrOptions };
    const timeoutMs =
      typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : 8000;
    const externalSignal = opts.signal;

    const isProxy = isLikelyProxyDomain(url);
    const isPrivate = isPrivateNetworkHost(url);
    const isAuthSite = isAuthProtectedSite(url);

    function getFailureReason(isTimeout, defaultMsg) {
      if (isPrivate) {
        return isTimeout ? '局域网/内网服务超时未响应' : '局域网/内网服务未连通';
      }
      if (isProxy) {
        return isTimeout ? '请求超时（可能需要科学上网）' : '无法建立外网连接（可能需要科学上网）';
      }
      return isTimeout
        ? '请求超时（站点响应过慢或网络受限）'
        : defaultMsg || '连接失败（无法连通或网络受限）';
    }

    async function fetchStep(init, stepTimeoutMs) {
      if (externalSignal && externalSignal.aborted) {
        const err = new Error('Health check aborted');
        err.isExternalAbort = true;
        throw err;
      }
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const onExternalAbort = () => {
        if (controller) controller.abort();
      };
      if (externalSignal && typeof externalSignal.addEventListener === 'function') {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
      const timer = controller ? setTimeout(() => controller.abort(), stepTimeoutMs) : null;
      try {
        return await fetch(url, {
          ...init,
          signal: controller ? controller.signal : undefined
        });
      } catch (err) {
        const isExternalAbort = Boolean(externalSignal && externalSignal.aborted);
        const isAborted =
          !isExternalAbort &&
          ((controller && controller.signal.aborted) ||
            (err && (err.name === 'AbortError' || String(err).includes('abort'))));
        const wrapped = new Error((err && err.message) || String(err));
        wrapped.isAborted = isAborted;
        wrapped.isExternalAbort = isExternalAbort;
        throw wrapped;
      } finally {
        if (timer) clearTimeout(timer);
        if (externalSignal && typeof externalSignal.removeEventListener === 'function') {
          externalSignal.removeEventListener('abort', onExternalAbort);
        }
      }
    }

    const perStepTimeout = Math.max(1500, Math.round(timeoutMs));
    try {
      let res;
      let usedSimpleFallback = false;
      try {
        // 直接使用真实浏览器的 GET 请求（携带登录态与网页 Accept 头，收到响应头立即取消响应体流）：
        // 彻底规避飞书/云控制台/SPA/内网网关对 HEAD 与 Range: bytes=0-0 返回假 404 的问题。
        res = await fetchStep(
          {
            method: 'GET',
            credentials: 'include',
            cache: 'no-cache',
            headers: {
              Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
            }
          },
          perStepTimeout
        );
      } catch (primaryErr) {
        if (primaryErr.isExternalAbort) {
          return {
            status: 'aborted',
            code: 0,
            reason: '体检已中止',
            isProxyDomain: isProxy,
            isPrivateNetwork: isPrivate
          };
        }
        if (primaryErr.isAborted) {
          return {
            status: 'suspicious',
            category: isPrivate ? 'intranet' : 'timeout',
            code: 0,
            reason: getFailureReason(true),
            isProxyDomain: isProxy,
            isPrivateNetwork: isPrivate
          };
        }
        // 回退 1：未授全站权限时，部分允许 Access-Control-Allow-Origin: * 的站点会拒绝 credentials: include，
        // 用简单无凭据 GET 再试一次以获取真实状态码。
        try {
          res = await fetchStep(
            {
              method: 'GET',
              credentials: 'omit',
              cache: 'no-cache'
            },
            perStepTimeout
          );
          usedSimpleFallback = true;
        } catch (fallbackErr) {
          if (fallbackErr.isExternalAbort) {
            return {
              status: 'aborted',
              code: 0,
              reason: '体检已中止',
              isProxyDomain: isProxy,
              isPrivateNetwork: isPrivate
            };
          }
          if (fallbackErr.isAborted) {
            return {
              status: 'suspicious',
              category: isPrivate ? 'intranet' : 'timeout',
              code: 0,
              reason: getFailureReason(true),
              isProxyDomain: isProxy,
              isPrivateNetwork: isPrivate
            };
          }

          // 回退 2：同源保护防误判探针。通过 mode: 'no-cors' 验证底层 TCP/TLS 与服务端是否连通，
          // 握手成功则记为连通正常（opaque: true，不误报 404）。
          try {
            const opaqueRes = await fetchStep(
              {
                method: 'GET',
                mode: 'no-cors',
                credentials: 'include',
                cache: 'no-cache'
              },
              perStepTimeout
            );
            if (opaqueRes) {
              cancelResponseBody(opaqueRes);
              return {
                status: 'ok',
                code: 200,
                opaque: true,
                reason: '网络连通正常（受同源保护，未校验 404）'
              };
            }
          } catch (noCorsErr) {
            if (noCorsErr.isExternalAbort) {
              return {
                status: 'aborted',
                code: 0,
                reason: '体检已中止',
                isProxyDomain: isProxy,
                isPrivateNetwork: isPrivate
              };
            }
            if (noCorsErr.isAborted) {
              return {
                status: 'suspicious',
                category: isPrivate ? 'intranet' : 'timeout',
                code: 0,
                reason: getFailureReason(true),
                isProxyDomain: isProxy,
                isPrivateNetwork: isPrivate
              };
            }
            return {
              status: 'suspicious',
              category: isPrivate ? 'intranet' : 'network',
              code: 0,
              reason: getFailureReason(false, '连接失败（无法连通或站点已下线）'),
              isProxyDomain: isProxy,
              isPrivateNetwork: isPrivate
            };
          }
        }
      }

      // 已拿到响应状态与响应头，立刻中止正文传输节省带宽与时间
      cancelResponseBody(res);

      const code = res.status;
      const finalUrl = res.url || url;
      const redirectedToAuth = isAuthRedirectUrl(url, finalUrl);
      const hasWafBlock = hasWafOrChallengeHeader(res.headers);
      const finalIsPrivate = isPrivate || isPrivateNetworkHost(finalUrl);
      const finalIsAuthSite = isAuthSite || isAuthProtectedSite(finalUrl);

      if (code === 404 || code === 410) {
        // 高置信防误杀漏斗：以下 4 类场景的 404/410 极易因扩展跨站 SameSite Cookie 限制或
        // 内网网关/WAF 策略产生假阳性，统一降级保护为 suspicious（需人工确认），绝不直接定性为死链。
        if (redirectedToAuth) {
          return {
            status: 'suspicious',
            category: 'auth',
            code,
            reason: `跳转至登录/认证页后返回 ${code}（通常需浏览器登录态打开）`,
            isProxyDomain: isProxy,
            isPrivateNetwork: finalIsPrivate,
            isAuthProtected: true
          };
        }
        if (hasWafBlock) {
          return {
            status: 'suspicious',
            category: 'waf',
            code,
            reason: `疑似被站点防火墙/反爬拦截 (${code})，请打开确认`,
            isProxyDomain: isProxy,
            isPrivateNetwork: finalIsPrivate
          };
        }
        if (finalIsPrivate) {
          return {
            status: 'suspicious',
            category: 'intranet',
            code,
            reason: `内网服务返回 ${code}（受内网登录态或浏览器导航限制，请打开确认）`,
            isProxyDomain: isProxy,
            isPrivateNetwork: true
          };
        }
        if (finalIsAuthSite || usedSimpleFallback) {
          return {
            status: 'suspicious',
            category: 'auth',
            code,
            reason: usedSimpleFallback
              ? `未携带登录态返回 ${code}（可能为私有资源，请打开确认）`
              : `协作文档/控制台返回 ${code}（受浏览器 SameSite 登录态限制，请打开确认）`,
            isProxyDomain: isProxy,
            isPrivateNetwork: finalIsPrivate,
            isAuthProtected: true
          };
        }
        return {
          status: 'dead',
          code,
          reason: code === 404 ? '404 页面不存在' : '410 资源已永久下线'
        };
      }
      if (code >= 300 && code < 400) {
        const location = (res.headers && res.headers.get('location')) || '';
        if (location && isAuthRedirectUrl(url, location)) {
          return {
            status: 'ok',
            code,
            reason: '需要登录（站点正常可达）'
          };
        }
        return {
          status: 'redirect',
          code,
          redirectUrl: location,
          reason: `重定向至 ${location || '新网址'}`
        };
      }
      if (code === 401 || code === 403) {
        return {
          status: 'suspicious',
          category: 'auth',
          code,
          reason: finalIsPrivate ? '内网服务需要登录或访问权限' : '需要登录或被站点反爬拦截',
          isProxyDomain: isProxy,
          isPrivateNetwork: finalIsPrivate,
          isAuthProtected: true
        };
      }
      if (code === 429) {
        return {
          status: 'suspicious',
          category: 'rate_limit',
          code,
          reason: '站点请求限流 (429)，可稍后单条重测',
          isProxyDomain: isProxy,
          isPrivateNetwork: finalIsPrivate
        };
      }
      if (code >= 500) {
        return {
          status: 'suspicious',
          category: 'server',
          code,
          reason: `服务器临时错误 (${code})`,
          isProxyDomain: isProxy,
          isPrivateNetwork: finalIsPrivate
        };
      }
      if (code >= 400) {
        return {
          status: 'suspicious',
          category: 'other',
          code,
          reason: `站点返回异常状态 (${code})，建议打开确认`,
          isProxyDomain: isProxy,
          isPrivateNetwork: finalIsPrivate
        };
      }
      return { status: 'ok', code, reason: '正常' };
    } catch (err) {
      if (err && err.isExternalAbort) {
        return {
          status: 'aborted',
          code: 0,
          reason: '体检已中止',
          isProxyDomain: isProxy,
          isPrivateNetwork: isPrivate
        };
      }
      const isTimeout = !!(
        err &&
        (err.isAborted || err.name === 'AbortError' || String(err).includes('abort'))
      );
      return {
        status: 'suspicious',
        category: isPrivate ? 'intranet' : isTimeout ? 'timeout' : 'network',
        code: 0,
        reason: getFailureReason(isTimeout),
        isProxyDomain: isProxy,
        isPrivateNetwork: isPrivate
      };
    }
  }

  async function checkBookmarksHealth(items, options = {}) {
    const concurrency = Math.max(1, Math.min(options.concurrency || 6, 12));
    const perHostLimit = Math.max(1, Math.min(options.perHostConcurrency || 2, concurrency));
    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
    const timeoutMs = options.timeoutMs || 8000;
    const signal = options.signal;
    const ignoredUrls = options.ignoredUrls instanceof Set ? options.ignoredUrls : null;

    const list = Array.isArray(items) ? items : [];
    const results = { dead: [], suspicious: [], redirect: [], ok: [], ignored: [], aborted: false };
    let processed = 0;

    // 预筛白名单，剩余待探测条目按域名错峰调度（防止同一域名并发过高触发限流/假 404）
    const pending = [];
    for (let i = 0; i < list.length; i++) {
      const it = list[i];
      if (ignoredUrls && isHealthIgnoredUrl(it, ignoredUrls)) {
        const itemRes = { ...it, status: 'ignored', code: 200, reason: '已标记忽略' };
        results.ignored.push(itemRes);
        processed++;
        onProgress(processed, list.length, itemRes);
      } else {
        let host = '';
        try {
          host = new URL(it.url).hostname.toLowerCase();
        } catch (e) {
          host = '';
        }
        pending.push({ item: it, host });
      }
    }

    const hostInFlight = new Map();
    const waiters = [];

    function notifyWaiters() {
      while (waiters.length) {
        const wake = waiters.shift();
        wake();
      }
    }

    function takeNextEligible() {
      for (let i = 0; i < pending.length; i++) {
        const host = pending[i].host;
        const active = host ? hostInFlight.get(host) || 0 : 0;
        if (!host || active < perHostLimit) {
          return pending.splice(i, 1)[0];
        }
      }
      return null;
    }

    async function worker() {
      while (pending.length > 0) {
        if (signal && signal.aborted) {
          results.aborted = true;
          break;
        }
        const entry = takeNextEligible();
        if (!entry) {
          // 当前剩余条目全属于已达单域并发上限的主机，短暂挂起等任一请求完成后立即唤醒
          await new Promise(resolve => {
            waiters.push(resolve);
          });
          continue;
        }
        const { item: it, host } = entry;
        if (host) hostInFlight.set(host, (hostInFlight.get(host) || 0) + 1);
        try {
          const health = await checkUrlHealth(it.url, { timeoutMs, signal });
          if (health.status === 'aborted' || (signal && signal.aborted)) {
            results.aborted = true;
            break;
          }
          const itemRes = { ...it, ...health };
          if (health.status === 'dead') results.dead.push(itemRes);
          else if (health.status === 'redirect') results.redirect.push(itemRes);
          else if (health.status === 'suspicious') results.suspicious.push(itemRes);
          else results.ok.push(itemRes);

          processed++;
          onProgress(processed, list.length, itemRes);
        } finally {
          if (host) {
            const left = (hostInFlight.get(host) || 1) - 1;
            if (left <= 0) hostInFlight.delete(host);
            else hostInFlight.set(host, left);
          }
          notifyWaiters();
        }
      }
    }

    const workerCount = Math.min(concurrency, pending.length || 1);
    const workers = [];
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', notifyWaiters, { once: true });
    }
    try {
      for (let i = 0; i < workerCount; i++) {
        workers.push(worker());
      }
      await Promise.all(workers);
    } finally {
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', notifyWaiters);
      }
    }

    return results;
  }

  // ===== 轻量拼音提取引擎 (Pinyin Search Engine) =====

  const PINYIN_BOUNDARIES = [
    { p: 'a', c: '啊' },
    { p: 'b', c: '芭' },
    { p: 'c', c: '擦' },
    { p: 'd', c: '搭' },
    { p: 'e', c: '蛾' },
    { p: 'f', c: '发' },
    { p: 'g', c: '噶' },
    { p: 'h', c: '哈' },
    { p: 'j', c: '击' },
    { p: 'k', c: '喀' },
    { p: 'l', c: '垃' },
    { p: 'm', c: '妈' },
    { p: 'n', c: '拿' },
    { p: 'o', c: '哦' },
    { p: 'p', c: '趴' },
    { p: 'q', c: '期' },
    { p: 'r', c: '然' },
    { p: 's', c: '撒' },
    { p: 't', c: '塌' },
    { p: 'w', c: '挖' },
    { p: 'x', c: '昔' },
    { p: 'y', c: '压' },
    { p: 'z', c: '匝' }
  ];

  let pinyinCollator = null;
  let pinyinCollatorInitialized = false;

  function getPinyinCollator() {
    if (!pinyinCollatorInitialized) {
      pinyinCollatorInitialized = true;
      try {
        pinyinCollator = new Intl.Collator('zh-CN-u-co-pinyin');
      } catch (e) {
        pinyinCollator = null;
      }
    }
    return pinyinCollator;
  }

  const PINYIN_SPECIAL_INITIALS = {
    重: 'c',
    长: 'c',
    行: 'h',
    地: 'd',
    得: 'd',
    乐: 'l',
    着: 'z',
    调: 't',
    数: 's',
    传: 'c',
    便: 'b',
    更: 'g',
    解: 'j'
  };

  const charInitialCache = new Map();
  const pinyinKeywordsCache = new Map();
  const MAX_PINYIN_CHAR_CACHE = 8192;
  const MAX_PINYIN_KEYWORD_CACHE = 4096;

  function getCharInitial(char) {
    if (!char) return '';
    const cached = charInitialCache.get(char);
    if (cached !== undefined) return cached;
    if (PINYIN_SPECIAL_INITIALS[char]) {
      const sp = PINYIN_SPECIAL_INITIALS[char];
      charInitialCache.set(char, sp);
      return sp;
    }
    const code = char.charCodeAt(0);
    if (code < 0x4e00 || code > 0x9fa5) return '';
    const collator = getPinyinCollator();
    if (!collator) return '';

    let initial = '';
    if (collator.compare(char, PINYIN_BOUNDARIES[0].c) >= 0) {
      let lo = 0;
      let hi = PINYIN_BOUNDARIES.length - 1;
      let best = 0;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (collator.compare(char, PINYIN_BOUNDARIES[mid].c) >= 0) {
          best = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      initial = PINYIN_BOUNDARIES[best].p;
    }
    if (charInitialCache.size >= MAX_PINYIN_CHAR_CACHE) charInitialCache.clear();
    charInitialCache.set(char, initial);
    return initial;
  }

  function toPinyinInitials(text) {
    if (!text || typeof text !== 'string') return '';
    let initials = '';
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      const code = char.charCodeAt(0);
      if (code >= 48 && code <= 57) {
        initials += char;
      } else if (code >= 97 && code <= 122) {
        initials += char;
      } else if (code >= 65 && code <= 90) {
        initials += String.fromCharCode(code + 32);
      } else if (code >= 0x4e00 && code <= 0x9fa5) {
        const initial = getCharInitial(char);
        if (initial) initials += initial;
      } else if (PINYIN_SPECIAL_INITIALS[char]) {
        initials += PINYIN_SPECIAL_INITIALS[char];
      }
    }
    return initials;
  }

  const PINYIN_COMMON_WORDS = {
    哔哩哔哩: 'bilibili',
    掘金: 'juejin',
    知乎: 'zhihu',
    百度: 'baidu',
    淘宝: 'taobao',
    腾讯: 'tencent',
    阿里: 'ali',
    微信: 'weixin',
    微博: 'weibo',
    豆瓣: 'douban',
    语雀: 'yuque',
    简书: 'jianshu',
    谷歌: 'guge',
    阮一峰: 'ruanyifeng',
    工具: 'gongju',
    前端: 'qianduan',
    后端: 'houduan',
    开发: 'kaifa',
    设计: 'sheji',
    产品: 'chanpin',
    社区: 'shequ',
    文档: 'wendang',
    教程: 'jiaocheng',
    博客: 'boke',
    开源: 'kaiyuan',
    算法: 'suanfa',
    架构: 'jiagou'
  };
  const PINYIN_COMMON_WORD_ENTRIES = Object.entries(PINYIN_COMMON_WORDS);

  function toPinyinKeywords(text) {
    if (!text || typeof text !== 'string') return [];
    const cached = pinyinKeywordsCache.get(text);
    if (cached !== undefined) return cached.slice();
    const keywords = [];
    const initials = toPinyinInitials(text);
    if (initials && initials !== text.toLowerCase()) {
      keywords.push(initials);
    }
    for (let i = 0; i < PINYIN_COMMON_WORD_ENTRIES.length; i++) {
      const entry = PINYIN_COMMON_WORD_ENTRIES[i];
      if (text.includes(entry[0])) {
        keywords.push(entry[1]);
      }
    }
    if (pinyinKeywordsCache.size >= MAX_PINYIN_KEYWORD_CACHE) pinyinKeywordsCache.clear();
    pinyinKeywordsCache.set(text, keywords);
    return keywords.slice();
  }

  global.BMPinyin = {
    getCharInitial,
    toPinyinInitials,
    toPinyinKeywords
  };

  // ---- 错误日志（本地留存最近 50 条，便于排查） ----
  async function logError(tag, err) {
    try {
      const key = C.STORAGE_KEYS?.ERROR_LOG || 'bmErrorLog';
      const r = await chrome.storage.local.get(key);
      const list = Array.isArray(r[key]) ? r[key] : [];
      list.push({ tag, msg: String((err && (err.message || err)) || err), at: Date.now() });
      await chrome.storage.local.set({ [key]: list.slice(-50) });
    } catch (e) {
      /* ignore */
    }
  }

  // ---- 隐藏双键收敛清洗纯函数 ----
  // 对 live 中的 HIDDEN_KEY 与 HIDDEN_URLS_KEY 进行去重、小写化与有效性校验
  function convergeHiddenKeys(live) {
    if (!live || typeof live !== 'object') return null;
    const hasIds = Array.isArray(live[HIDDEN_KEY]) && live[HIDDEN_KEY].length > 0;
    const hasUrls = Array.isArray(live[HIDDEN_URLS_KEY]);
    if (!hasIds && !hasUrls) return null;

    const rawUrls = hasUrls ? live[HIDDEN_URLS_KEY] : [];
    const urlSet = new Set();
    rawUrls.forEach(u => {
      if (typeof u === 'string') {
        const trimmed = u.trim().toLowerCase();
        if (trimmed) urlSet.add(trimmed);
      }
    });

    const merged = [...urlSet];
    // 若原数据已是一维合法数组且内容完全匹配，返回 null 表示无需更新，避免冗余 I/O
    const isExactMatch =
      hasUrls &&
      live[HIDDEN_URLS_KEY].length === merged.length &&
      live[HIDDEN_URLS_KEY].every(k => typeof k === 'string' && urlSet.has(k.toLowerCase()));

    return isExactMatch ? null : merged;
  }

  // ---- 目录重组方案（纯 chrome.bookmarks.move，保留书签 ID、标签与隐藏状态） ----
  const REORG_PLAN_FORMAT = 'bm-folder-reorg-v1';
  const LAST_REORG_ROLLBACK_KEY =
    C.STORAGE_KEYS?.LAST_REORG_ROLLBACK || 'bmLastFolderReorgRollback';
  const VALID_REORG_ROOTS = new Set(['bookmark_bar', 'other', 'synced']);
  let reorgInFlight = false;

  function normalizeReorgPath(rawPath) {
    if (rawPath == null) return [];
    if (!Array.isArray(rawPath)) {
      throw new Error('目录路径格式无效（path 必须为字符串数组）');
    }
    const segs = rawPath.map(s => String(s == null ? '' : s).trim()).filter(Boolean);
    if (segs.some(s => s === NATIVE_SYNC_ROOT_TITLE)) {
      throw new Error('目录方案不能包含受保护的同步数据目录名称');
    }
    return segs;
  }

  function parseFolderReorgPlan(raw) {
    const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!data || typeof data !== 'object' || data.format !== REORG_PLAN_FORMAT) {
      throw new Error('不支持的目录整理方案格式（需要 bm-folder-reorg-v1）');
    }
    const ensureFolders = [];
    const seenFolders = new Set();
    for (const item of Array.isArray(data.ensureFolders) ? data.ensureFolders : []) {
      if (!item || !VALID_REORG_ROOTS.has(item.root)) continue;
      const rootId = item.rootId != null ? String(item.rootId).trim() : '';
      const segs = normalizeReorgPath(item.path);
      if (!segs.length) continue;
      const key = (rootId || item.root) + '\u0000' + segs.join('\u0000');
      if (seenFolders.has(key)) continue;
      seenFolders.add(key);
      ensureFolders.push({ root: item.root, rootId, path: segs });
    }
    const moves = [];
    for (const item of Array.isArray(data.moves) ? data.moves : []) {
      if (!item || !VALID_REORG_ROOTS.has(item.root)) continue;
      const id = item.id != null ? String(item.id).trim() : '';
      const uKey = item.urlKey != null ? String(item.urlKey).trim().toLowerCase() : '';
      if (!id && !uKey) continue;
      const rootId = item.rootId != null ? String(item.rootId).trim() : '';
      const segs = normalizeReorgPath(item.path);
      moves.push({ id, urlKey: uKey, root: item.root, rootId, path: segs });
      if (segs.length) {
        const key = (rootId || item.root) + '\u0000' + segs.join('\u0000');
        if (!seenFolders.has(key)) {
          seenFolders.add(key);
          ensureFolders.push({ root: item.root, rootId, path: segs });
        }
      }
    }
    if (!moves.length && !ensureFolders.length) {
      throw new Error('目录整理方案中没有可执行的移动或建夹操作');
    }
    return {
      format: REORG_PLAN_FORMAT,
      generatedAt: String(data.generatedAt || ''),
      pruneEmptyFolders: data.pruneEmptyFolders !== false,
      ensureFolders,
      moves
    };
  }

  function inferRootRole(node) {
    if (!node) return '';
    const ft = String(node.folderType || '').toLowerCase();
    if (ft === 'bookmarks-bar') return 'bookmark_bar';
    if (ft === 'other') return 'other';
    if (ft === 'mobile') return 'synced';
    const title = String(node.title || '').trim();
    if (/^(书签栏|書籤列|收藏夹栏|bookmarks?\s*bar)$/i.test(title)) return 'bookmark_bar';
    if (/^(其他书签|其他書籤|其他收藏夹|other\s*bookmarks?)$/i.test(title)) return 'other';
    if (/^(移动设备书签|行動裝置書籤|移动收藏夹|mobile\s*bookmarks?)$/i.test(title)) {
      return 'synced';
    }
    const id = String(node.id || '');
    if (id === '1') return 'bookmark_bar';
    if (id === '2') return 'other';
    if (id === '3') return 'synced';
    return '';
  }

  function indexBookmarkTreeForReorg(tree) {
    const topRoots = (tree && tree[0] && tree[0].children) || [];
    const byId = new Map();
    const byUrlKey = new Map();
    const folderMetaById = new Map();
    const topRootById = new Map();
    const protectedFolderIds = new Set();
    const rootRoleCandidates = { bookmark_bar: [], other: [], synced: [] };

    if (tree && tree[0] && tree[0].id != null) {
      protectedFolderIds.add(String(tree[0].id));
    }

    function countSubtreeBookmarks(node, inInternal) {
      if (!node) return 0;
      const internal = inInternal || isNativeSyncRoot(node);
      if (internal) return 0;
      if (node.url) return 1;
      let total = 0;
      for (const c of node.children || []) total += countSubtreeBookmarks(c, internal);
      return total;
    }

    topRoots.forEach(rootNode => {
      if (!rootNode || rootNode.url) return;
      const rootId = String(rootNode.id);
      protectedFolderIds.add(rootId);
      const role = inferRootRole(rootNode);
      const syncingDomain = typeof rootNode.syncing === 'boolean' ? rootNode.syncing : null;
      const bookmarkCount = countSubtreeBookmarks(rootNode, false);
      const rootInfo = {
        node: rootNode,
        id: rootId,
        role,
        syncing: syncingDomain,
        bookmarkCount
      };
      topRootById.set(rootId, rootInfo);
      if (role && rootRoleCandidates[role]) {
        rootRoleCandidates[role].push(rootInfo);
      }

      function walk(node, pathSegs, depth, inInternal) {
        if (!node) return false;
        const internal = inInternal || isNativeSyncRoot(node);
        const nodeId = String(node.id);
        if (internal) {
          if (!node.url) protectedFolderIds.add(nodeId);
          return true;
        }
        if (node.url) {
          const uKey = urlKey(node.url);
          const entry = {
            id: nodeId,
            url: node.url,
            urlKey: uKey,
            parentId: String(node.parentId || ''),
            rootRole: role || 'bookmark_bar',
            rootId,
            syncing: syncingDomain,
            path: pathSegs.slice()
          };
          byId.set(nodeId, entry);
          const arr = byUrlKey.get(uKey);
          if (arr) arr.push(entry);
          else byUrlKey.set(uKey, [entry]);
          return false;
        }
        const nextSegs = depth === 0 ? [] : pathSegs.concat(String(node.title || '').trim());
        folderMetaById.set(nodeId, {
          id: nodeId,
          parentId: String(node.parentId || ''),
          title: String(node.title || '').trim(),
          depth,
          rootRole: role,
          rootId,
          syncing: syncingDomain,
          path: nextSegs.slice(),
          node
        });
        let hasInternalDescendant = false;
        for (const c of node.children || []) {
          if (walk(c, nextSegs, depth + 1, false)) hasInternalDescendant = true;
        }
        // 包含原生同步目录的祖先链必须受保护，绝不能被误删
        if (hasInternalDescendant) protectedFolderIds.add(nodeId);
        return hasInternalDescendant;
      }
      walk(rootNode, [], 0, false);
    });

    return {
      topRoots,
      topRootById,
      byId,
      byUrlKey,
      folderMetaById,
      protectedFolderIds,
      rootRoleCandidates
    };
  }

  function resolveTargetRoots(index, matchedSources) {
    let syncedHits = 0;
    let localHits = 0;
    matchedSources.forEach(src => {
      if (src.syncing === true) syncedHits++;
      else if (src.syncing === false) localHits++;
    });
    const preferSyncing = syncedHits > 0 || localHits > 0 ? syncedHits >= localHits : null;

    const pick = role => {
      const list = index.rootRoleCandidates[role] || [];
      if (!list.length) return null;
      const scored = list.slice().sort((a, b) => {
        if (preferSyncing !== null) {
          const aMatch = a.syncing === preferSyncing ? 1 : 0;
          const bMatch = b.syncing === preferSyncing ? 1 : 0;
          if (aMatch !== bMatch) return bMatch - aMatch;
        }
        if (a.syncing !== b.syncing) return a.syncing === true ? -1 : 1;
        return b.bookmarkCount - a.bookmarkCount;
      });
      return scored[0];
    };

    const resolved = {
      bookmark_bar:
        pick('bookmark_bar') ||
        (index.topRoots[0]
          ? {
              node: index.topRoots[0],
              id: String(index.topRoots[0].id),
              syncing: index.topRoots[0].syncing ?? null
            }
          : null),
      other: pick('other'),
      synced: pick('synced')
    };
    if (!resolved.other) resolved.other = resolved.bookmark_bar;
    if (!resolved.synced) resolved.synced = resolved.other || resolved.bookmark_bar;
    return { roots: resolved, preferSyncing };
  }

  async function applyFolderReorgPlan(rawPlan, options) {
    const opts = options || {};
    const dryRun = Boolean(opts.dryRun);
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
    const extraPruneFolderIds = Array.isArray(opts.extraPruneFolderIds)
      ? opts.extraPruneFolderIds.map(id => String(id))
      : [];
    const plan = parseFolderReorgPlan(rawPlan);

    if (!dryRun) {
      if (reorgInFlight) {
        throw new Error('已有目录重组任务正在执行，请稍候完成');
      }
      reorgInFlight = true;
    }

    try {
      const tree = await chrome.bookmarks.getTree();
      const index = indexBookmarkTreeForReorg(tree);

      // 两阶段匹配待移动书签：
      // Pass 1 优先锁定所有精确命中 ID（且 URL 键兼容）的条目，防止重复 URL 书签因部分 ID 漂移互相抢占；
      // Pass 2 再为未命中条目按 URL 键兜底匹配剩余书签，每条书签最多匹配一次。
      const claimedIds = new Set();
      const matchedByMoveIdx = new Array(plan.moves.length).fill(null);
      for (let i = 0; i < plan.moves.length; i++) {
        const move = plan.moves[i];
        if (move.id && index.byId.has(move.id) && !claimedIds.has(move.id)) {
          const candidate = index.byId.get(move.id);
          if (!move.urlKey || candidate.urlKey === move.urlKey) {
            claimedIds.add(candidate.id);
            matchedByMoveIdx[i] = candidate;
          }
        }
      }
      for (let i = 0; i < plan.moves.length; i++) {
        if (matchedByMoveIdx[i]) continue;
        const move = plan.moves[i];
        if (move.urlKey && index.byUrlKey.has(move.urlKey)) {
          const fallback = index.byUrlKey.get(move.urlKey).find(c => !claimedIds.has(c.id)) || null;
          if (fallback) {
            claimedIds.add(fallback.id);
            matchedByMoveIdx[i] = fallback;
          }
        }
      }

      const resolvedMoves = [];
      let missing = 0;
      for (let i = 0; i < plan.moves.length; i++) {
        const src = matchedByMoveIdx[i];
        if (!src) {
          missing++;
          continue;
        }
        const move = plan.moves[i];
        resolvedMoves.push({ src, root: move.root, rootId: move.rootId, path: move.path });
      }

      const { roots: targetRoots, preferSyncing } = resolveTargetRoots(
        index,
        resolvedMoves.map(m => m.src)
      );
      if (!targetRoots.bookmark_bar) {
        throw new Error('未找到可用的浏览器书签根容器');
      }

      // 若显式指定了且当前树仍存在的 rootId（如回滚快照的精确原始根容器），优先使用该根容器
      const resolveRootEntry = (rootRole, explicitRootId) => {
        if (explicitRootId && index.topRootById.has(explicitRootId)) {
          return index.topRootById.get(explicitRootId);
        }
        return targetRoots[rootRole] || targetRoots.bookmark_bar;
      };

      // 映射已存在的文件夹路径，便于 dryRun 精准预估新建文件夹数量与直接复用
      const existingFolderIdByKey = new Map();
      const childFolderIndex = new Map(); // parentId -> Map<title, id>
      index.folderMetaById.forEach(meta => {
        if (meta.depth === 0) return;
        let kids = childFolderIndex.get(meta.parentId);
        if (!kids) {
          kids = new Map();
          childFolderIndex.set(meta.parentId, kids);
        }
        if (!kids.has(meta.title)) kids.set(meta.title, meta.id);
      });

      // 使用真实根容器 ID 作为前缀，避免 synced -> other 等根回退场景下重复计数
      const folderKey = (rootId, segs) => rootId + '\u0000' + segs.join('\u0000');
      const createdFolderIds = new Set();
      const targetFolderIds = new Set();
      const plannedNewFolderKeys = new Set();

      function simulateEnsurePath(rootRole, segs, explicitRootId) {
        const rootEntry = resolveRootEntry(rootRole, explicitRootId);
        const rootId = rootEntry.id;
        let parentId = rootId;
        let virtual = false;
        const prefix = [];
        for (const seg of segs) {
          prefix.push(seg);
          const key = folderKey(rootId, prefix);
          if (existingFolderIdByKey.has(key)) {
            parentId = existingFolderIdByKey.get(key);
            virtual = String(parentId).startsWith('virtual:');
            continue;
          }
          const kids = !virtual ? childFolderIndex.get(parentId) : null;
          if (kids && kids.has(seg)) {
            parentId = kids.get(seg);
            existingFolderIdByKey.set(key, parentId);
            targetFolderIds.add(parentId);
          } else {
            virtual = true;
            plannedNewFolderKeys.add(key);
            parentId = 'virtual:' + key;
            existingFolderIdByKey.set(key, parentId);
          }
        }
        return parentId;
      }

      for (const f of plan.ensureFolders) simulateEnsurePath(f.root, f.path, f.rootId);

      let willMove = 0;
      let unchanged = 0;
      const targetSummary = {};
      const affectedOldParentIds = new Set();
      const willMoveIds = new Set();

      for (const item of resolvedMoves) {
        const destId = item.path.length
          ? simulateEnsurePath(item.root, item.path, item.rootId)
          : resolveRootEntry(item.root, item.rootId).id;
        const label =
          (item.root === 'other'
            ? '其他书签'
            : item.root === 'synced'
              ? '移动设备书签'
              : '书签栏') + (item.path.length ? ' / ' + item.path.join(' / ') : '');
        targetSummary[label] = (targetSummary[label] || 0) + 1;
        if (item.src.parentId === destId) {
          unchanged++;
        } else {
          willMove++;
          willMoveIds.add(item.src.id);
          if (item.src.parentId) affectedOldParentIds.add(item.src.parentId);
        }
      }

      // 估算将被清理的空旧文件夹数量（用于预览）
      function estimatePrunableFolders() {
        if (!plan.pruneEmptyFolders) return 0;
        const candidates = new Set();
        const seedIds = new Set(affectedOldParentIds);
        extraPruneFolderIds.forEach(fid => seedIds.add(fid));
        seedIds.forEach(pid => {
          let cur = index.folderMetaById.get(pid);
          while (cur && !index.protectedFolderIds.has(cur.id)) {
            if (!targetFolderIds.has(cur.id)) candidates.add(cur.id);
            cur = index.folderMetaById.get(cur.parentId);
          }
        });
        const ordered = [...candidates].sort(
          (a, b) =>
            (index.folderMetaById.get(b)?.depth || 0) - (index.folderMetaById.get(a)?.depth || 0)
        );
        const removed = new Set();
        for (const fid of ordered) {
          const meta = index.folderMetaById.get(fid);
          if (!meta || !meta.node) continue;
          const stillHasChild = (meta.node.children || []).some(c => {
            const cid = String(c.id);
            if (c.url) return !willMoveIds.has(cid);
            return !removed.has(cid);
          });
          if (!stillHasChild) removed.add(fid);
        }
        return removed.size;
      }

      if (dryRun) {
        return {
          dryRun: true,
          totalPlanMoves: plan.moves.length,
          matched: resolvedMoves.length,
          willMove,
          unchanged,
          missing,
          newFolders: plannedNewFolderKeys.size,
          pruneFolders: estimatePrunableFolders(),
          syncDomain:
            preferSyncing === true ? 'account' : preferSyncing === false ? 'local' : 'default',
          targetSummary
        };
      }

      // 1. 真正创建缺失的目标文件夹
      const realFolderIdByKey = new Map();
      async function ensureRealPath(rootRole, segs, explicitRootId) {
        const rootEntry = resolveRootEntry(rootRole, explicitRootId);
        const rootId = rootEntry.id;
        let parentId = rootId;
        const prefix = [];
        for (const seg of segs) {
          prefix.push(seg);
          const key = folderKey(rootId, prefix);
          if (realFolderIdByKey.has(key)) {
            parentId = realFolderIdByKey.get(key);
            continue;
          }
          let kids = childFolderIndex.get(parentId);
          let foundId = kids && kids.get(seg);
          if (!foundId) {
            const created = await chrome.bookmarks.create({ parentId, title: seg });
            foundId = String(created.id);
            createdFolderIds.add(foundId);
            if (!kids) {
              kids = new Map();
              childFolderIndex.set(parentId, kids);
            }
            kids.set(seg, foundId);
          }
          realFolderIdByKey.set(key, foundId);
          targetFolderIds.add(foundId);
          parentId = foundId;
        }
        return parentId;
      }

      for (const f of plan.ensureFolders) {
        await ensureRealPath(f.root, f.path, f.rootId);
      }

      // 2. 纯 chrome.bookmarks.move 移动书签（ID 不变，保留所有标签与隐藏状态）
      let moved = 0;
      let skippedUnchanged = 0;
      let failed = 0;
      const movedEntries = [];
      const failedMoveItems = [];
      const realOldParents = new Set();
      const totalSteps = resolvedMoves.length;
      for (let i = 0; i < totalSteps; i++) {
        const item = resolvedMoves[i];
        const destId = item.path.length
          ? await ensureRealPath(item.root, item.path, item.rootId)
          : resolveRootEntry(item.root, item.rootId).id;
        if (item.src.parentId === destId) {
          skippedUnchanged++;
        } else {
          try {
            await chrome.bookmarks.move(item.src.id, { parentId: destId });
            moved++;
            movedEntries.push(item.src);
            if (item.src.parentId) realOldParents.add(item.src.parentId);
          } catch (e) {
            failed++;
            failedMoveItems.push({
              id: item.src.id,
              urlKey: item.src.urlKey,
              root: item.root,
              rootId: item.rootId || '',
              path: item.path
            });
          }
        }
        if (onProgress && (i % 40 === 0 || i === totalSteps - 1)) {
          onProgress({ done: i + 1, total: totalSteps, moved, failed });
        }
      }

      // 仅在实际发生了移动或新建了文件夹时保存一键回滚快照，避免零变动重复执行覆盖上次有效快照
      if (opts.saveRollback !== false && (movedEntries.length > 0 || createdFolderIds.size > 0)) {
        const rollbackPlan = {
          format: REORG_PLAN_FORMAT,
          generatedAt: new Date().toISOString(),
          pruneEmptyFolders: true,
          ensureFolders: [],
          moves: movedEntries.map(src => ({
            id: src.id,
            urlKey: src.urlKey,
            root: src.rootRole,
            rootId: src.rootId,
            path: src.path
          }))
        };
        try {
          await chrome.storage.local.set({
            [LAST_REORG_ROLLBACK_KEY]: {
              createdAt: Date.now(),
              movedCount: moved,
              createdFolderIds: [...createdFolderIds],
              plan: rollbackPlan
            }
          });
        } catch (e) {
          /* 仅影响撤销快照保存，不阻断主流程 */
        }
      }

      // 3. 清理本次移空（及显式指定待清理）且非目标/非受保护的旧文件夹（自底向上）
      let prunedFolders = 0;
      const pruneSeeds = new Set(realOldParents);
      extraPruneFolderIds.forEach(fid => pruneSeeds.add(fid));
      if (plan.pruneEmptyFolders && pruneSeeds.size) {
        const freshTree = await chrome.bookmarks.getTree();
        const freshIndex = indexBookmarkTreeForReorg(freshTree);
        const candidates = new Set();
        pruneSeeds.forEach(pid => {
          let cur = freshIndex.folderMetaById.get(pid);
          while (cur && !freshIndex.protectedFolderIds.has(cur.id)) {
            if (!targetFolderIds.has(cur.id)) candidates.add(cur.id);
            cur = freshIndex.folderMetaById.get(cur.parentId);
          }
        });
        const ordered = [...candidates].sort(
          (a, b) =>
            (freshIndex.folderMetaById.get(b)?.depth || 0) -
            (freshIndex.folderMetaById.get(a)?.depth || 0)
        );
        for (const fid of ordered) {
          try {
            const kids = await chrome.bookmarks.getChildren(fid);
            if (!kids || kids.length === 0) {
              await chrome.bookmarks.remove(fid);
              prunedFolders++;
            }
          } catch (e) {
            /* 忽略并发变更或受保护目录 */
          }
        }
      }

      return {
        dryRun: false,
        totalPlanMoves: plan.moves.length,
        matched: resolvedMoves.length,
        moved,
        unchanged: skippedUnchanged,
        missing,
        failed,
        failedMoves: failedMoveItems,
        newFolders: createdFolderIds.size,
        prunedFolders,
        syncDomain:
          preferSyncing === true ? 'account' : preferSyncing === false ? 'local' : 'default'
      };
    } finally {
      if (!dryRun) reorgInFlight = false;
    }
  }

  async function getLastFolderReorgRollback() {
    try {
      const stored = await chrome.storage.local.get(LAST_REORG_ROLLBACK_KEY);
      const rec = stored && stored[LAST_REORG_ROLLBACK_KEY];
      return rec && rec.plan && rec.plan.format === REORG_PLAN_FORMAT ? rec : null;
    } catch (e) {
      return null;
    }
  }

  async function rollbackLastFolderReorg(onProgress) {
    const rec = await getLastFolderReorgRollback();
    if (!rec) throw new Error('没有可撤销的目录重组记录');
    const createdIds = Array.isArray(rec.createdFolderIds) ? rec.createdFolderIds : [];

    // 纯建夹（无移动书签）的撤销：直接自底向上清理变空的新建文件夹
    if (!rec.plan.moves || rec.plan.moves.length === 0) {
      if (reorgInFlight) {
        throw new Error('已有目录重组任务正在执行，请稍候完成');
      }
      reorgInFlight = true;
      let prunedFolders = 0;
      try {
        const freshTree = await chrome.bookmarks.getTree();
        const freshIndex = indexBookmarkTreeForReorg(freshTree);
        const ordered = createdIds
          .filter(
            fid =>
              freshIndex.folderMetaById.has(String(fid)) &&
              !freshIndex.protectedFolderIds.has(String(fid))
          )
          .sort(
            (a, b) =>
              (freshIndex.folderMetaById.get(String(b))?.depth || 0) -
              (freshIndex.folderMetaById.get(String(a))?.depth || 0)
          );
        for (const fid of ordered) {
          try {
            const kids = await chrome.bookmarks.getChildren(String(fid));
            if (!kids || kids.length === 0) {
              await chrome.bookmarks.remove(String(fid));
              prunedFolders++;
            }
          } catch (e) {
            /* ignore */
          }
        }
      } finally {
        reorgInFlight = false;
      }
      try {
        await chrome.storage.local.remove(LAST_REORG_ROLLBACK_KEY);
      } catch (e) {
        /* ignore */
      }
      return {
        dryRun: false,
        totalPlanMoves: 0,
        matched: 0,
        moved: 0,
        unchanged: 0,
        missing: 0,
        failed: 0,
        failedMoves: [],
        newFolders: 0,
        prunedFolders,
        syncDomain: 'default'
      };
    }

    const result = await applyFolderReorgPlan(rec.plan, {
      dryRun: false,
      saveRollback: false,
      extraPruneFolderIds: createdIds,
      onProgress
    });
    if (result.failed > 0 && Array.isArray(result.failedMoves) && result.failedMoves.length > 0) {
      // 部分恢复失败时保留剩余失败项的快照，允许用户重试撤销
      try {
        await chrome.storage.local.set({
          [LAST_REORG_ROLLBACK_KEY]: {
            createdAt: rec.createdAt || Date.now(),
            movedCount: result.failedMoves.length,
            createdFolderIds: createdIds,
            plan: {
              ...rec.plan,
              moves: result.failedMoves
            }
          }
        });
      } catch (e) {
        /* ignore */
      }
    } else {
      try {
        await chrome.storage.local.remove(LAST_REORG_ROLLBACK_KEY);
      } catch (e) {
        /* ignore */
      }
    }
    return result;
  }

  // ---- storage 版本迁移流水线 (v4) ----
  const STORAGE_VERSION = 4;
  let migrationInFlight = null;

  async function migrateStorage() {
    if (migrationInFlight) return migrationInFlight;
    migrationInFlight = (async () => {
      try {
        const verKey = C.STORAGE_KEYS?.STORAGE_VERSION || 'bmStorageVersion';
        const r = await chrome.storage.local.get([
          verKey,
          FIXED_TAGS_KEY,
          TAG_RULES_KEY,
          'bmDomainGroups',
          LEGACY_DOMAIN_GROUPS_MIGRATED_KEY
        ]);
        const version = Number(r[verKey]) || 0;
        if (version >= STORAGE_VERSION && r[LEGACY_DOMAIN_GROUPS_MIGRATED_KEY]) {
          return { version, migrated: false };
        }

        const updates = { [verKey]: STORAGE_VERSION };

        // v < 3：升级默认固定池并迁入旧域名分组规则（原样保留且闭环）
        if (version < 3 || !r[LEGACY_DOMAIN_GROUPS_MIGRATED_KEY]) {
          const upgradedTags = upgradeDefaultFixedTags(r[FIXED_TAGS_KEY]);
          if (upgradedTags !== r[FIXED_TAGS_KEY]) updates[FIXED_TAGS_KEY] = upgradedTags;
          updates[TAG_RULES_KEY] = normalizeTagRules(r[TAG_RULES_KEY], r.bmDomainGroups);
          updates[LEGACY_DOMAIN_GROUPS_MIGRATED_KEY] = true;
        }

        // v < 4：隐藏双键收敛清洗——必须重新读取最新 live 快照，杜绝覆盖并发写
        if (version < 4) {
          const live = await chrome.storage.local.get([HIDDEN_KEY, HIDDEN_URLS_KEY]);
          const merged = convergeHiddenKeys(live);
          if (merged !== null) {
            updates[HIDDEN_URLS_KEY] = merged;
          }
        }

        await chrome.storage.local.set(updates);
        if (updates[FIXED_TAGS_KEY]) invalidateFixedTags();
        if (updates[TAG_RULES_KEY]) invalidateTagRules();
        if (updates[HIDDEN_URLS_KEY]) {
          hiddenUrlCache = new Set(updates[HIDDEN_URLS_KEY]);
          hiddenStale = true;
          hiddenStaleEpoch++;
        }
        return { version: STORAGE_VERSION, migrated: true };
      } catch (e) {
        /* ignore */
        return { version: 0, error: e };
      } finally {
        migrationInFlight = null;
      }
    })();
    return migrationInFlight;
  }

  // 兼容浏览器/Popup 与 Service Worker 上下文：Chrome MV3 下没有 Node 的 `global`
  globalThis.BM = {
    PUB_SUFFIXES,
    getRegisteredDomain,
    normalizeHost,
    normalizeHttpUrl,
    isHttpUrl,
    normalizeLlmBaseUrl,
    getLlmHostPermission,
    hasLlmHostPermission,
    requestLlmHostPermission,
    sanitizeUrlForAI,
    isWebUiBaseUrl,
    candidateEndpoints,
    urlKey,
    CATEGORY_RULES,
    categorize,
    SENSITIVE_RULES,
    detectSensitive,
    getCategoryNames,
    loadDomainGroups,
    invalidateDomainGroups,
    getDomainGroups,
    matchDomainGroup,
    getAllCategoryNames,
    getCategoryNamesWithDomains,
    TAGS_KEY,
    MAX_TAGS_PER_BOOKMARK,
    MAX_TAG_LEN,
    loadTags,
    invalidateTags,
    getTags,
    unionTagLists,
    normalizeTag,
    FIXED_TAGS_KEY,
    TAG_RULES_KEY,
    LEGACY_DEFAULT_FIXED_TAGS,
    DEFAULT_FIXED_TAGS,
    DOMAIN_TAG_RULES,
    FALLBACK_TAG,
    MAX_FIXED_TAGS,
    loadFixedTags,
    invalidateFixedTags,
    getFixedTags,
    loadTagRules,
    invalidateTagRules,
    getTagRules,
    normalizeTagRules,
    matchCustomTagRules,
    normalizeToPool,
    upgradeDefaultFixedTags,
    loadHiddenIds,
    loadHiddenUrls,
    BOOKMARK_USAGE_KEY,
    loadBookmarkUsage,
    invalidateBookmarkUsage,
    getBookmarkUsage,
    getBookmarkUsageKey,
    recordBookmarkUsage,
    preloadAnalysisConfig,
    ensureHiddenUrls,
    invalidateHiddenIds,
    isHidden,
    toggleHidden,
    setHiddenBulk,
    migrateHiddenUrl,
    routeKeyOf,
    getBookmarkLightMetadata,
    getBookmarkMetadata,
    setTags,
    setTagsBatch,
    mergeTagsBatch,
    addTag,
    removeTag,
    clearTags,
    getTagStats,
    suggestTags,
    inferDomainTags,
    inferHighConfidenceTags,
    NATIVE_SYNC_ENABLED_KEY,
    NATIVE_SYNC_REQUEST_KEY,
    NATIVE_SYNC_COMPLETED_REQUEST_KEY,
    NATIVE_SYNC_ROOT_TITLE,
    isNativeSyncRoot,
    getTagSyncEnabled,
    setTagSyncEnabled,
    migrateTagSyncUrl,
    pushTagsToCloud,
    forceResyncTags,
    pullTagsFromCloud,
    watchTagSync,
    saveSyncedTagConfiguration,
    initializeSyncedTagConfiguration,
    watchTagConfiguration,
    SYNC_STATUS_KEY,
    parseAiCategories,
    aiTag,
    aiTagBatched,
    parseAiTags,
    collectAiTagSamples,
    parseSuggestedTags,
    suggestFixedTags,
    PROVIDERS,
    aiClassify,
    aiClassifyBatched,
    testLLM,
    listModels,
    TRASH_TTL_DAYS,
    TRASH_MAX,
    getTrash,
    addToTrash,
    completeTrashDelete,
    touchTrashDelete,
    restoreTrashItem,
    restoreTrashItems,
    discardTrashItem,
    clearTrash,
    purgeExpiredTrash,
    exportBookmarksJSON,
    importBookmarksJSON,
    exportBookmarksHTML,
    parseNetscapeHtml,
    importBookmarksHTML,
    parseFolderReorgPlan,
    applyFolderReorgPlan,
    getLastFolderReorgRollback,
    rollbackLastFolderReorg,
    checkUrlHealth,
    checkBookmarksHealth,
    isLikelyProxyDomain,
    isPrivateNetworkHost,
    isAuthProtectedSite,
    isAuthRedirectUrl,
    HEALTH_IGNORED_URLS_KEY,
    loadHealthIgnoredUrls,
    invalidateHealthIgnoredUrls,
    addHealthIgnoredUrl,
    removeHealthIgnoredUrl,
    clearHealthIgnoredUrls,
    isHealthIgnoredUrl,
    toPinyinInitials,
    toPinyinKeywords,
    logError,
    migrateStorage,
    convergeHiddenKeys,
    STORAGE_VERSION
  };
})(typeof window !== 'undefined' ? window : globalThis);

/**
 * 统一主题引擎（js/themes.js）与 5 款 Stitch 高定主题包（css/themes.css）回归与性能防线
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
const read = file => readFileSync(join(root, file), 'utf-8').replace(/\r\n/g, '\n');

const themesJs = read('js/themes.js');
const themesCss = read('css/themes.css');
const popupHtml = read('popup.html');
const newtabHtml = read('newtab.html');
const optionsHtml = read('options.html');

function loadThemesEngine() {
  const sandboxGlobal = {};
  const runner = new Function('self', 'globalThis', themesJs);
  runner(sandboxGlobal, sandboxGlobal);
  return sandboxGlobal.BMThemes;
}

function createFakeRoot() {
  const attrs = new Map();
  const props = new Map();
  return {
    attrs,
    props,
    setAttribute: (k, v) => attrs.set(k, String(v)),
    removeAttribute: k => attrs.delete(k),
    getAttribute: k => (attrs.has(k) ? attrs.get(k) : null),
    style: {
      setProperty: (k, v) => props.set(k, String(v)),
      removeProperty: k => props.delete(k)
    }
  };
}

describe('统一主题引擎注册表与运行时行为', () => {
  it('注册全部基础主题与 4 款 Stitch 高定主题（已移除极光雾面与复古终端）', () => {
    const BMThemes = loadThemesEngine();
    expect(BMThemes.DESIGNER_THEME_IDS).toEqual(['cyberpunk', 'swiss', 'pixel', 'linen']);
    for (const id of ['auto', 'light', 'dark', 'custom', ...BMThemes.DESIGNER_THEME_IDS]) {
      const preset = BMThemes.getPreset(id);
      expect(preset.id).toBe(id);
      expect(preset.swatches.length).toBeGreaterThanOrEqual(4);
    }
    expect(BMThemes.normalizeAppearance({ theme: 'aurora' }).theme).toBe('auto');
    expect(BMThemes.normalizeAppearance({ theme: 'phosphor' }).theme).toBe('auto');
  });

  it('三页正确加载 css/themes.css（位于 tokens.css 之后、popup.css 之前）', () => {
    for (const html of [popupHtml, newtabHtml, optionsHtml]) {
      const tokens = html.indexOf('css/tokens.css');
      const themes = html.indexOf('css/themes.css');
      const popup = html.indexOf('css/popup.css');
      expect(tokens).toBeGreaterThan(-1);
      expect(themes).toBeGreaterThan(tokens);
      expect(popup).toBeGreaterThan(themes);
    }
  });

  it('apply 在 newtab / popup / options 上正确处理主题切换、同步开关与精简特效', () => {
    const BMThemes = loadThemesEngine();
    const root = createFakeRoot();

    // 1) 高定主题（赛博夜城）
    BMThemes.apply({ theme: 'cyberpunk', reducedFx: false }, { page: 'newtab', root, skipCache: true });
    expect(root.getAttribute('data-nt-theme')).toBe('cyberpunk');
    expect(root.getAttribute('data-theme-scheme')).toBe('dark');
    expect(root.getAttribute('data-theme-fx')).toBeNull();

    // 2) 开启精简特效（像素冒险）
    BMThemes.apply({ theme: 'pixel', reducedFx: true }, { page: 'newtab', root, skipCache: true });
    expect(root.getAttribute('data-nt-theme')).toBe('pixel');
    expect(root.getAttribute('data-theme-fx')).toBe('reduced');

    // 3) 侧边栏关闭 syncPages 时还原为系统偏好（不写入 data-nt-theme）
    BMThemes.apply(
      { theme: 'cyberpunk', syncPages: false, reducedFx: true },
      { page: 'popup', root, skipCache: true }
    );
    expect(root.getAttribute('data-nt-theme')).toBeNull();
    expect(root.getAttribute('data-theme-fx')).toBeNull();

    // 4) 侧边栏开启 syncPages 时同步应用主题
    BMThemes.apply(
      { theme: 'swiss', syncPages: true },
      { page: 'popup', root, skipCache: true }
    );
    expect(root.getAttribute('data-nt-theme')).toBe('swiss');
    expect(root.getAttribute('data-theme-scheme')).toBe('light');

    // 5) custom 纯色按亮度自动选择深/浅文字对比方案并写入 --bg
    BMThemes.apply({ theme: 'custom', bg: '#fef9c3' }, { page: 'newtab', root, skipCache: true });
    expect(root.getAttribute('data-nt-theme')).toBe('light');
    expect(root.props.get('--bg')).toBe('#fef9c3');

    BMThemes.apply({ theme: 'custom', bg: '#111827' }, { page: 'newtab', root, skipCache: true });
    expect(root.getAttribute('data-nt-theme')).toBe('dark');
    expect(root.props.get('--bg')).toBe('#111827');

    // 6) auto 清除显式主题属性与自定义 --bg
    BMThemes.apply({ theme: 'auto' }, { page: 'newtab', root, skipCache: true });
    expect(root.getAttribute('data-nt-theme')).toBeNull();
    expect(root.props.has('--bg')).toBe(false);
  });

  it('normalizeAppearance 对非法值与越界滑块参数安全兜底', () => {
    const BMThemes = loadThemesEngine();
    const norm = BMThemes.normalizeAppearance({
      theme: 'unknown-theme',
      bg: 'not-a-hex',
      wallpaperDim: 999,
      wallpaperBlur: -5,
      syncPages: false,
      reducedFx: true
    });
    expect(norm.theme).toBe('auto');
    expect(norm.bg).toBe('#0f1117');
    expect(norm.wallpaperDim).toBe(80);
    expect(norm.wallpaperBlur).toBe(0);
    expect(norm.syncPages).toBe(false);
    expect(norm.reducedFx).toBe(true);
  });
});

describe('主题包设计完整性与低开销性能防线 (css/themes.css)', () => {
  it('全部 4 款高定主题均完整定义了色板、背景与键盘选中态，且壁纸主题资源完整轻量', () => {
    for (const id of ['cyberpunk', 'swiss', 'pixel', 'linen']) {
      expect(themesCss).toContain(`:root[data-nt-theme='${id}']`);
      expect(themesCss).toContain(`:root[data-nt-theme='${id}'] body.nt-body::before`);
      expect(themesCss).toContain(`:root[data-nt-theme='${id}'] body.nt-body .nt-card-wrap.kb-active`);
    }
    for (const id of ['cyberpunk', 'swiss', 'pixel', 'linen']) {
      expect(themesCss).toContain(`url('../assets/wallpapers/${id}.webp')`);
      const stat = statSync(join(root, 'assets', 'wallpapers', `${id}.webp`));
      expect(stat.size).toBeGreaterThan(10 * 1024);
      expect(stat.size).toBeLessThan(400 * 1024);
    }
    expect(themesCss).not.toContain("data-nt-theme='aurora'");
    expect(themesCss).not.toContain("data-nt-theme='phosphor'");
  });

  it('严守性能红线：禁止重绘附着、外链图片与裸 px 字号，且动效仅限 GPU 合成层属性并支持降级', () => {
    const cssWithoutComments = themesCss.replace(/\/\*[\s\S]*?\*\//g, '');
    // 禁止滚动重绘元凶
    expect(cssWithoutComments).not.toMatch(/background-attachment\s*:\s*fixed/i);
    // 所有 @keyframes 只能使用 transform / opacity（GPU 合成层），禁止触发布局/重绘的属性
    const keyframeBlocks = [...cssWithoutComments.matchAll(/@keyframes\s+[^{]+\{([\s\S]*?\}\s*)\}/g)];
    expect(keyframeBlocks.length).toBeGreaterThan(0);
    for (const match of keyframeBlocks) {
      const body = match[1];
      expect(body).not.toMatch(
        /\b(width|height|top|left|right|bottom|margin|padding|background-position|box-shadow|filter)\s*:/i
      );
    }
    // 禁止外链图片（全部为纯 CSS 渐变或极小内联 SVG）
    expect(cssWithoutComments).not.toMatch(/url\(\s*['"]?https?:/i);
    // 固定背景层启用 CSS 隔离
    expect(cssWithoutComments).toContain('contain: strict');
    // 严格遵守五档字号阶梯 token，不写裸 px 字号
    expect(cssWithoutComments.match(/font-size:\s*[\d.]+px/g) || []).toEqual([]);
    // 提供精简特效与系统减弱动效彻底停动画降级
    expect(cssWithoutComments).toContain(":root[data-theme-fx='reduced']");
    expect(cssWithoutComments).toContain('animation: none !important');
    // 绝不能覆写宽屏两侧边栏 .nt-rail 的 position: fixed
    expect(cssWithoutComments).not.toMatch(/\.nt-rail\s*\{[^}]*position\s*:/);
  });

  it('options.js 不调用不存在的 BM.esc，确保主题画廊与壁纸事件完整绑定', () => {
    const optionsSource = read('js/options.js');
    expect(optionsSource).not.toContain('BM.esc(');
    expect(optionsSource).toContain('escapeText(preset.name)');
    expect(optionsSource).toContain('#ntWpPickBtn');
  });
});

import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const optionsHtml = readFileSync(join(__dirname, '..', 'options.html'), 'utf-8');
const optionsSource = readFileSync(join(__dirname, '..', 'js', 'options.js'), 'utf-8');
const newtabSource = readFileSync(join(__dirname, '..', 'js', 'newtab.js'), 'utf-8');
const newtabCss = readFileSync(join(__dirname, '..', 'css', 'newtab.css'), 'utf-8');

describe('新标签页接管模式控制 (NewTab Mode Control)', () => {
  it('设置页提供新标签页模式选择与跳转网址输入', () => {
    expect(optionsHtml).toContain('id="setNtMode"');
    expect(optionsHtml).toContain('value="full"');
    expect(optionsHtml).toContain('value="minimal"');
    expect(optionsHtml).toContain('value="disabled"');
    expect(optionsHtml).toContain('id="setNtRedirectUrl"');
  });

  it('设置页脚本正确回填与持久化模式与跳转网址', () => {
    expect(optionsSource).toContain("['full', 'minimal', 'disabled'].includes(raw.mode)");
    expect(optionsSource).toContain('redirectUrl');
    expect(optionsSource).toContain('#setNtMode');
    expect(optionsSource).toContain('#setNtRedirectUrl');
  });

  it('新标签页脚本支持秒级重定向关闭接管与极简模式样式注入', () => {
    expect(newtabSource).toContain("mode === 'disabled'");
    expect(newtabSource).toContain('window.location.replace');
    expect(newtabSource).toContain("classList.toggle('nt-minimal-mode', mode === 'minimal')");
  });

  it('新标签页样式支持极简模式居中展示搜索框', () => {
    expect(newtabCss).toContain('body.nt-minimal-mode #ntTags');
    expect(newtabCss).toContain('body.nt-minimal-mode #ntGrid');
    expect(newtabCss).toContain('display: none !important');
  });

  it('disabled 模式按目标 URL 安全分派 chrome.tabs.update 与 window.location.replace', () => {
    const cleanSource = newtabSource.replace(/\r\n/g, '\n');
    const extractConst = name => {
      const m = cleanSource.match(new RegExp(`const ${name} = [^;]+;`));
      if (!m) throw new Error(`未找到常量 ${name}`);
      return m[0];
    };
    const extractFn = name => {
      const needle = `function ${name}(`;
      const start = cleanSource.indexOf(needle);
      const end = cleanSource.indexOf('\n  }\n', start);
      if (start < 0 || end < 0) throw new Error(`未找到函数 ${name}`);
      return cleanSource.slice(start, end + 4);
    };

    const tabsUpdate = vi.fn().mockResolvedValue({});
    const locReplace = vi.fn();
    const classToggle = vi.fn();
    const runner = new Function(
      'chrome',
      'window',
      'document',
      `
      ${extractConst('NT_DEFAULT_BG')}
      ${extractConst('NT_WIDTHS')}
      ${extractFn('hexLuma')}
      ${extractFn('resolveDisabledRedirectUrl')}
      ${extractFn('applyAppearance')}
      return { resolveDisabledRedirectUrl, applyAppearance };
      `
    );
    const api = runner(
      { tabs: { update: tabsUpdate } },
      {
        BM: {
          normalizeHttpUrl: raw => {
            const parsed = new URL(raw);
            if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('bad protocol');
            return parsed;
          }
        },
        location: { replace: locReplace }
      },
      {
        body: { classList: { toggle: classToggle } },
        documentElement: { style: { setProperty: vi.fn(), removeProperty: vi.fn() }, removeAttribute: vi.fn(), setAttribute: vi.fn() }
      }
    );

    expect(api.applyAppearance({ mode: 'disabled', redirectUrl: '' })).toBe(true);
    expect(tabsUpdate).toHaveBeenLastCalledWith({ url: 'chrome://new-tab-page/' });
    expect(locReplace).not.toHaveBeenCalled();

    tabsUpdate.mockClear();
    expect(api.applyAppearance({ mode: 'disabled', redirectUrl: 'https://example.com/' })).toBe(true);
    expect(locReplace).toHaveBeenCalledWith('https://example.com/');
    expect(tabsUpdate).not.toHaveBeenCalled();

    locReplace.mockClear();
    expect(api.applyAppearance({ mode: 'disabled', redirectUrl: 'javascript:alert(1)' })).toBe(true);
    expect(tabsUpdate).toHaveBeenLastCalledWith({ url: 'chrome://new-tab-page/' });
    expect(locReplace).not.toHaveBeenCalled();
  });
});

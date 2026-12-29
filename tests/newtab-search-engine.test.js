import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(__dirname, '..', 'js', 'newtab-search-engine.js'), 'utf-8').replace(
  /\r\n/g,
  '\n'
);
const newtabHtml = readFileSync(join(__dirname, '..', 'newtab.html'), 'utf-8').replace(
  /\r\n/g,
  '\n'
);

function getFunctionSource(name) {
  const start = source.indexOf(`function ${name}(`);
  const end = source.indexOf('\n  }\n', start);
  if (start < 0 || end < 0) throw new Error(`未找到函数 ${name}`);
  return source.slice(start, end + 4).replace(`function ${name}`, 'function');
}

function createEnterControllerForTest(options) {
  const DOUBLE_ENTER_DELAY_MS = 280;
  const EMPTY_SEARCH_DEDUP_MS = 500;
  const factory = eval(`(${getFunctionSource('createSearchEnterController')})`);
  return factory(options);
}

function makeEnterEvent(overrides = {}) {
  return {
    key: 'Enter',
    isComposing: false,
    keyCode: 13,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    repeat: false,
    preventDefault: vi.fn(),
    stopImmediatePropagation: vi.fn(),
    ...overrides
  };
}

describe('新标签页搜索引擎', () => {
  it('将关键词编码后填入安全的 HTTP(S) 搜索模板', () => {
    const buildSearchUrl = eval(`(${getFunctionSource('buildSearchUrl')})`);

    expect(buildSearchUrl('书签 管家', 'https://www.google.com/search?q=%s')).toBe(
      'https://www.google.com/search?q=%E4%B9%A6%E7%AD%BE%20%E7%AE%A1%E5%AE%B6'
    );
    expect(buildSearchUrl('a&b', 'https://www.baidu.com/s?wd=%s')).toBe(
      'https://www.baidu.com/s?wd=a%26b'
    );
  });

  it('拒绝空关键词、非 HTTP(S) 模板和缺少占位符的模板', () => {
    const buildSearchUrl = eval(`(${getFunctionSource('buildSearchUrl')})`);

    expect(buildSearchUrl('', 'https://www.google.com/search?q=%s')).toBe('');
    expect(buildSearchUrl('test', 'javascript:alert(1)%s')).toBe('');
    expect(buildSearchUrl('test', 'https://www.google.com/search?q=test')).toBe('');
  });

  it('新标签页加载搜索引擎脚本并提供引擎选择器', () => {
    expect(newtabHtml).toContain('id="ntSearchEngine"');
    expect(newtabHtml).toContain('id="ntSearchEnginePicker"');
    expect(newtabHtml).toContain('id="ntSearchEngineLogo"');
    expect(newtabHtml).toContain('<script src="js/newtab-search-engine.js"></script>');
  });

  it('为每个搜索引擎提供当前选中项的 logo 标识', () => {
    expect(source).toMatch(/google: \{\s*label: 'Google',\s*mark: 'G'/);
    expect(source).toMatch(/bing: \{\s*label: 'Bing',\s*mark: 'B'/);
    expect(source).toMatch(/baidu: \{\s*label: '百度',\s*mark: '百'/);
    expect(source).toMatch(/duckduckgo: \{\s*label: 'DuckDuckGo',\s*mark: 'D'/);
    expect(source).toContain('updateEngineLogo(select)');
  });

  it('有匹配书签时：单击回车新标签打开首条书签，双击回车改为新标签使用搜索引擎搜索', () => {
    vi.useFakeTimers();
    try {
      let query = 'github';
      const firstBookmark = { id: 'b1', title: 'GitHub', url: 'https://github.com/' };
      const openBookmark = vi.fn();
      const openWebSearch = vi.fn();
      const ctrl = createEnterControllerForTest({
        doubleEnterDelay: 280,
        getQuery: () => query,
        getFirstBookmark: () => firstBookmark,
        openBookmark,
        openWebSearch
      });

      // 1) 单击回车：等待双击窗口后打开第一个书签，不触发搜索引擎
      const e1 = makeEnterEvent();
      ctrl.handleKeyDown(e1);
      expect(e1.preventDefault).toHaveBeenCalledTimes(1);
      expect(e1.stopImmediatePropagation).toHaveBeenCalledTimes(1);
      expect(openBookmark).not.toHaveBeenCalled();
      expect(openWebSearch).not.toHaveBeenCalled();

      vi.advanceTimersByTime(280);
      expect(openBookmark).toHaveBeenCalledTimes(1);
      expect(openBookmark).toHaveBeenCalledWith(firstBookmark, { background: false });
      expect(openWebSearch).not.toHaveBeenCalled();

      // 2) 双击回车（窗口内按两次）：取消打开书签，立刻使用搜索引擎搜索
      openBookmark.mockClear();
      ctrl.handleKeyDown(makeEnterEvent());
      vi.advanceTimersByTime(120);
      ctrl.handleKeyDown(makeEnterEvent());

      expect(openWebSearch).toHaveBeenCalledTimes(1);
      expect(openWebSearch).toHaveBeenCalledWith('github');
      vi.advanceTimersByTime(500);
      expect(openBookmark).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('无匹配书签时：单击回车直接新标签搜索引擎搜索，短时连按不重复开页', () => {
    let now = 1000;
    const openBookmark = vi.fn();
    const openWebSearch = vi.fn();
    const ctrl = createEnterControllerForTest({
      emptyDedupMs: 500,
      now: () => now,
      getQuery: () => '今天天气',
      getFirstBookmark: () => null,
      openBookmark,
      openWebSearch
    });

    ctrl.handleKeyDown(makeEnterEvent());
    expect(openWebSearch).toHaveBeenCalledTimes(1);
    expect(openWebSearch).toHaveBeenCalledWith('今天天气');
    expect(openBookmark).not.toHaveBeenCalled();

    // 150ms 后习惯性按下第二下回车，去重不重复开第二个搜索页
    now += 150;
    ctrl.handleKeyDown(makeEnterEvent());
    expect(openWebSearch).toHaveBeenCalledTimes(1);

    // 超过去重窗口后允许再次搜索
    now += 600;
    ctrl.handleKeyDown(makeEnterEvent());
    expect(openWebSearch).toHaveBeenCalledTimes(2);
  });

  it('长按回车不误判双击、输入变更取消挂起、Ctrl/⌘+Enter 零延迟直达首条书签', () => {
    vi.useFakeTimers();
    try {
      let query = 'react';
      const firstBookmark = { id: 'b2', title: 'React', url: 'https://react.dev/' };
      const openBookmark = vi.fn();
      const openWebSearch = vi.fn();
      const ctrl = createEnterControllerForTest({
        doubleEnterDelay: 280,
        getQuery: () => query,
        getFirstBookmark: () => firstBookmark,
        openBookmark,
        openWebSearch
      });

      // 长按 repeat 不应触发双击搜索
      ctrl.handleKeyDown(makeEnterEvent());
      ctrl.handleKeyDown(makeEnterEvent({ repeat: true }));
      expect(openWebSearch).not.toHaveBeenCalled();
      vi.advanceTimersByTime(280);
      expect(openBookmark).toHaveBeenCalledTimes(1);

      // 输入法组合回车直接忽略
      openBookmark.mockClear();
      ctrl.handleKeyDown(makeEnterEvent({ isComposing: true }));
      vi.advanceTimersByTime(400);
      expect(openBookmark).not.toHaveBeenCalled();
      expect(openWebSearch).not.toHaveBeenCalled();

      // 等待期间用户继续输入并触发 cancel，取消打开旧书签
      ctrl.handleKeyDown(makeEnterEvent());
      query = 'react router';
      ctrl.cancel();
      vi.advanceTimersByTime(400);
      expect(openBookmark).not.toHaveBeenCalled();

      // Ctrl+Enter 零延迟立即打开首条书签
      ctrl.handleKeyDown(makeEnterEvent({ ctrlKey: true }));
      expect(openBookmark).toHaveBeenCalledTimes(1);
      expect(openBookmark).toHaveBeenCalledWith(firstBookmark, { background: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it('网页搜索通过 chrome.tabs.create 在新标签页打开，不可用时回退 window.open', () => {
    const createMock = vi.fn().mockResolvedValue({});
    const openMock = vi.fn();
    const runner = new Function(
      'chrome',
      'window',
      `return (${getFunctionSource('openUrlInNewTab')});`
    );

    const openWithChrome = runner({ tabs: { create: createMock } }, { open: openMock });
    expect(openWithChrome('https://www.google.com/search?q=test')).toBe(true);
    expect(createMock).toHaveBeenCalledWith({
      url: 'https://www.google.com/search?q=test',
      active: true
    });
    expect(openMock).not.toHaveBeenCalled();

    const openFallback = runner({}, { open: openMock });
    expect(openFallback('https://www.google.com/search?q=fallback')).toBe(true);
    expect(openMock).toHaveBeenCalledWith(
      'https://www.google.com/search?q=fallback',
      '_blank',
      'noopener'
    );
  });
});

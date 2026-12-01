import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const popupSource = readFileSync(join(__dirname, '..', 'js', 'popup.js'), 'utf-8').replace(/\r\n/g, '\n');

describe('轻量中文拼音极速提取与搜索 (Pinyin Fast Search)', () => {
  let BMPinyin;

  beforeEach(async () => {
    globalThis.chrome = {
      storage: {
        local: {
          get: vi.fn().mockResolvedValue({}),
          set: vi.fn().mockResolvedValue({})
        }
      }
    };
    await import('../js/lib.js');
    BMPinyin = globalThis.BMPinyin || globalThis.BM;
  });

  it('能准确提取常用汉字首字母简拼', () => {
    expect(BMPinyin.toPinyinInitials('哔哩哔哩')).toBe('blbl');
    expect(BMPinyin.toPinyinInitials('掘金')).toBe('jj');
    expect(BMPinyin.toPinyinInitials('知乎')).toBe('zh');
    expect(BMPinyin.toPinyinInitials('淘宝网')).toBe('tbw');
    expect(BMPinyin.toPinyinInitials('百度搜索')).toBe('bdss');
    expect(BMPinyin.toPinyinInitials('前端开发文档')).toBe('qdkfwd');
  });

  it('中英数字混合文本能平滑处理', () => {
    expect(BMPinyin.toPinyinInitials('React进阶指南')).toBe('reactjjzn');
    expect(BMPinyin.toPinyinInitials('Vue3源码解析')).toBe('vue3ymjx');
    expect(BMPinyin.toPinyinInitials('GitHub中文社区')).toBe('githubzwsq');
  });

  it('能提取常见核心词全拼', () => {
    const keywords = BMPinyin.toPinyinKeywords('哔哩哔哩动画');
    expect(keywords).toContain('bilibili');
    expect(keywords).toContain('blbldh');

    const juejinKw = BMPinyin.toPinyinKeywords('掘金技术社区');
    expect(juejinKw).toContain('juejin');
    expect(juejinKw).toContain('shequ');
  });

  it('popup 搜索范围在 all / title 下支持拼音首字母匹配，url 范围不误命中标题拼音', () => {
    const start = popupSource.indexOf('function applySearchScope(');
    const end = popupSource.indexOf('\n}\n', start);
    expect(start).toBeGreaterThan(-1);
    const scopeConst = popupSource.match(/const SEARCH_SCOPE_VALUES = \[[^\]]+\];/)[0];
    const fnSource = popupSource.slice(start, end + 2);
    const applySearchScope = new Function(
      'BMPinyin',
      'BM',
      `${scopeConst}\n${fnSource}\nreturn applySearchScope;`
    )(BMPinyin, { toPinyinKeywords: BMPinyin.toPinyinKeywords });

    const item = {
      title: '哔哩哔哩 (゜-゜)つロ 干杯~',
      url: 'https://www.bilibili.com/',
      host: 'www.bilibili.com',
      tags: ['视频']
    };
    const itemWithCached = {
      title: '掘金技术社区',
      url: 'https://juejin.cn/',
      host: 'juejin.cn',
      tags: ['技术'],
      pinyin: BMPinyin.toPinyinKeywords('掘金技术社区').join(' ')
    };

    expect(applySearchScope(item, ['blbl'], 'all')).toBe(true);
    expect(applySearchScope(item, ['blbl'], 'title')).toBe(true);
    expect(applySearchScope(item, ['blbl'], 'url')).toBe(false);
    expect(applySearchScope(itemWithCached, ['jjjssq'], 'title')).toBe(true);
    expect(applySearchScope(itemWithCached, ['juejin'], 'url')).toBe(true);
  });

  it('拼音缓存返回独立副本且覆盖边界汉字与重复查询', () => {
    const sample = ['啊', '芭', '擦', '搭', '蛾', '发', '噶', '哈', '击', '喀', '垃', '妈', '拿', '哦', '趴', '期', '然', '撒', '塌', '挖', '昔', '压', '匝'];
    expect(sample.map(c => BMPinyin.toPinyinInitials(c)).join('')).toBe('abcdefghjklmnopqrstwxyz');

    const first = BMPinyin.toPinyinKeywords('前端开发规范');
    first.push('mutated');
    const second = BMPinyin.toPinyinKeywords('前端开发规范');
    expect(second).not.toContain('mutated');
    expect(second).toContain('qdkfgf');
    expect(second).toContain('qianduan');
  });
});

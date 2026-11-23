import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LAYOUT,
  DEFAULT_PREFERENCES,
  INTERNAL,
  LAYOUT,
  LAYOUT_SIZES,
  LAYOUT_SIZE_KEYS,
  PREFERENCES,
  REPOSITORY,
  WORKSPACE,
  clampSize,
  normalizeWith,
  parsePatch,
  repoKey,
} from '../src/index.js';

/*
 * 設定の定義（docs/08-refactor-plan.md 4.9）。項目の型・既定値・上下限・更新の検査は、定義 1 つから導く。
 */
describe('項目の定義から導くもの', () => {
  it('既定値は定義から作られ、正規化しても変わらない', () => {
    expect(normalizeWith(PREFERENCES, undefined)).toEqual(DEFAULT_PREFERENCES);
    expect(normalizeWith(PREFERENCES, DEFAULT_PREFERENCES)).toEqual(DEFAULT_PREFERENCES);
    expect(normalizeWith(LAYOUT, DEFAULT_LAYOUT)).toEqual(DEFAULT_LAYOUT);
  });

  it('5 つの区分は項目の名前が重ならない（平たい形から名前だけで振り分けられる）', () => {
    const all = [PREFERENCES, LAYOUT, WORKSPACE, REPOSITORY, INTERNAL].flatMap((fields) => Object.keys(fields));
    expect(new Set(all).size).toBe(all.length);
  });

  it('不正な値は既定値、範囲の外は端へ丸める。知らない項目は捨てる', () => {
    const p = normalizeWith(PREFERENCES, { theme: 'rainbow', diffContextLines: 99, logPageSize: 1, noRenames: 'yes', extra: 1 });
    expect(p.theme).toBe('phoenix-light');
    expect(p.diffContextLines).toBe(20);
    expect(p.logPageSize).toBe(20);
    expect(p.noRenames).toBe(false);
    expect('extra' in p).toBe(false);
  });

  it('文字列の項目は、空・長すぎる・制御文字入りを null にする', () => {
    const gitPath = (raw: unknown) => normalizeWith(PREFERENCES, { gitPath: raw }).gitPath;
    expect(gitPath('C:/Git/git.exe')).toBe('C:/Git/git.exe');
    expect(gitPath('')).toBeNull();
    expect(gitPath('a\nb')).toBeNull();
    expect(gitPath('x'.repeat(5000))).toBeNull();
    expect(gitPath(42)).toBeNull();
  });
});

describe('更新の要求の検査（項目単位）', () => {
  it('載っている項目だけを返す（載っていない項目を既定値で埋めない）', () => {
    expect(parsePatch(PREFERENCES, { noRenames: true })).toEqual({ ok: true, patch: { noRenames: true } });
    expect(parsePatch(PREFERENCES, {})).toEqual({ ok: true, patch: {} });
  });

  it('範囲の外の数は端へ丸めて受け付ける', () => {
    expect(parsePatch(PREFERENCES, { diffContextLines: 99 })).toEqual({ ok: true, patch: { diffContextLines: 20 } });
    expect(parsePatch(LAYOUT, { stagedHeight: 1 })).toEqual({ ok: true, patch: { stagedHeight: 80 } });
  });

  it('知らない項目・型の合わない値は、どれかを黙って捨てずに断る', () => {
    expect(parsePatch(PREFERENCES, { nope: 1 })).toEqual({ ok: false, key: 'nope', reason: 'unknown-key' });
    expect(parsePatch(PREFERENCES, { theme: 'rainbow' })).toEqual({ ok: false, key: 'theme', reason: 'invalid-value' });
    expect(parsePatch(PREFERENCES, { noRenames: 'yes' })).toEqual({ ok: false, key: 'noRenames', reason: 'invalid-value' });
    expect(parsePatch(PREFERENCES, 'nope')).toMatchObject({ ok: false });
    // 継承した名前（toString など）を項目と取り違えない
    expect(parsePatch(PREFERENCES, { toString: 1 })).toEqual({ ok: false, key: 'toString', reason: 'unknown-key' });
  });

  it('null を取れる項目は null で消せる', () => {
    expect(parsePatch(PREFERENCES, { gitPath: null })).toEqual({ ok: true, patch: { gitPath: null } });
    expect(parsePatch(LAYOUT, { centerRatio: null })).toEqual({ ok: true, patch: { centerRatio: null } });
  });
});

describe('寸法の表', () => {
  it('すべての寸法が、既定値を範囲の中に持つ', () => {
    for (const key of LAYOUT_SIZE_KEYS) {
      const spec = LAYOUT_SIZES[key];
      expect(spec.min, key).toBeLessThanOrEqual(spec.default);
      expect(spec.default, key).toBeLessThanOrEqual(spec.max);
      expect(DEFAULT_LAYOUT[key], key).toBe(spec.default);
    }
  });

  it('clampSize は表の範囲に収め、整数に丸める。数でなければ既定値', () => {
    expect(clampSize('stagedHeight', 5)).toBe(80);
    expect(clampSize('stagedHeight', 99999)).toBe(4000);
    expect(clampSize('stagedHeight', 300.6)).toBe(301);
    expect(clampSize('stagedHeight', Number.NaN)).toBe(180);
    expect(clampSize('stagedHeight', 'tall')).toBe(180);
  });
});

describe('リポジトリ別の値の鍵', () => {
  it('区切り・大文字小文字・末尾の区切りの違いを吸収する', () => {
    const BS = String.fromCharCode(92);
    expect(repoKey('C:' + BS + 'Work' + BS + 'Repo')).toBe('c:/work/repo');
    expect(repoKey('c:/work/repo/')).toBe('c:/work/repo');
    expect(repoKey('C:/Work/Repo//')).toBe('c:/work/repo');
    expect(repoKey('/home/me/repo')).toBe('/home/me/repo');
  });
});

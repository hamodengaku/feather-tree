import { describe, expect, it } from 'vitest';
import type { DiffLineKindDto } from '@feathertree/ipc';
import { changeLabel, changeStatusClass } from '../src/lib/changeFile.js';
import { hunkHeaderText, isChangeLine } from '../src/lib/diffView.js';

describe('changeStatusClass', () => {
  it('状態文字の 1 文字目だけで色を決める（スコア付き・小文字も同じ）', () => {
    expect(changeStatusClass('A')).toBe('added');
    expect(changeStatusClass('D')).toBe('removed');
    expect(changeStatusClass('R100')).toBe('moved');
    expect(changeStatusClass('C75')).toBe('moved');
    expect(changeStatusClass('r')).toBe('moved');
    expect(changeStatusClass('M')).toBe('modified');
    expect(changeStatusClass('T')).toBe('modified');
    expect(changeStatusClass('')).toBe('modified');
  });
});

describe('changeLabel', () => {
  it('元のパスがあれば矢印でつなぐ', () => {
    expect(changeLabel({ status: 'M', path: 'a.txt', origPath: null })).toBe('a.txt');
    expect(changeLabel({ status: 'R100', path: 'b.txt', origPath: 'a.txt' })).toBe('a.txt → b.txt');
  });
});

describe('hunkHeaderText / isChangeLine', () => {
  it('見出しは行番号だけで組み立てる', () => {
    expect(
      hunkHeaderText({ header: '@@ -3,4 +5,6 @@ fn', oldStart: 3, oldLines: 4, newStart: 5, newLines: 6, lines: [] }),
    ).toBe('@@ -3,4 +5,6 @@');
  });

  it('単独で操作できるのは追加と削除の行だけ', () => {
    const kinds: DiffLineKindDto[] = ['context', 'added', 'removed', 'no-newline'];
    expect(kinds.map((kind) => isChangeLine({ kind, text: '', oldLineNo: null, newLineNo: null }))).toEqual([
      false,
      true,
      true,
      false,
    ]);
  });
});

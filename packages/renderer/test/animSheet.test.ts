import { describe, expect, it } from 'vitest';
import type { UnityAnimDto } from '@feathertree/ipc';
import { frameOf, formatSeconds, keyGlyph, sheetDuration, sheetRows, tickStep, visibleKeys } from '../src/lib/animSheet.js';

/* ドープシートの組み立て（lib/animSheet.ts。決定 32 の 2026-11-26 追記）。 */

const anim: UnityAnimDto = {
  summary: {
    length: { before: '1', after: '1.5' },
    sampleRate: { before: '30', after: '30' },
    loop: { before: '1', after: '1' },
  },
  curves: [
    { id: 'event', kind: 'event', path: '', attribute: '', mark: 'same', times: [0.5], marks: 's' },
    { id: 'a', kind: 'position', path: 'Root', attribute: '', mark: 'changed', times: [0, 1], marks: 'sc' },
    { id: 'b', kind: 'float', path: 'Root', attribute: 'm_IsActive', mark: 'same', times: [0], marks: 's' },
    { id: 'c', kind: 'scale', path: 'Root/Tail', attribute: '', mark: 'added', times: [0, 2], marks: 'aa' },
  ],
};

describe('行の並び', () => {
  it('イベント → パスの見出し → その下のカーブ', () => {
    const rows = sheetRows(anim, new Set());
    expect(rows.map((r) => (r.kind === 'group' ? 'G:' + r.label : r.label))).toEqual([
      'イベント',
      'G:Root',
      'Position',
      'm_IsActive',
      'G:Root/Tail',
      'Scale',
    ]);
  });

  it('畳んだパスはカーブを出さず、変更の有無と「全部追加」を見出しに残す', () => {
    const rows = sheetRows(anim, new Set(['Root', 'Root/Tail']));
    expect(rows).toHaveLength(3);
    expect(rows[1]).toMatchObject({ kind: 'group', collapsed: true, changed: true, mark: 'changed' });
    expect(rows[2]).toMatchObject({ kind: 'group', mark: 'added' });
  });
});

describe('換算', () => {
  it('時間軸はクリップの長さと最後のキーの大きい方', () => {
    expect(sheetDuration(anim)).toBe(2);
  });

  it('見えている範囲のキーだけ（null は描かない）', () => {
    expect(visibleKeys([0, 0.5, 1, 1.5, 2], 0.6, 1.5)).toEqual([2, 3]);
    expect(visibleKeys([0, null, 1], -Infinity, Infinity)).toEqual([0, 2]);
    expect(visibleKeys([], 0, 1)).toEqual([]);
  });

  it('目盛りはだいたい 80px ごとのきりのよい値で、浮動小数のぶれを出さない', () => {
    expect(tickStep(240)).toBe(0.5);
    expect(tickStep(4000)).toBe(0.02);
    expect(formatSeconds(0.1 + 0.2)).toBe('0.3');
  });

  it('フレーム番号はサンプルレートから。読めなければ null', () => {
    expect(frameOf('0.25', '30')).toBe(8);
    expect(frameOf('0.25', null)).toBeNull();
  });

  it('記号は種別と印で決まる（削除は中抜き）', () => {
    expect(keyGlyph('position', 'changed')).toBe('◆');
    expect(keyGlyph('position', 'removed')).toBe('◇');
    expect(keyGlyph('event', 'same')).toBe('▾');
    expect(keyGlyph('pptr', 'removed')).toBe('□');
  });
});

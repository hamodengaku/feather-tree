import { describe, expect, it } from 'vitest';
import {
  formatClock,
  formatCount,
  formatDateTime,
  formatDateTimeWithSeconds,
  formatDuration,
  formatShortDate,
} from '../src/lib/format.js';

/*
 * 表示の関数（lib/format.ts）。
 *
 * どの関数もローカル時刻で出すので、期待値は「ローカル時刻の部品から作った Date」で組み立てる
 * （new Date(年, 月, 日, 時, 分, 秒)）。こうすると、テストを回す機械のタイムゾーンに依らない。
 * ISO 文字列で受ける経路は、同じ瞬間を toISOString() で文字列にして渡して確かめる。
 */

const local = (y: number, mo: number, d: number, h: number, mi: number, s: number): Date =>
  new Date(y, mo - 1, d, h, mi, s);

describe('formatClock', () => {
  it('ローカル時刻の HH:MM:SS を 0 詰めで出す', () => {
    const at = local(2026, 3, 4, 5, 6, 7);
    expect(formatClock(at.getTime())).toBe('05:06:07');
  });

  it('ISO 文字列も epoch ms も同じ結果になる（ISO を切り出して UTC のまま出さない）', () => {
    const at = local(2026, 11, 23, 23, 59, 58);
    expect(formatClock(at.toISOString())).toBe('23:59:58');
    expect(formatClock(at.getTime())).toBe('23:59:58');
  });
});

describe('formatDateTime', () => {
  it('YYYY-MM-DD HH:MM（秒は出さない）', () => {
    const at = local(2026, 1, 2, 3, 4, 59);
    expect(formatDateTime(at.toISOString())).toBe('2026-01-02 03:04');
    expect(formatDateTime(at)).toBe('2026-01-02 03:04');
    expect(formatDateTime(at.getTime())).toBe('2026-01-02 03:04');
  });

  it('読めない日時は入力をそのまま返す', () => {
    expect(formatDateTime('not a date')).toBe('not a date');
  });
});

describe('formatDateTimeWithSeconds', () => {
  it('YYYY-MM-DD HH:MM:SS', () => {
    const at = local(2026, 12, 31, 23, 5, 9);
    expect(formatDateTimeWithSeconds(at.toISOString())).toBe('2026-12-31 23:05:09');
  });

  it('読めない日時は入力をそのまま返す', () => {
    expect(formatDateTimeWithSeconds('')).toBe('');
    expect(formatDateTimeWithSeconds('broken')).toBe('broken');
  });
});

describe('formatShortDate', () => {
  const now = local(2026, 6, 15, 12, 0, 0);

  it('今年なら年を省いて MM-DD HH:MM', () => {
    expect(formatShortDate(local(2026, 2, 3, 4, 5, 6).toISOString(), now)).toBe('02-03 04:05');
  });

  it('違う年なら YYYY-MM-DD HH:MM', () => {
    expect(formatShortDate(local(2025, 12, 31, 23, 59, 0).toISOString(), now)).toBe('2025-12-31 23:59');
  });

  it('読めない日時は空文字', () => {
    expect(formatShortDate('broken', now)).toBe('');
  });
});

describe('formatDuration / formatCount', () => {
  it('所要時間の 3 段階', () => {
    expect(formatDuration(12_000)).toBe('12秒');
    expect(formatDuration(184_000)).toBe('3分04秒');
    expect(formatDuration(3_720_000)).toBe('1時間02分');
    expect(formatDuration(-5)).toBe('0秒');
  });

  it('3 桁区切り', () => {
    expect(formatCount(999)).toBe('999');
    expect(formatCount(1234567)).toBe('1,234,567');
  });
});

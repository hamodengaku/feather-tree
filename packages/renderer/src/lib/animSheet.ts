/*
 * `.anim` のドープシートの組み立て（決定 32 の 2026-11-26 追記）。描画は UnityAnimPane.svelte。
 *
 * 純関数だけを置く（画面なしでテストできるように）。
 *   - 行の並び: パスの見出し → その下のカーブ（畳んだパスはカーブを出さない）。イベントは先頭の 1 行
 *   - 印の記号: 色だけに頼らない（追加・削除・変更・同じを記号でも見分ける）
 *   - 見えている時刻の範囲のキーだけを描く（1 行に数千キーあっても DOM を増やさない）
 */

import type { UnityAnimCurveDto, UnityAnimDto, UnityAnimMarkDto } from '@feathertree/ipc';

export type SheetRow =
  | {
      readonly kind: 'group';
      readonly path: string;
      readonly label: string;
      readonly collapsed: boolean;
      /** 下のカーブのどれかが変わっているか（畳んでいても印を出す）。 */
      readonly changed: boolean;
      /** 下のカーブがすべて追加（または削除）なら、その印。 */
      readonly mark: UnityAnimMarkDto;
    }
  | {
      readonly kind: 'curve';
      readonly curve: UnityAnimCurveDto;
      readonly label: string;
    };

/** 行の並びを作る。`collapsed` は畳んでいるパスの集合。 */
export function sheetRows(anim: UnityAnimDto, collapsed: ReadonlySet<string>): readonly SheetRow[] {
  const out: SheetRow[] = [];
  let i = 0;
  const curves = anim.curves;
  while (i < curves.length) {
    const curve = curves[i];
    if (curve === undefined) break;
    if (curve.kind === 'event') {
      out.push({ kind: 'curve', curve, label: 'イベント' });
      i += 1;
      continue;
    }
    // 同じパスのカーブは並んで来る（main がパス → 種別の順に並べている）
    const path = curve.path;
    const group: UnityAnimCurveDto[] = [];
    while (i < curves.length && curves[i]?.path === path && curves[i]?.kind !== 'event') {
      const c = curves[i];
      if (c !== undefined) group.push(c);
      i += 1;
    }
    const isCollapsed = collapsed.has(path);
    out.push({
      kind: 'group',
      path,
      label: path === '' ? '（ルート）' : path,
      collapsed: isCollapsed,
      changed: group.some((c) => c.mark !== 'same'),
      mark: groupMark(group),
    });
    if (!isCollapsed) {
      for (const c of group) out.push({ kind: 'curve', curve: c, label: curveLabel(c) });
    }
  }
  return out;
}

function groupMark(group: readonly UnityAnimCurveDto[]): UnityAnimMarkDto {
  if (group.length > 0 && group.every((c) => c.mark === 'added')) return 'added';
  if (group.length > 0 && group.every((c) => c.mark === 'removed')) return 'removed';
  return group.some((c) => c.mark !== 'same') ? 'changed' : 'same';
}

/** カーブの行の名前。位置・回転・拡縮は種別名、それ以外は attribute。 */
export function curveLabel(curve: UnityAnimCurveDto): string {
  switch (curve.kind) {
    case 'position':
      return 'Position';
    case 'rotation':
      return 'Rotation';
    case 'euler':
      return 'Rotation (Euler)';
    case 'scale':
      return 'Scale';
    case 'event':
      return 'イベント';
    case 'float':
    case 'pptr':
      return curve.attribute === '' ? '(属性なし)' : curve.attribute;
  }
}

/** キーの印の 1 文字（`marks` の中身）を名前にする。 */
export function keyMark(ch: string | undefined): UnityAnimMarkDto {
  switch (ch) {
    case 'c':
      return 'changed';
    case 'a':
      return 'added';
    case 'r':
      return 'removed';
    default:
      return 'same';
  }
}

/**
 * キーの記号。イベントは ▾、参照（スプライトなど）は ■、それ以外は ◆。削除されたキーは中抜き。
 * 色だけに頼らない（色覚に依存しない読み方を残す）。
 */
export function keyGlyph(kind: UnityAnimCurveDto['kind'], mark: UnityAnimMarkDto): string {
  const removed = mark === 'removed';
  if (kind === 'event') return removed ? '▿' : '▾';
  if (kind === 'pptr') return removed ? '□' : '■';
  return removed ? '◇' : '◆';
}

export function markLabel(mark: UnityAnimMarkDto): string {
  switch (mark) {
    case 'changed':
      return '変更';
    case 'added':
      return '追加';
    case 'removed':
      return '削除';
    case 'same':
      return '同じ';
  }
}

/**
 * 時間軸の長さ（秒）。クリップの長さ（新旧の大きい方）と、最後のキーの時刻の大きい方。
 * どれも無ければ 1 秒。
 */
export function sheetDuration(anim: UnityAnimDto): number {
  let max = 0;
  for (const v of [anim.summary.length.before, anim.summary.length.after]) {
    const n = v === null ? Number.NaN : Number.parseFloat(v);
    if (Number.isFinite(n)) max = Math.max(max, n);
  }
  for (const curve of anim.curves) {
    for (const t of curve.times) if (t !== null) max = Math.max(max, t);
  }
  return max > 0 ? max : 1;
}

/**
 * 見えている時刻の範囲 `[from, to]` に入るキーの添字。時刻は昇順に並んでいる前提で、二分探索で端を探す
 * （1 行に数千キーあっても、描くのは画面に入る分だけにする）。時刻を読めないキー（null）は描かない。
 */
export function visibleKeys(times: readonly (number | null)[], from: number, to: number): readonly number[] {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const t = times[mid];
    if (t !== null && t !== undefined && t < from) lo = mid + 1;
    else hi = mid;
  }
  const out: number[] = [];
  for (let i = lo; i < times.length; i += 1) {
    const t = times[i];
    if (t === null || t === undefined) continue;
    if (t > to) break;
    out.push(i);
  }
  return out;
}

/** 目盛りの間隔（秒）。だいたい 80px ごとに 1 本になる、きりのよい値。 */
export function tickStep(pxPerSecond: number): number {
  const target = 80 / pxPerSecond;
  const steps = [0.01, 0.02, 0.05, 0.1, 0.2, 0.25, 0.5, 1, 2, 5, 10, 20, 30, 60];
  return steps.find((s) => s >= target) ?? 60;
}

/** 目盛りの文字。浮動小数のぶれ（0.30000000000000004）を出さない。 */
export function formatSeconds(seconds: number): string {
  return String(Number(seconds.toFixed(3)));
}

/** 時刻をフレーム番号にする（サンプルレートが読めなければ null）。 */
export function frameOf(time: string, sampleRate: string | null): number | null {
  const t = Number.parseFloat(time);
  const rate = sampleRate === null ? Number.NaN : Number.parseFloat(sampleRate);
  if (!Number.isFinite(t) || !Number.isFinite(rate) || rate <= 0) return null;
  return Math.round(t * rate);
}

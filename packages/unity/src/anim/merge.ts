/*
 * `.anim` の新旧を突き合わせる（決定 32 の 2026-11-26 追記）。
 *
 * **キーの対応づけは時刻だけで行う。** 同じ時刻のキーは「同じ／値が変わった」、片側にしか無いキーは
 * 「追加／削除」。時刻だけ動いたキーを「移動」と推定することはしない（削除＋追加として出す）。
 * 時刻は、まず書かれているとおりの文字列で比べ、違うときだけ数値で比べる
 * （`0.33333334` と `0.3333333` のような、浮動小数の書き方のぶれで別のキーにしないため）。
 *
 * 「同じ」かどうかは**キーが占める行の生テキスト**で決める（value・接線・重みのどれが変わっても「変わった」）。
 */

import type { UnityFile } from '../model/types.js';
import { lineEnd, lineStart } from '../parse/lexer.js';
import { type AnimClip, type AnimCurve, type AnimCurveKind, type AnimKey, ANIM_KIND_ORDER } from './clip.js';

export type AnimMark = 'same' | 'changed' | 'added' | 'removed';

export interface MergedKey {
  /** 表示と並べ替えに使う時刻（新側があれば新側）。 */
  readonly time: number;
  readonly timeText: string;
  readonly mark: AnimMark;
  readonly old: AnimKey | null;
  readonly new: AnimKey | null;
}

export interface MergedCurve {
  readonly id: string;
  readonly kind: AnimCurveKind;
  readonly path: string;
  readonly attribute: string;
  readonly classId: string;
  readonly mark: AnimMark;
  readonly keys: readonly MergedKey[];
}

export interface ClipSide {
  readonly file: UnityFile;
  readonly clip: AnimClip;
}

/** 見出しに出す値の対。片側に無ければ null。 */
export interface ClipValuePair {
  readonly before: string | null;
  readonly after: string | null;
}

export interface ClipSummary {
  /** 長さ（秒）。`m_StopTime - m_StartTime`。 */
  readonly length: ClipValuePair;
  readonly sampleRate: ClipValuePair;
  /** ループ（`m_LoopTime`。`1` / `0`）。 */
  readonly loop: ClipValuePair;
}

export interface MergedClip {
  readonly summary: ClipSummary;
  /** ドープシートの行。パス → 種別 → 属性の順に並ぶ（イベントは先頭）。 */
  readonly curves: readonly MergedCurve[];
  /** エディタ用の複製。一覧には出さない（`companionKeys` だけが使う）。 */
  readonly editorCurves: readonly MergedCurve[];
}

/** 新旧を突き合わせる。片側が null なら（新規・削除されたファイル）、全キーが追加／削除になる。 */
export function mergeClips(oldSide: ClipSide | null, newSide: ClipSide | null): MergedClip {
  return {
    summary: summarize(oldSide?.clip ?? null, newSide?.clip ?? null),
    curves: sortCurves(mergeCurves(oldSide, newSide, (c) => c.curves)),
    editorCurves: mergeCurves(oldSide, newSide, (c) => c.editorCurves),
  };
}

function mergeCurves(
  oldSide: ClipSide | null,
  newSide: ClipSide | null,
  pick: (clip: AnimClip) => readonly AnimCurve[],
): MergedCurve[] {
  const oldCurves = oldSide === null ? [] : pick(oldSide.clip);
  const newCurves = newSide === null ? [] : pick(newSide.clip);
  const oldById = new Map(oldCurves.map((c) => [c.id, c] as const));
  const newIds = new Set(newCurves.map((c) => c.id));

  const out: MergedCurve[] = [];
  for (const curve of newCurves) {
    out.push(mergeCurve(curve, oldSide?.file ?? null, oldById.get(curve.id) ?? null, newSide?.file ?? null, curve));
  }
  for (const curve of oldCurves) {
    if (!newIds.has(curve.id)) out.push(mergeCurve(curve, oldSide?.file ?? null, curve, null, null));
  }
  return out;
}

/** `shape` は種別・パスなどを写す側（新側があれば新側）。 */
function mergeCurve(
  shape: AnimCurve,
  oldFile: UnityFile | null,
  oldCurve: AnimCurve | null,
  newFile: UnityFile | null,
  newCurve: AnimCurve | null,
): MergedCurve {
  const keys = mergeKeys(oldFile, oldCurve?.keys ?? [], newFile, newCurve?.keys ?? []);

  let mark: AnimMark;
  if (oldCurve === null) mark = 'added';
  else if (newCurve === null) mark = 'removed';
  else if (keys.some((k) => k.mark !== 'same')) mark = 'changed';
  // キーは同じでも、カーブの他の欄（m_PreInfinity など）が変わっていれば変更として印を出す
  else if (oldFile !== null && newFile !== null && rangeText(oldFile, oldCurve.startLine, oldCurve.endLine) !== rangeText(newFile, newCurve.startLine, newCurve.endLine)) mark = 'changed';
  else mark = 'same';

  return { id: shape.id, kind: shape.kind, path: shape.path, attribute: shape.attribute, classId: shape.classId, mark, keys };
}

/** 時刻で並んだ 2 列を、時刻が等しいものどうしで組にしながら 1 列にする。 */
function mergeKeys(
  oldFile: UnityFile | null,
  oldKeys: readonly AnimKey[],
  newFile: UnityFile | null,
  newKeys: readonly AnimKey[],
): MergedKey[] {
  const out: MergedKey[] = [];
  let i = 0;
  let j = 0;
  while (i < oldKeys.length || j < newKeys.length) {
    const a = oldKeys[i];
    const b = newKeys[j];
    if (a !== undefined && b !== undefined && sameTime(a, b)) {
      const same =
        oldFile !== null && newFile !== null && rangeText(oldFile, a.startLine, a.endLine) === rangeText(newFile, b.startLine, b.endLine);
      out.push({ time: b.time, timeText: b.timeText, mark: same ? 'same' : 'changed', old: a, new: b });
      i += 1;
      j += 1;
    } else if (b === undefined || (a !== undefined && before(a, b))) {
      if (a === undefined) break;
      out.push({ time: a.time, timeText: a.timeText, mark: 'removed', old: a, new: null });
      i += 1;
    } else {
      out.push({ time: b.time, timeText: b.timeText, mark: 'added', old: null, new: b });
      j += 1;
    }
  }
  return out;
}

/** 書かれているとおりの文字列が同じか、数値として等しいか。 */
export function sameTime(a: { time: number; timeText: string }, b: { time: number; timeText: string }): boolean {
  if (a.timeText === b.timeText) return true;
  return !Number.isNaN(a.time) && a.time === b.time;
}

/** a が b より前か（NaN は後ろ。どちらも NaN なら文字列で）。 */
function before(a: AnimKey, b: AnimKey): boolean {
  const an = Number.isNaN(a.time);
  const bn = Number.isNaN(b.time);
  if (an && bn) return a.timeText < b.timeText;
  if (an !== bn) return bn;
  return a.time < b.time;
}

function sortCurves(curves: MergedCurve[]): MergedCurve[] {
  return curves
    .map((curve, index) => ({ curve, index }))
    .sort((x, y) => {
      const a = x.curve;
      const b = y.curve;
      if (a.kind === 'event' || b.kind === 'event') return a.kind === b.kind ? 0 : a.kind === 'event' ? -1 : 1;
      if (a.path !== b.path) return a.path < b.path ? -1 : 1;
      const k = ANIM_KIND_ORDER.indexOf(a.kind) - ANIM_KIND_ORDER.indexOf(b.kind);
      if (k !== 0) return k;
      if (a.attribute !== b.attribute) return a.attribute < b.attribute ? -1 : 1;
      return x.index - y.index;
    })
    .map((entry) => entry.curve);
}

/* ------------------------------------------------------------------ エディタ用の複製 */

/**
 * そのキーと一緒にステージする、エディタ用カーブのキー（同じパス・同じ時刻）。
 *
 * 本体のカーブだけを index に入れると、`m_EditorCurves` の古い値と食い違ったまま入る。
 * Unity がそれを読み込み時に作り直すかは確かめていないので、**両方を一緒に入れる**側に倒す
 * （押す前に件数を見せる。決定 32 の 2026-11-26 追記）。
 */
export function companionKeys(clip: MergedClip, curve: MergedCurve, key: MergedKey): readonly MergedKey[] {
  const match = editorMatcher(curve);
  if (match === null) return [];
  const out: MergedKey[] = [];
  for (const editor of clip.editorCurves) {
    if (editor.path !== curve.path || !match(editor)) continue;
    for (const k of editor.keys) {
      if (sameTime(k, key)) out.push(k);
    }
  }
  return out;
}

function editorMatcher(curve: MergedCurve): ((editor: MergedCurve) => boolean) | null {
  switch (curve.kind) {
    case 'position':
      return (e) => e.attribute.startsWith('m_LocalPosition.');
    case 'rotation':
      return (e) => e.attribute.startsWith('m_LocalRotation.');
    case 'scale':
      return (e) => e.attribute.startsWith('m_LocalScale.');
    case 'euler':
      return (e) => e.attribute.startsWith('localEulerAngles');
    case 'float':
      return (e) => e.attribute === curve.attribute && e.classId === curve.classId;
    case 'pptr':
    case 'event':
      return null;
  }
}

/* ------------------------------------------------------------------ 見出し */

function summarize(oldClip: AnimClip | null, newClip: AnimClip | null): ClipSummary {
  return {
    length: { before: lengthOf(oldClip), after: lengthOf(newClip) },
    sampleRate: { before: oldClip?.sampleRate ?? null, after: newClip?.sampleRate ?? null },
    loop: { before: oldClip?.loopTime ?? null, after: newClip?.loopTime ?? null },
  };
}

function lengthOf(clip: AnimClip | null): string | null {
  if (clip === null || clip.stopTime === null) return null;
  const stop = Number.parseFloat(clip.stopTime);
  const start = clip.startTime === null ? 0 : Number.parseFloat(clip.startTime);
  if (!Number.isFinite(stop) || !Number.isFinite(start)) return null;
  return String(Number((stop - start).toFixed(3)));
}

/* ------------------------------------------------------------------ 小物 */

/** 行の範囲の生テキスト（比較用）。 */
export function rangeText(file: UnityFile, startLine: number, endLine: number): string {
  if (startLine < 1 || endLine < startLine) return '';
  return file.text.slice(lineStart(file, startLine), lineEnd(file, endLine));
}

/** 行の範囲を行番号の並びにする（ステージの座標の素）。 */
export function linesOfRange(startLine: number, endLine: number): readonly number[] {
  const out: number[] = [];
  for (let i = startLine; i <= endLine; i += 1) out.push(i);
  return out;
}

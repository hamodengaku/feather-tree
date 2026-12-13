/*
 * `.anim`（AnimationClip。`--- !u!74`）を読む（決定 32 の 2026-11-26 追記）。
 *
 * Prefab と違い、`.anim` の中身は GameObject の木ではなく「パス × プロパティ」ごとのカーブで、
 * カーブの中にキーフレームが時刻順に並ぶ。ここではそれを**キーの時刻と行の範囲だけ**の形にする。
 *
 * **本体を丸ごとオブジェクトにしない。** ベイクしたモーションは 1 ドキュメントに数十万キーが入るので、
 * `documentBody` で全部を組むとヒープが元の数倍になる。最上位のキーを行で拾い、
 * カーブ（シーケンスの要素）を 1 つずつ `parseSequenceItem` で開いて、時刻と行番号だけを抜いて捨てる。
 * キー 1 つの中身（value・接線）が要るのは利用者が選んだときだけで、そのときに開き直す（`keyRows.ts`）。
 *
 * 壊れた入力でも例外を投げず、読めたところまでを返す（`parse/document.ts` と同じ約束）。
 */

import type { UnityDocument, UnityFile, UnityValue } from '../model/types.js';
import { parseSequenceItem, scanDocumentKey } from '../parse/document.js';
import { findKeyColon, indentOf, lineEnd, lineStart } from '../parse/lexer.js';
import { displayValue, entryOf, guidOf, readScalar } from '../parse/read.js';

const CLASS_ANIMATION_CLIP = 74;
const DASH = 45;

/**
 * カーブの種別。並びはドープシートでの並び順（同じパスの中で）。
 *  - `event` … `m_Events`。パスを持たない 1 本の行として扱う
 *  - `pptr`  … `m_PPtrCurves`（スプライトなど、参照を切り替えるキー）
 */
export type AnimCurveKind = 'event' | 'position' | 'rotation' | 'euler' | 'scale' | 'float' | 'pptr';

export const ANIM_KIND_ORDER: readonly AnimCurveKind[] = [
  'event',
  'position',
  'rotation',
  'euler',
  'scale',
  'float',
  'pptr',
];

/** キー 1 つ。値は持たず、元ファイルでの範囲だけを持つ。 */
export interface AnimKey {
  /** 数値にした時刻。読めなければ NaN（突き合わせは `timeText` だけで行う）。 */
  readonly time: number;
  /** 書かれているとおりの時刻（`0.33333334` など）。 */
  readonly timeText: string;
  /** `- ` の行（1 始まり）。 */
  readonly startLine: number;
  /** キーの最後の行。 */
  readonly endLine: number;
  /** `- ` のハイフンの桁。開き直すときに要る。 */
  readonly indent: number;
}

export interface AnimCurve {
  /** ファイルの中で一意な鍵（種別・パス・属性・classID・スクリプトの guid）。 */
  readonly id: string;
  readonly kind: AnimCurveKind;
  readonly path: string;
  /** `m_FloatCurves` / `m_PPtrCurves` の attribute。位置・回転・拡縮では空。 */
  readonly attribute: string;
  readonly classId: string;
  /** カーブの要素が占める行（キー以外の差、たとえば `m_PreInfinity` を見るため）。 */
  readonly startLine: number;
  readonly endLine: number;
  readonly keys: readonly AnimKey[];
}

export interface AnimClip {
  readonly sampleRate: string | null;
  readonly startTime: string | null;
  readonly stopTime: string | null;
  readonly loopTime: string | null;
  /** ドープシートに出すカーブ（イベントを含む）。 */
  readonly curves: readonly AnimCurve[];
  /**
   * エディタ用の複製（`m_EditorCurves` / `m_EulerEditorCurves`）。**一覧には出さない**が、
   * キーをステージするときに一緒に入れる行を探すために持つ（決定 32 の 2026-11-26 追記）。
   */
  readonly editorCurves: readonly AnimCurve[];
}

const CURVE_SECTIONS: readonly (readonly [string, AnimCurveKind])[] = [
  ['m_PositionCurves', 'position'],
  ['m_RotationCurves', 'rotation'],
  ['m_EulerCurves', 'euler'],
  ['m_ScaleCurves', 'scale'],
  ['m_FloatCurves', 'float'],
  ['m_PPtrCurves', 'pptr'],
];

const EDITOR_SECTIONS: readonly string[] = ['m_EditorCurves', 'm_EulerEditorCurves'];

/** `.anim` の AnimationClip のドキュメント。無ければ null。 */
export function findAnimationClip(file: UnityFile): UnityDocument | null {
  return (
    file.documents.find((d) => d.classId === CLASS_ANIMATION_CLIP || d.typeName === 'AnimationClip') ?? null
  );
}

/** AnimationClip を読む。AnimationClip のドキュメントが無ければ null。 */
export function readAnimClip(file: UnityFile): AnimClip | null {
  const doc = findAnimationClip(file);
  if (doc === null) return null;
  if (doc.bodyStartLine === 0) {
    return { sampleRate: null, startTime: null, stopTime: null, loopTime: null, curves: [], editorCurves: [] };
  }

  const sections = scanSections(file, doc);
  const curves: AnimCurve[] = [];
  const ids = new Map<string, number>();

  const events = sections.get('m_Events');
  if (events !== undefined && events.length > 0) {
    const keys = readKeys(file, events.map((item) => parseSequenceItem(file, item.start, doc.bodyIndent, item.end)));
    const first = events[0];
    const last = events[events.length - 1];
    curves.push({
      id: 'event',
      kind: 'event',
      path: '',
      attribute: '',
      classId: '',
      startLine: first?.start ?? 0,
      endLine: last?.end ?? 0,
      keys,
    });
  }

  for (const [section, kind] of CURVE_SECTIONS) {
    for (const item of sections.get(section) ?? []) {
      const curve = readCurve(file, item, doc.bodyIndent, kind, ids);
      if (curve !== null) curves.push(curve);
    }
  }

  const editorCurves: AnimCurve[] = [];
  const editorIds = new Map<string, number>();
  for (const section of EDITOR_SECTIONS) {
    for (const item of sections.get(section) ?? []) {
      const curve = readCurve(file, item, doc.bodyIndent, 'float', editorIds);
      if (curve !== null) editorCurves.push(curve);
    }
  }

  const settings = scanDocumentKey(file, doc, 'm_AnimationClipSettings');
  return {
    sampleRate: textOf(file, scanDocumentKey(file, doc, 'm_SampleRate')),
    startTime: settings === null ? null : textOf(file, entryOf(file, settings, 'm_StartTime')),
    stopTime: settings === null ? null : textOf(file, entryOf(file, settings, 'm_StopTime')),
    loopTime: settings === null ? null : textOf(file, entryOf(file, settings, 'm_LoopTime')),
    curves,
    editorCurves,
  };
}

/* ------------------------------------------------------------------ 最上位の区分け */

interface ItemRange {
  readonly start: number;
  readonly end: number;
}

/**
 * 本体の最上位キーごとに、その下のシーケンス要素の行範囲を集める（中身はパースしない）。
 *
 * Unity はシーケンスをキーと同じ桁に書く（`m_FloatCurves:` の次の行が `  - curve:`）。
 * `m_EulerCurves: []` のように行に値があるキーは要素なしとして扱う。
 */
function scanSections(file: UnityFile, doc: UnityDocument): Map<string, ItemRange[]> {
  const out = new Map<string, ItemRange[]>();
  const indent = doc.bodyIndent;
  let current: ItemRange[] | null = null;
  let openStart = 0;
  let lastContent = 0;

  const close = (): void => {
    if (current !== null && openStart !== 0) current.push({ start: openStart, end: lastContent });
    openStart = 0;
  };

  for (let i = doc.bodyStartLine; i <= doc.endLine; i += 1) {
    const ind = indentOf(file, i);
    if (ind < 0) continue;
    if (ind < indent) break;
    if (ind === indent) {
      const pos = lineStart(file, i) + ind;
      const isDash = file.text.charCodeAt(pos) === DASH && isDashSeparator(file.text.charCodeAt(pos + 1));
      close();
      if (isDash) {
        openStart = current === null ? 0 : i;
      } else {
        const colon = findKeyColon(file.text, pos, lineEnd(file, i));
        if (colon < 0) {
          current = null;
        } else {
          const key = file.text.slice(pos, colon);
          current = out.get(key) ?? [];
          out.set(key, current);
        }
      }
    }
    lastContent = i;
  }
  close();
  return out;
}

function isDashSeparator(code: number): boolean {
  // `- `・行末（NaN / 改行）・タブ。`-1` のような値と見分ける
  return Number.isNaN(code) || code === 32 || code === 9 || code === 10 || code === 13;
}

/* ------------------------------------------------------------------ カーブ */

function readCurve(
  file: UnityFile,
  item: ItemRange,
  indent: number,
  kind: AnimCurveKind,
  ids: Map<string, number>,
): AnimCurve | null {
  const value = parseSequenceItem(file, item.start, indent, item.end);
  if (value === null || value.kind !== 'mapping') return null;

  const path = textOf(file, entryOf(file, value, 'path')) ?? '';
  const attribute = textOf(file, entryOf(file, value, 'attribute')) ?? '';
  const classId = textOf(file, entryOf(file, value, 'classID')) ?? '';
  const script = guidOf(file, entryOf(file, value, 'script'));

  const curveValue = entryOf(file, value, 'curve');
  let items: readonly (UnityValue | null)[] = [];
  if (curveValue !== null) {
    if (curveValue.kind === 'sequence') {
      // m_PPtrCurves は `curve:` の直下がキーの並び
      items = curveValue.items;
    } else {
      const keys = entryOf(file, curveValue, 'm_Curve');
      if (keys !== null && keys.kind === 'sequence') items = keys.items;
    }
  }

  const base = kind + '|' + path + '|' + attribute + '|' + classId + '|' + script;
  const seen = ids.get(base) ?? 0;
  ids.set(base, seen + 1);
  const id = seen === 0 ? base : base + '#' + String(seen + 1);

  return { id, kind, path, attribute, classId, startLine: item.start, endLine: item.end, keys: readKeys(file, items) };
}

/** キーの並び。時刻で安定に並べ直す（Unity は時刻順に書くが、壊れた入力でも突き合わせが崩れないように）。 */
function readKeys(file: UnityFile, items: readonly (UnityValue | null)[]): readonly AnimKey[] {
  const keys: AnimKey[] = [];
  for (const item of items) {
    if (item === null || item.kind !== 'mapping') continue;
    const timeText = textOf(file, entryOf(file, item, 'time')) ?? '';
    const parsed = Number.parseFloat(timeText);
    keys.push({
      time: Number.isFinite(parsed) ? parsed : Number.NaN,
      timeText,
      startLine: item.startLine,
      endLine: item.endLine,
      indent: indentOf(file, item.startLine),
    });
  }
  return keys
    .map((key, index) => ({ key, index }))
    .sort((a, b) => compareTime(a.key.time, b.key.time) || a.index - b.index)
    .map((entry) => entry.key);
}

/** NaN は後ろへ。 */
export function compareTime(a: number, b: number): number {
  const an = Number.isNaN(a);
  const bn = Number.isNaN(b);
  if (an || bn) return an === bn ? 0 : an ? 1 : -1;
  return a - b;
}

function textOf(file: UnityFile, value: UnityValue | null): string | null {
  if (value === null) return null;
  if (value.kind === 'scalar') return readScalar(file, value);
  return displayValue(file, value);
}

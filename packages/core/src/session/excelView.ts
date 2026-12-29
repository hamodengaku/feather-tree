/*
 * Excel 差分の「1 ファイルぶんの比較」を組み立てる（決定 33）。**作業スレッドの中で動く**（決定 36）。
 *
 * 材料（両側のバイト列か、読めなかった理由）を受け取って、開いて比べる。git は起動しない。
 * どの版をどの順に読むかは main 側（excelViews.ts）が決める。
 *
 * **片側が駄目でも、もう片側は見せる。** 側ごとの状態（LFS が取れない・パスワード付き・大きすぎる…）を
 * 持たせ、画面はそれを案内に写す（要件 E7）。
 */

import {
  DEFAULT_LIMITS,
  buildGeometry,
  buildRowDiff,
  compareWorkbooks,
  inspectXlsx,
  isCsvPath,
  openSpreadsheetSteps,
  splitCsvConflict,
  type ExcelLimits,
  type OpenResult,
  type RowDiff,
  type SheetGeometry,
  type SheetInspection,
  type Workbook,
  type WorkbookComparison,
} from '@feathertree/excel';
import { scanConflictMarkers } from '@feathertree/git';
import { zlibInflater } from './zlibInflater.js';
import { contentHash } from './contentHash.js';
import type { ConflictWorktree } from './conflict/worktree.js';

/** 側ごとの状態。ok 以外は画面で案内に写す。 */
export type ExcelSideState =
  | 'ok'
  /** その側に無い（新規ファイルの HEAD 側・削除したファイルの作業ツリー側）。 */
  | 'absent'
  /** Git LFS のポインタのまま（作業ツリーで `git lfs pull` をしていない）。 */
  | 'lfs-pointer'
  /** LFS の実体を取り出せない（git-lfs が無い・ダウンロードに失敗した）。 */
  | 'lfs-failed'
  /** HEAD 側を取り出せない（タイムアウトなど、LFS 以外の失敗）。detail に原文。 */
  | 'unavailable'
  /** 旧形式の .xls、またはパスワード付き。 */
  | 'encrypted-or-legacy'
  /** ZIP だがスプレッドシートではない（.xlsb を含む）。 */
  | 'not-spreadsheet'
  | 'not-zip'
  | 'broken'
  | 'too-large'
  /** 作業ツリーのファイルを他のアプリが読ませてくれない。 */
  | 'locked'
  | 'empty';

export interface ExcelSide {
  readonly state: ExcelSideState;
  readonly workbook: Workbook | null;
  /** 読んだバイト数（上限超過のときは大きさ）。 */
  readonly bytes: number;
  /** git の stderr など、案内に添える原文。 */
  readonly detail: string | null;
}

/**
 * 未マージのときの両側の出どころ（決定 34）。
 *  - `markers` … CSV の作業ツリーのマーカーを解いた（git は 0。セル・行・列単位で採れる）
 *  - `stages`  … index の段（`:2:` / `:3:`）を #49 で読んだ（ファイル単位でだけ採れる）
 */
export type ExcelConflictSource = 'markers' | 'stages';

/** 作業ツリーが今どの側と同じか（`stages` のとき）。`markers` では常に `neither`（マーカー入り）。 */
export type ExcelWorktreeMatch = 'ours' | 'theirs' | 'neither' | 'absent' | 'unknown';

/** CSV のマーカーの読め方。`markers` に入れなかった理由の案内に使う。ブックは `not-csv`。 */
export type ExcelMarkerState = 'split' | 'none' | 'malformed' | 'unsupported' | 'not-csv';

export interface ExcelConflict {
  readonly source: ExcelConflictSource;
  readonly markers: ExcelMarkerState;
  /** `markers` のときの衝突ブロックの数。 */
  readonly blocks: number;
  readonly worktree: ExcelWorktreeMatch;
  /**
   * セル・行・列単位で採れるか。CSV は `markers` で、ブックは `stages` で（docs/07）、両側とも上限内で読めたとき。
   */
  readonly cellResolvable: boolean;
  /** ブックの段の方式のとき: 読んだ自分側・相手側のハッシュ（採用の直前に読み直したものと照合する）。 */
  readonly stageHashes: { readonly ours: string | null; readonly theirs: string | null };
  /** ブックの段の方式のとき: 土台（自分側）のシートの様子（行をずらせるか・テーブルの見出し・配列数式）。 */
  readonly inspection: ReadonlyMap<string, SheetInspection> | null;
  /**
   * 作業ツリーのバイト列の指紋（無ければ 'absent'、読めなければ 'unknown'）。
   * 採用の直前に読み直したものと照合する（違えば diff-stale）。renderer はこれが同じ間だけ選択を持ち越す。
   */
  readonly fingerprint: string;
}

/** 組み上がったもの。作業スレッドの中だけで持つ（main へは出さない）。 */
export interface ExcelComparison {
  readonly path: string;
  /** 未マージのときは old = 自分側、new = 相手側（決定 34）。 */
  readonly old: ExcelSide;
  readonly new: ExcelSide;
  readonly comparison: WorkbookComparison;
  /** シートの幾何（選ばれたシートのぶんだけ作る）。 */
  readonly geometry: Map<number, SheetGeometry>;
  /** 行単位の比較（文脈行数ごと）。 */
  readonly rowDiff: Map<number, RowDiff>;
  /** 未マージでなければ null。 */
  readonly conflict: ExcelConflict | null;
}

/** 片側の材料。`failed` は、バイト列を読めなかった理由が分かっているもの。 */
export type ExcelSideInput =
  | { readonly kind: 'bytes'; readonly bytes: Uint8Array }
  | { readonly kind: 'absent' }
  | { readonly kind: 'failed'; readonly state: ExcelSideState; readonly bytes: number; readonly detail: string | null };

const bytesOf = (input: ExcelSideInput): Uint8Array | null => (input.kind === 'bytes' ? input.bytes : null);

/** ブックは ZIP として、CSV はテキストとして開く（どちらも同じモデルに載る）。 */
function openSpreadsheet(path: string, bytes: Uint8Array, limits: ExcelLimits): OpenResult {
  const steps = openSpreadsheetSteps(path, bytes, zlibInflater, limits);
  for (;;) {
    const r = steps.next();
    if (r.done === true) return r.value;
  }
}

function openSide(path: string, input: ExcelSideInput, limits: ExcelLimits): ExcelSide {
  if (input.kind === 'absent') return { state: 'absent', workbook: null, bytes: 0, detail: null };
  if (input.kind === 'failed') return { state: input.state, workbook: null, bytes: input.bytes, detail: input.detail };
  const bytes = input.bytes.length;
  const opened = openSpreadsheet(path, input.bytes, limits);
  return opened.ok
    ? { state: 'ok', workbook: opened.workbook, bytes, detail: null }
    : { state: opened.reason, workbook: null, bytes, detail: null };
}

function compare(
  path: string,
  oldSide: ExcelSide,
  newSide: ExcelSide,
  limits: ExcelLimits,
  conflictOf: (comparison: WorkbookComparison) => ExcelConflict | null,
): ExcelComparison {
  const comparison = compareWorkbooks(oldSide.workbook, newSide.workbook, limits);
  return {
    path,
    old: oldSide,
    new: newSide,
    comparison,
    geometry: new Map(),
    rowDiff: new Map(),
    conflict: conflictOf(comparison),
  };
}

/** HEAD 版（old）と作業ツリー版（new）。 */
export function compareSides(
  path: string,
  oldInput: ExcelSideInput,
  newInput: ExcelSideInput,
  limits: ExcelLimits = DEFAULT_LIMITS,
): ExcelComparison {
  return compare(path, openSide(path, oldInput, limits), openSide(path, newInput, limits), limits, () => null);
}

/** バイト列のハッシュ（無ければ null）。 */
export function hashOf(bytes: Uint8Array | null): string | null {
  return bytes === null ? null : contentHash(bytes);
}

function sameBytes(a: Uint8Array | null, b: Uint8Array | null): boolean {
  return a !== null && b !== null && Buffer.compare(a, b) === 0;
}

/** 作業ツリーのマーカーの読め方と、解けたときの比較。 */
export interface MarkerComparison {
  readonly markers: ExcelMarkerState;
  readonly view: ExcelComparison | null;
}

/**
 * 未マージの CSV を、作業ツリーのマーカーを解いて比べる（決定 34。git は 0）。old = 自分側、new = 相手側。
 *
 * マーカーの外は git の 3-way マージの結果なので、違いとして出るのは本当に衝突した所だけになる。
 * 解けなければ（ブック・マーカーが無い／壊れた CSV）`view` は null で、段の方式（`compareStages`）に回る。
 */
export function compareMarkers(path: string, worktree: ConflictWorktree, limits: ExcelLimits = DEFAULT_LIMITS): MarkerComparison {
  if (!isCsvPath(path)) return { markers: 'not-csv', view: null };
  if (worktree.bytes === null) return { markers: 'none', view: null };
  // マーカーの走査は git 層の 1 か所。excel 層は結果を受け取って両側を組むだけ
  const split = splitCsvConflict(worktree.bytes, scanConflictMarkers(worktree.bytes));
  if (split.kind !== 'split') return { markers: split.kind, view: null };

  const oldSide = openSide(path, { kind: 'bytes', bytes: split.ours }, limits);
  const newSide = openSide(path, { kind: 'bytes', bytes: split.theirs }, limits);
  const view = compare(path, oldSide, newSide, limits, (comparison) => ({
    source: 'markers',
    markers: split.kind,
    blocks: split.blocks,
    worktree: 'neither',
    cellResolvable: oldSide.state === 'ok' && newSide.state === 'ok' && sheetsComplete(comparison),
    fingerprint: worktree.fingerprint,
    stageHashes: { ours: null, theirs: null },
    inspection: null,
  }));
  return { markers: split.kind, view };
}

/**
 * 未マージのファイルを、index の段（自分側・相手側）で比べる（決定 34）。
 * 共通祖先 `:1:` は 2026-10-09 から読まない（値バーに出さなくなったため）。
 */
export function compareStages(
  path: string,
  worktree: ConflictWorktree,
  markers: ExcelMarkerState,
  oursInput: ExcelSideInput,
  theirsInput: ExcelSideInput,
  limits: ExcelLimits = DEFAULT_LIMITS,
): ExcelComparison {
  const ours = bytesOf(oursInput);
  const theirs = bytesOf(theirsInput);
  let match: ExcelWorktreeMatch;
  if (worktree.state === 'absent') match = 'absent';
  else if (worktree.bytes === null) match = 'unknown';
  else if (sameBytes(worktree.bytes, ours)) match = 'ours';
  else if (sameBytes(worktree.bytes, theirs)) match = 'theirs';
  else match = 'neither';

  const oldSide = openSide(path, oursInput, limits);
  const newSide = openSide(path, theirsInput, limits);
  // ブックのセル単位の採用（docs/07）で土台にする自分側の部品の様子。CSV はマーカー方式でしかセル単位にしない
  const inspection = !isCsvPath(path) && ours !== null ? inspectXlsx(ours, zlibInflater) : null;
  return compare(path, oldSide, newSide, limits, (comparison) => ({
    source: 'stages',
    markers,
    blocks: 0,
    worktree: match,
    cellResolvable: inspection !== null && oldSide.state === 'ok' && newSide.state === 'ok' && sheetsComplete(comparison),
    fingerprint: worktree.fingerprint,
    stageHashes: { ours: hashOf(ours), theirs: hashOf(theirs) },
    inspection,
  }));
}

/** どのシートも上限で途中までになっていない（セル単位で書き戻すと、読まなかった所が消えるため）。 */
function sheetsComplete(comparison: WorkbookComparison): boolean {
  return comparison.sheets.every(
    (s) =>
      s.old?.problem == null &&
      s.new?.problem == null &&
      s.old?.data?.columnsTruncated !== true &&
      s.new?.data?.columnsTruncated !== true,
  );
}

/** シートの幾何。初めて求められたときに作る。シートが無ければ null。 */
export function geometryOf(view: ExcelComparison, sheetIndex: number): SheetGeometry | null {
  const cached = view.geometry.get(sheetIndex);
  if (cached !== undefined) return cached;
  const sheet = view.comparison.sheets[sheetIndex];
  if (sheet === undefined) return null;
  const geometry = buildGeometry(sheet);
  view.geometry.set(sheetIndex, geometry);
  return geometry;
}

/** 行単位の比較（差分モードの C 案）。文脈行数ごとに 1 回だけ作る。 */
export function rowDiffOf(view: ExcelComparison, contextLines: number, limits: ExcelLimits = DEFAULT_LIMITS): RowDiff {
  const cached = view.rowDiff.get(contextLines);
  if (cached !== undefined) return cached;
  const diff = buildRowDiff(view.comparison, contextLines, limits);
  view.rowDiff.set(contextLines, diff);
  return diff;
}

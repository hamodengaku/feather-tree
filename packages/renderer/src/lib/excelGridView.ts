/*
 * Excel グリッドの「何を描くか」（決定 33・34、docs/07-xlsx-cell-merge.md 7 章）。**純関数だけ。**
 *
 * 描く骨格（components/ExcelGridFrame.svelte）は 1 つで、行・列・セルごとに、ここで作る材料
 * （文字・書式の CSS・印のクラス）を受け取って並べるだけ。左右の比較のグリッド（ExcelGrid）と
 * マージ後のプレビュー（ExcelPreviewGrid）の違いは、どの材料を渡すかだけになる:
 *
 *   - 比較 … その側（old = 旧版 / 自分側、new = 新版 / 相手側）の行のセル。行の地の色（追加・削除・埋め行）、
 *            変わったセル、未マージなら採り方の印（採る・採らない・未決定・両方・手入力）
 *   - プレビュー … 書き込み後の行の並び（domain の planSheet）の各行で、採った側のセル。
 *            印は相手側から・手入力・未決定の 3 つ
 *
 * 書式は「その側の」幾何（layout[side]）から引く。プレビューはセルごとに出ている側が違うので、セルの側で引く。
 */

import type { PlanRow } from '@feathertree/domain';
import type { ExcelRowDto, ExcelRowSideDto, ExcelSheetLayoutDto, ExcelSheetSideLayoutDto } from '@feathertree/ipc';
import type { CellRange } from './excelConflict.js';
import { ROW_ADDED, ROW_CHANGED, ROW_REMOVED, cellIndex, rowHiddenSomewhere, type MergeRect } from './excelGrid.js';
import { cellCss, styleIndexFor, type CellCss } from './excelStyle.js';

/** グリッドが表す側。未マージでは old = 自分側（ours）、new = 相手側（theirs）。 */
export type GridSide = 'old' | 'new';

/** セル 1 つの値（行ページの片側から引いたもの）。 */
export interface CellValue {
  readonly text: string;
  /** 値の大分類（ExcelRowSideDto.kind）。配置の「標準」を決める。 */
  readonly kind: number;
  /** 書式の添字（cellXfs）。 */
  readonly style: number;
}

/** 骨格が描く、セル 1 つの材料。 */
export interface GridCellView {
  readonly text: string;
  readonly css: CellCss;
  /** セルに足すクラス（印）。空白区切り。 */
  readonly marks: string;
  readonly title: string | undefined;
}

/**
 * 骨格が描く、行 1 つの材料。tone は行の地（.row-tone）に足すクラスで、null なら地を置かない。
 * cells が false なら、その行のセルを描かない（片側に無い行の埋め）。
 */
export interface GridRowView {
  readonly tone: string | null;
  readonly cells: boolean;
}

/** 骨格が描く、行見出し 1 つの材料。 */
export interface GridHeaderView {
  readonly text: string;
  readonly marks: string;
  readonly title: string | undefined;
}

/** 片側の行の、列 col のセル（無ければ null）。 */
export function sideCell(side: ExcelRowSideDto | null | undefined, col: number): CellValue | null {
  const i = cellIndex(side, col);
  if (side == null || i < 0) return null;
  return { text: side.text[i] ?? '', kind: side.kind[i] ?? 0, style: side.style[i] ?? 0 };
}

/**
 * その側の書式で、揃えた行 row・列 col のセルの見た目。書式はセル → 行 → 列の順に効くものを引く（M2）。
 */
export function sideCellCss(
  layout: ExcelSheetSideLayoutDto,
  row: number,
  col: number,
  cell: { readonly kind: number; readonly style: number } | null,
): CellCss {
  const index = styleIndexFor(cell?.style, layout.rowStyle[row] ?? -1, layout.colStyle[col] ?? -1);
  return cellCss(layout.styles[index], cell?.kind ?? 0, layout.defaultFontPt);
}

/** 文字のあるセルだけ、はみ出した分を読めるように title に入れる。 */
function titleOf(text: string): string | undefined {
  return text.length > 0 ? text : undefined;
}

function join(...marks: readonly string[]): string {
  return marks.filter((m) => m !== '').join(' ');
}

// ---------------------------------------------------------------- 左右の比較のグリッド

/** 未マージでセル単位に採れるとき（決定 34）の、揃えた座標の採り方。null は未決定。 */
export type ChoiceMark = 'ours' | 'theirs' | 'edit' | 'ours-theirs' | 'theirs-ours' | null;

/** 採り方を引く口。セル単位で採れないときは null（印を出さない）。 */
export type ChoiceOf = ((row: number, col: number) => ChoiceMark) | null;

/**
 * 採り方の印。picked = この側を採る、rejected = もう一方を採る、undecided = 未決定、
 * both = 両方を採用（docs/07 7.2。両側とも残る）、edited = 打った値（7.1）。違いの無い所には付けない。
 */
export function pickMark(choiceOf: ChoiceOf, side: GridSide, row: number, col: number, changed: boolean): string {
  if (choiceOf === null || !changed) return '';
  const pick = choiceOf(row, col);
  if (pick === null) return 'undecided';
  if (pick === 'edit') return 'edited';
  if (pick === 'ours-theirs' || pick === 'theirs-ours') return 'both';
  const mine = side === 'old' ? 'ours' : 'theirs';
  return pick === mine ? 'picked' : 'rejected';
}

/** 行の地の色の種類。片側に無い行（埋め行）・その側で追加 / 削除された行。どれでもなければ ''。 */
export function rowTone(layout: ExcelSheetLayoutDto, side: GridSide, row: number): string {
  if ((layout[side].row[row] ?? -1) < 0) return 'filler';
  const state = layout.rowState[row] ?? 0;
  if (state === ROW_ADDED && side === 'new') return 'added';
  if (state === ROW_REMOVED && side === 'old') return 'removed';
  return '';
}

/** 比較のグリッドの行。埋め行はセルを描かず、地（斜線）だけを置く。 */
export function compareRowView(layout: ExcelSheetLayoutDto, side: GridSide, row: number, choiceOf: ChoiceOf): GridRowView {
  const tone = rowTone(layout, side, row);
  if (tone === '') return { tone: null, cells: true };
  return { tone: join(tone, pickMark(choiceOf, side, row, 0, true)), cells: tone !== 'filler' };
}

/** 比較のグリッドのセル。変わったセルには changed と採り方の印を付ける。 */
export function compareCellView(
  layout: ExcelSheetLayoutDto,
  side: GridSide,
  rowDto: ExcelRowDto | undefined,
  row: number,
  col: number,
  choiceOf: ChoiceOf,
): GridCellView {
  const cell = sideCell(rowDto?.[side], col);
  const changed = rowDto?.changedCols.includes(col) === true;
  return {
    text: cell?.text ?? '',
    css: sideCellCss(layout[side], row, col, cell),
    marks: join(pickMark(choiceOf, side, row, col, changed), changed ? 'changed' : ''),
    title: cell === null ? undefined : titleOf(cell.text),
  };
}

/**
 * 比較のグリッドの結合セル（左上のセルの値と書式で、結合の範囲いっぱいに描く）。
 * 左上の行がその側に無ければ描かない。採り方の印と title は付けない（結合の中の個々のセルの印は出さない）。
 */
export function compareMergeView(
  layout: ExcelSheetLayoutDto,
  side: GridSide,
  rowDto: ExcelRowDto | undefined,
  merge: MergeRect,
): GridCellView | null {
  if ((layout[side].row[merge.r1] ?? -1) < 0) return null;
  const cell = sideCell(rowDto?.[side], merge.c1);
  const changed = rowDto?.changedCols.includes(merge.c1) === true;
  return {
    text: cell?.text ?? '',
    css: sideCellCss(layout[side], merge.r1, merge.c1, cell),
    marks: join('merged', changed ? 'changed' : ''),
    title: undefined,
  };
}

/** 比較のグリッドの行見出し。その側の行番号（無い側は空）と、行の状態・非表示・範囲の印。 */
export function compareRowHeader(
  layout: ExcelSheetLayoutDto,
  side: GridSide,
  row: number,
  ranges: readonly CellRange[],
): GridHeaderView {
  const n = layout[side].row[row] ?? -1;
  const hidden = rowHiddenSomewhere(layout, row);
  return {
    text: n >= 0 ? String(n + 1) : '',
    marks: join(
      rowTone(layout, side, row),
      (layout.rowState[row] ?? 0) === ROW_CHANGED ? 'changed' : '',
      hidden ? 'hidden-row' : '',
      ranges.some((x) => row >= x.r1 && row <= x.r2) ? 'in-range' : '',
    ),
    title: hidden ? '非表示の行' : undefined,
  };
}

/** 比較のグリッドの列見出しの印（非表示の列・範囲に掛かる列）。 */
export function compareColHeaderMarks(layout: ExcelSheetLayoutDto, col: number, ranges: readonly CellRange[]): string {
  return join(
    (layout.colHidden[col] ?? 0) !== 0 ? 'hidden-col' : '',
    ranges.some((x) => col >= x.c1 && col <= x.c2) ? 'in-range' : '',
  );
}

// ---------------------------------------------------------------- マージ後のプレビュー（docs/07 7.3）

/** プレビューのセル。side はそのセルに出ている側（書式もその側で引く）。 */
export interface PreviewCell extends CellValue {
  readonly side: GridSide;
  /** '' / theirs（相手側から採った）/ edited（打った値）/ undecided（未決定。自分側のまま出す） */
  readonly mark: string;
}

/** 書き込み後の行が出す側（cells は自分側を土台にする）。 */
export function previewSide(pr: PlanRow): GridSide {
  return pr.side === 'ours' ? 'old' : 'new';
}

function fromSide(side: ExcelRowSideDto | null | undefined, which: GridSide, col: number, mark: string): PreviewCell | null {
  const value = sideCell(side, col);
  if (value === null) return mark === '' ? null : { text: '', kind: 0, style: 0, side: which, mark };
  return { ...value, side: which, mark };
}

/**
 * 書き込み後の行 pr の列 col のセル。値・書式は左右のグリッドが読んだ行（揃えた行のページ）から、
 * その行・セルで採った側を引く。行がまだ届いていなければ null。
 */
export function previewCell(pr: PlanRow, rowDto: ExcelRowDto | undefined, col: number): PreviewCell | null {
  if (rowDto === undefined) return null;
  const which = previewSide(pr);
  const own = rowDto[which];
  // 打った値（値の違わないセルも含む）。受け取る版にだけ載っている
  const typed = pr.edits.get(col);
  if (typed !== undefined) {
    const base = fromSide(own, which, col, 'edited');
    return { text: typed, kind: 2, style: base?.style ?? 0, side: which, mark: 'edited' };
  }
  switch (pr.kind) {
    case 'undecided':
      return fromSide(own, which, col, 'undecided');
    case 'cells':
      if (pr.theirsCols.has(col)) return fromSide(rowDto.new, 'new', col, 'theirs');
      return fromSide(rowDto.old, 'old', col, pr.undecidedCols.has(col) ? 'undecided' : '');
    default:
      // 両方を採用で足した相手側の版には印を付ける（相手側にしか無い行は、行そのものが相手側から）
      return fromSide(own, which, col, pr.side === 'theirs' && rowDto.old !== null ? 'theirs' : '');
  }
}

/** プレビューのセルの材料。選んでいる揃えた行のセルは薄く強調する。 */
export function previewCellView(
  layout: ExcelSheetLayoutDto,
  pr: PlanRow,
  rowDto: ExcelRowDto | undefined,
  col: number,
  selectedAligned: number | null,
): GridCellView {
  const cell = previewCell(pr, rowDto, col);
  return {
    text: cell?.text ?? '',
    css: sideCellCss(layout[cell?.side ?? previewSide(pr)], pr.aligned, col, cell),
    marks: join(cell?.mark ?? '', pr.aligned === selectedAligned ? 'selected-row' : ''),
    title: cell === null ? undefined : titleOf(cell.text),
  };
}

/** プレビューの行。未決定の行（片側にしか無い行）は地に印を付ける。 */
export function previewRowView(pr: PlanRow | undefined): GridRowView | null {
  if (pr === undefined) return null;
  return { tone: pr.kind === 'undecided' ? 'undecided' : null, cells: true };
}

/** プレビューの行見出し。行番号は書き込み後のもの（添字 + 1）。 */
export function previewRowHeader(pr: PlanRow | undefined, index: number, selectedAligned: number | null): GridHeaderView {
  return {
    text: String(index + 1),
    marks: join(pr?.kind === 'undecided' ? 'undecided' : '', pr !== undefined && pr.aligned === selectedAligned ? 'selected' : ''),
    title: undefined,
  };
}

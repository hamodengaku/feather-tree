/*
 * Excel 差分（決定 33）の core のモデル → IPC の DTO。
 *
 * 数値の並びは number[] にして送る（contract.ts の注記）。どれも純関数で、git は起動しない。
 */

import {
  excelCarryKey,
  excelToken,
  type CellDetail,
  type CellStyle,
  type ExcelFileList,
  type ExcelHandle,
  type ExcelHead,
  type ExcelSheetHead,
  type ExcelSheetLayout,
  type RowDiff,
  type RowPageEntry,
  type SheetGeometry,
  type StyleTable,
} from '@feathertree/core';
import type {
  ExcelCellDetailDto,
  ExcelCellStyleDto,
  ExcelConflictDto,
  ExcelFileListDto,
  ExcelRowDiffDto,
  ExcelRowPageDto,
  ExcelSheetLayoutDto,
  ExcelSheetSideLayoutDto,
  ExcelSheetSummaryDto,
  ExcelSideDto,
  ExcelViewDto,
} from '@feathertree/ipc';

export function toExcelFileListDto(list: ExcelFileList): ExcelFileListDto {
  return {
    entries: list.entries.map(({ entry, openable }) => ({
      kind: entry.kind,
      path: entry.path,
      ...(entry.origPath === undefined ? {} : { origPath: entry.origPath }),
      staged: entry.staged,
      worktree: entry.worktree,
      ...(entry.score === undefined ? {} : { score: entry.score }),
      openable,
    })),
    truncated: list.truncated,
  };
}

function toSideDto(side: ExcelHead['old']): ExcelSideDto {
  return { state: side.state, bytes: side.bytes, detail: side.detail };
}

/** 未マージなら、シートごとの決めるべき所・採れない所を添える（決定 34。セル単位に採れなければ null）。 */
function toSheetSummary(sheet: ExcelSheetHead, unmerged: boolean): ExcelSheetSummaryDto {
  const { targets } = sheet;
  // 行と列の数は main の検査用なので載せない
  const summary = {
    index: sheet.index,
    oldName: sheet.oldName,
    newName: sheet.newName,
    mark: sheet.mark,
    renamed: sheet.renamed,
    kind: sheet.kind,
    hidden: sheet.hidden,
    oldProblem: sheet.oldProblem,
    newProblem: sheet.newProblem,
    changedRows: sheet.changedRows,
    addedRows: sheet.addedRows,
    removedRows: sheet.removedRows,
    changedCells: sheet.changedCells,
    positional: sheet.positional,
    columnsTruncated: sheet.columnsTruncated,
  };
  if (!unmerged) return summary;
  return {
    ...summary,
    conflict:
      targets === null
        ? null
        : { cells: targets.cells, rows: targets.rows, blocked: targets.blocked, bothBlocked: targets.bothBlocked },
  };
}

function toConflictDto(conflict: ExcelHead['conflict']): ExcelConflictDto | null {
  if (conflict === null) return null;
  return {
    source: conflict.source,
    cellResolvable: conflict.cellResolvable,
    // 選択の持ち越しの鍵（core の conflict/identity.ts。トークンと同じ材料）。段の方式は、作業ツリーが同じでも
    // 段が変われば（マージをやり直した等）別の比較。文字列の形は以前と同じ
    fingerprint: excelCarryKey(conflict),
  };
}

export function toExcelViewDto(view: ExcelHandle): ExcelViewDto {
  const { head } = view;
  return {
    token: excelToken(view),
    path: view.path,
    headPath: view.headPath,
    old: toSideDto(head.old),
    new: toSideDto(head.new),
    sheets: head.sheets.map((sheet) => toSheetSummary(sheet, head.conflict !== null)),
    vbaChanged: head.vbaChanged,
    conflict: toConflictDto(head.conflict),
  };
}

function toStyleDto(s: CellStyle): ExcelCellStyleDto {
  return {
    bold: s.bold,
    italic: s.italic,
    underline: s.underline,
    strike: s.strike,
    color: s.color,
    sizePt: s.sizePt,
    fill: s.fill,
    borderTop: s.borderTop,
    borderRight: s.borderRight,
    borderBottom: s.borderBottom,
    borderLeft: s.borderLeft,
    horizontal: s.horizontal,
    vertical: s.vertical,
    wrap: s.wrap,
    indent: s.indent,
  };
}

const DEFAULT_FONT_PT = 11;

/** 側ごとの幾何に、その側のブックの書式の表を添える（幾何も DTO も側ごとのまとまりなので、側ごとに写すだけ）。 */
function toSideLayoutDto(g: SheetGeometry['old'], styles: StyleTable | null): ExcelSheetSideLayoutDto {
  return {
    row: Array.from(g.row),
    merges: Array.from(g.merges),
    styles: styles?.cells.map(toStyleDto) ?? [],
    defaultFontPt: styles?.defaultSizePt ?? DEFAULT_FONT_PT,
    rowStyle: Array.from(g.rowStyle),
    colStyle: Array.from(g.colStyle),
  };
}

export function toSheetLayoutDto(
  token: string,
  sheet: number,
  { geometry: g, oldStyles, newStyles }: ExcelSheetLayout,
): ExcelSheetLayoutDto {
  return {
    token,
    sheet,
    rowCount: g.rowCount,
    rowState: Array.from(g.rowState),
    rowHeight: Array.from(g.rowHeightPx),
    rowHidden: Array.from(g.rowHidden),
    colCount: g.colCount,
    colWidth: Array.from(g.colWidthPx),
    colHidden: Array.from(g.colHidden),
    changedRows: Array.from(g.changedRows),
    frozen: g.frozen,
    old: toSideLayoutDto(g.old, oldStyles),
    new: toSideLayoutDto(g.new, newStyles),
  };
}

/** 1 回に返す行の上限（contract.ts の excelGetRows）。 */
export const EXCEL_ROW_PAGE_LIMIT = 256;

export function toRowPageDto(
  token: string,
  sheet: number,
  start: number,
  rows: readonly RowPageEntry[],
): ExcelRowPageDto {
  return {
    token,
    sheet,
    start,
    rows: rows.map((r) => ({
      old:
        r.old === null
          ? null
          : { row: r.old.row, cols: Array.from(r.old.cols), text: r.old.text, kind: Array.from(r.old.kind), style: Array.from(r.old.style) },
      new:
        r.new === null
          ? null
          : { row: r.new.row, cols: Array.from(r.new.cols), text: r.new.text, kind: Array.from(r.new.kind), style: Array.from(r.new.style) },
      changedCols: Array.from(r.changedCols),
    })),
  };
}

export function toCellDetailDto(d: CellDetail, row: number, col: number): ExcelCellDetailDto {
  return { row, col, old: d.old, new: d.new, changed: d.changed };
}

export function toRowDiffDto(view: ExcelHandle, diff: RowDiff): ExcelRowDiffDto {
  return {
    token: excelToken(view),
    path: view.path,
    old: toSideDto(view.head.old),
    new: toSideDto(view.head.new),
    sheets: diff.sheets.map((s) => ({
      index: s.index,
      oldName: s.oldName,
      newName: s.newName,
      mark: s.mark,
      renamed: s.renamed,
      positional: s.positional,
      hunks: s.hunks.map((h) => ({ columns: h.columns, rows: h.rows })),
    })),
    truncated: diff.truncated,
    vbaChanged: diff.vbaChanged,
  };
}

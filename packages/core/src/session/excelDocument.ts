/*
 * 開いた Excel / CSV の比較 1 つ（決定 33・34）。**作業スレッドの中で持ち**、聞かれた分だけ答える（決定 36）。
 *
 * 組み立ては excelView.ts、採用の計画は excelConflict.ts。ここは、main に渡す形へまとめる。
 */

import {
  DEFAULT_LIMITS,
  buildRowPage,
  cellDetail,
  type CellDetail,
  type RowDiff,
  type RowPageEntry,
  type SheetComparison,
  type SheetGeometry,
  type SheetInfo,
  type SheetKind,
  type SheetMark,
  type SheetProblem,
  type StyleTable,
} from '@feathertree/excel';
import {
  conflictTargetsOf,
  prepareCompose,
  type ExcelConflictSide,
  type ExcelConflictTargets,
  type ExcelResolveRequest,
  type PreparedCompose,
} from './excelConflict.js';
import { geometryOf, rowDiffOf, type ExcelComparison, type ExcelConflict, type ExcelSide } from './excelView.js';
import { ConflictUnsupportedError, StaleDiffError } from './sessionErrors.js';

/** シート 1 枚の概要。 */
export interface ExcelSheetHead {
  readonly index: number;
  readonly oldName: string | null;
  readonly newName: string | null;
  readonly mark: SheetMark;
  readonly renamed: boolean;
  readonly kind: SheetKind;
  readonly hidden: boolean;
  readonly oldProblem: SheetProblem | null;
  readonly newProblem: SheetProblem | null;
  readonly changedRows: number;
  readonly addedRows: number;
  readonly removedRows: number;
  readonly changedCells: number;
  readonly positional: boolean;
  readonly columnsTruncated: boolean;
  /** 揃えた行の数と、両側を合わせた列の数。座標の検査に使う。 */
  readonly rowCount: number;
  readonly colCount: number;
  /** 未マージでセル単位に採れるときだけ: 決めるべき所と、相手側を採れない所。 */
  readonly targets: ExcelConflictTargets | null;
}

/** 最初に返す概要。行・セル・幾何は、聞かれた分だけ別に返す。 */
export interface ExcelHead {
  readonly old: Omit<ExcelSide, 'workbook'>;
  readonly new: Omit<ExcelSide, 'workbook'>;
  readonly sheets: readonly ExcelSheetHead[];
  readonly vbaChanged: boolean | null;
  readonly conflict: Omit<ExcelConflict, 'inspection'> | null;
}

/** シート 1 枚の幾何と、側ごとの書式の表。 */
export interface ExcelSheetLayout {
  readonly geometry: SheetGeometry;
  readonly oldStyles: StyleTable | null;
  readonly newStyles: StyleTable | null;
}

/** 採用を断った理由（例外の種類はスレッドを越えないので、値にして返す）。 */
export interface ComposeRefusal {
  readonly ok: false;
  readonly reason: 'stale' | 'unsupported';
  readonly message: string;
}

export type ComposePrepared = { readonly ok: true; readonly stages: readonly ExcelConflictSide[] } | ComposeRefusal;
export type ExcelComposed = { readonly ok: true; readonly bytes: Uint8Array } | ComposeRefusal;

export class ExcelDocument {
  readonly #view: ExcelComparison;
  #prepared: PreparedCompose | null = null;

  constructor(view: ExcelComparison) {
    this.#view = view;
  }

  head(): ExcelHead {
    const { conflict, comparison } = this.#view;
    const targets = conflictTargetsOf(this.#view);
    return {
      old: withoutWorkbook(this.#view.old),
      new: withoutWorkbook(this.#view.new),
      sheets: comparison.sheets.map((sheet, i) => sheetHead(sheet, targets?.[i] ?? null)),
      vbaChanged: comparison.vbaChanged,
      conflict: conflict === null ? null : withoutInspection(conflict),
    };
  }

  layout(sheet: number): ExcelSheetLayout | null {
    const geometry = geometryOf(this.#view, sheet);
    if (geometry === null) return null;
    return {
      geometry,
      oldStyles: this.#view.old.workbook?.styles ?? null,
      newStyles: this.#view.new.workbook?.styles ?? null,
    };
  }

  rows(sheet: number, start: number, count: number): readonly RowPageEntry[] {
    return buildRowPage(this.#view.comparison, this.#sheet(sheet), start, count, DEFAULT_LIMITS.maxColumns);
  }

  cell(sheet: number, row: number, col: number): CellDetail {
    return cellDetail(this.#view.comparison, this.#sheet(sheet), row, col);
  }

  rowDiff(contextLines: number): RowDiff {
    return rowDiffOf(this.#view, contextLines);
  }

  /** 採用の計画を立てて、読み直すべき段を返す。`fresh` は読み直した作業ツリー（マーカーの方式だけ）。 */
  prepareCompose(request: ExcelResolveRequest, fresh: Uint8Array | null): ComposePrepared {
    return refusable(() => {
      this.#prepared = prepareCompose(this.#view, request, fresh);
      return { ok: true, stages: this.#prepared.stages };
    });
  }

  compose(stages: ReadonlyMap<ExcelConflictSide, Uint8Array>): ExcelComposed {
    const prepared = this.#prepared;
    this.#prepared = null;
    if (prepared === null) throw new Error('採用の計画がまだありません。');
    return refusable(() => ({ ok: true, bytes: prepared.finish(stages) }));
  }

  #sheet(index: number): SheetComparison {
    const sheet = this.#view.comparison.sheets[index];
    if (sheet === undefined) throw new Error('シートの指定が不正です。');
    return sheet;
  }
}

function refusable<T>(run: () => T): T | ComposeRefusal {
  try {
    return run();
  } catch (err) {
    if (err instanceof StaleDiffError) return { ok: false, reason: 'stale', message: err.message };
    if (err instanceof ConflictUnsupportedError) return { ok: false, reason: 'unsupported', message: err.message };
    throw err;
  }
}

function withoutWorkbook({ state, bytes, detail }: ExcelSide): ExcelHead['old'] {
  return { state, bytes, detail };
}

function withoutInspection(conflict: ExcelConflict): ExcelHead['conflict'] {
  const { source, markers, blocks, worktree, cellResolvable, stageHashes, fingerprint } = conflict;
  return { source, markers, blocks, worktree, cellResolvable, stageHashes, fingerprint };
}

function isHidden(sheet: SheetInfo | null): boolean {
  return sheet !== null && sheet.state !== 'visible';
}

function sheetHead(sheet: SheetComparison, targets: ExcelConflictTargets | null): ExcelSheetHead {
  return {
    index: sheet.index,
    oldName: sheet.old?.name ?? null,
    newName: sheet.new?.name ?? null,
    mark: sheet.mark,
    renamed: sheet.renamed,
    kind: sheet.new?.kind ?? sheet.old?.kind ?? 'other',
    hidden: isHidden(sheet.old) || isHidden(sheet.new),
    oldProblem: sheet.old?.problem ?? null,
    newProblem: sheet.new?.problem ?? null,
    changedRows: sheet.changedRowCount,
    addedRows: sheet.addedRows,
    removedRows: sheet.removedRows,
    changedCells: sheet.changedCells,
    positional: sheet.positional,
    columnsTruncated: sheet.old?.data?.columnsTruncated === true || sheet.new?.data?.columnsTruncated === true,
    rowCount: sheet.oldRow.length,
    colCount: sheet.colCount,
    targets,
  };
}

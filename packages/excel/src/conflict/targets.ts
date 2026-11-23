/*
 * 未マージのブック・CSV の「決めるべき所」と「相手側を採れない所」（決定 34、docs/07-xlsx-cell-merge.md 3.2）。
 *
 * **相手側を採れるかどうかの判定はここ 1 か所。** 画面（未決定の数・採れない印・右クリックのメニュー）も
 * 書き込み（core が採り方を計画して、採れない所で相手側が選ばれていれば断る）も、この結果だけを見る。
 * 以前は書き出し器（`mergeXlsx`）が、行のずらし方が分からない部品の有無を書く直前にもう一度調べていた。
 *
 * 材料は、比較（揃えた行・列）と、土台（自分側）のブックの部品の様子（`inspectXlsx`）。
 * 理由の名前は @feathertree/domain の `BlockReason` と同じ（このパッケージは domain を参照できないので、
 * 同じ形を持つ。core が受け渡すときに型検査で突き合わさる）。
 */

import { changedColumns } from '../compare/cells.js';
import { ROW_CHANGED, ROW_SAME, type SheetComparison } from '../compare/compare.js';
import { isArrayFormulaCell, type CellData } from '../model/types.js';
import type { SheetInspection } from '../write/package.js';

/** 相手側を採れない理由。 */
export type ConflictBlockReason = 'sheet-structure' | 'array-formula' | 'table-header' | 'unsafe-part';

/** 相手側を採れない所。col が -1 なら行（片側にしか無い行）。 */
export interface ConflictBlockedTarget {
  readonly row: number;
  readonly col: number;
  readonly reason: ConflictBlockReason;
}

export interface SheetConflictTargets {
  /** 両側にある行の値の違うセル（揃えた行, 列）の並び。 */
  readonly cells: number[];
  /** 片側にしか無い行（揃えた行）。 */
  readonly rows: number[];
  readonly blocked: ConflictBlockedTarget[];
  /** 両方を採用（相手側の行の挿入になる）を採れないなら、その理由。 */
  readonly bothBlocked: ConflictBlockReason | null;
}

function cellOf(sheet: SheetComparison, side: 'old' | 'new', row: number, col: number): CellData | undefined {
  if (row < 0) return undefined;
  const data = side === 'old' ? sheet.old?.data : sheet.new?.data;
  return data?.rows[row]?.cells.find((c) => c.col === col);
}

/**
 * 1 シートの「決めるべき所」と「相手側を採れない所」。
 *
 * `isBook` が偽（CSV）なら採れない所は無い（CSV はバイト列の継ぎ合わせで、どの行・欄も採れる）。
 * `inspection` は土台（自分側）のそのシートの様子。片側にしか無いシートでは無い。
 */
export function sheetConflictTargets(
  sheet: SheetComparison,
  sst: { readonly old: readonly string[]; readonly new: readonly string[] },
  inspection: SheetInspection | undefined,
  isBook: boolean,
): SheetConflictTargets {
  const cells: number[] = [];
  const rows: number[] = [];
  const blocked: ConflictBlockedTarget[] = [];
  const paired = sheet.old !== null && sheet.new !== null;
  const arrays = inspection?.arrayRanges ?? [];
  const headers = inspection?.tableHeaders ?? [];
  const unsafe = (inspection?.unsafeRelations.length ?? 0) > 0;

  // 揃えた行ごとの直前・直後の自分側の行（挿入点が配列数式の内側かを見る）
  let lastOurs = -1;
  const nextOurs = new Int32Array(sheet.oldRow.length + 1).fill(-1);
  for (let i = sheet.oldRow.length - 1, next = -1; i >= 0; i -= 1) {
    nextOurs[i] = next;
    const o = sheet.oldRow[i] ?? -1;
    if (o >= 0) next = o;
  }

  for (let i = 0; i < sheet.oldRow.length; i += 1) {
    const o = sheet.oldRow[i] ?? -1;
    const n = sheet.newRow[i] ?? -1;
    const state = sheet.rowState[i] ?? ROW_SAME;
    if (state === ROW_SAME) {
      if (o >= 0) lastOurs = o;
      continue;
    }
    if (o >= 0 && n >= 0 && state === ROW_CHANGED) {
      for (const col of changedColumns(sheet.old?.data?.rows[o]?.cells, sst.old, sheet.new?.data?.rows[n]?.cells, sst.new)) {
        cells.push(i, col);
        if (!isBook) continue;
        if (
          isArrayFormulaCell(cellOf(sheet, 'old', o, col)) ||
          isArrayFormulaCell(cellOf(sheet, 'new', n, col)) ||
          arrays.some((a) => o >= a.r1 && o <= a.r2 && col >= a.c1 && col <= a.c2)
        ) {
          blocked.push({ row: i, col, reason: 'array-formula' });
        } else if (headers.some((h) => h.row === o && col >= h.c1 && col <= h.c2)) {
          blocked.push({ row: i, col, reason: 'table-header' });
        }
      }
      lastOurs = o;
      continue;
    }
    // 片側にしか無い行
    rows.push(i);
    if (!isBook) {
      if (o >= 0) lastOurs = o;
      continue;
    }
    const after = nextOurs[i] ?? -1;
    if (!paired) {
      blocked.push({ row: i, col: -1, reason: 'sheet-structure' });
    } else if (unsafe) {
      blocked.push({ row: i, col: -1, reason: 'unsafe-part' });
    } else if (o >= 0 && headers.some((h) => h.row === o)) {
      blocked.push({ row: i, col: -1, reason: 'table-header' });
    } else if (
      o >= 0
        ? arrays.some((a) => o >= a.r1 && o <= a.r2)
        : arrays.some((a) => lastOurs >= a.r1 && after >= 0 && after <= a.r2)
    ) {
      blocked.push({ row: i, col: -1, reason: 'array-formula' });
    }
    if (o >= 0) lastOurs = o;
  }
  // 両方を採用は相手側の行の挿入になる。シートの追加・削除、行のずらし方が分からないシートでは採れない
  const bothBlocked: ConflictBlockReason | null = !isBook ? null : !paired ? 'sheet-structure' : unsafe ? 'unsafe-part' : null;
  return { cells, rows, blocked, bothBlocked };
}

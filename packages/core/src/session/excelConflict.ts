/*
 * Excel 差分モードのコンフリクトの採用（決定 34）の計画と組み立て。**作業スレッドの中で動く**（決定 36）。
 * 段を読み直して作業ツリーへ書くのは main 側（excelConflictWrite.ts）。index には触れない。
 *
 *   - ファイル単位（ブック・CSV）: 採る側をそのまま書く
 *       - CSV のマーカー方式 … 作業ツリーを読み直し、全ブロックをその側で解いたもの（git は 0）
 *       - 段の方式（ブック）  … 採る側の段を #49 で読み直したもの（1 プロセス）
 *   - セル・行・列単位:
 *       - CSV（マーカー方式） … 行ごとの採り方を決め、欄のバイト列を継ぎ合わせる
 *       - ブック（段の方式）  … 行の並び・行の対応を決め、自分側を土台に書き換える（docs/07-xlsx-cell-merge.md）
 *
 * renderer から受け取るのは**座標と側だけ**。本文は読み直したものから作る（決定 30 の採用・
 * hunk のステージと同じ。決定「やらないこと」のパッチ文字列の項）。書く直前に作業ツリー（ブックなら両側の段も）を
 * 読み直し、比較を作ったときと同じバイト列か照合する。
 */

import {
  XlsxMergeError,
  composeCsv,
  decodeCsv,
  encodeCsvField,
  mergeXlsx,
  sheetConflictTargets,
  splitCsvConflict,
  type CsvRowPlan,
  type OutRow,
  type SheetComparison,
  type XlsxSheetMerge,
} from '@feathertree/excel';
import { scanConflictMarkers } from '@feathertree/git';
import {
  SheetRules,
  blockedChoicesOf,
  choiceMapsOf,
  planSheet,
  type BlockReason,
  type BlockedTarget,
  type BothOrder,
  type ConflictChoices,
  type ConflictSide,
  type ConflictTargets,
} from '@feathertree/domain';
import { ConflictUnsupportedError, StaleDiffError } from './sessionErrors.js';
import { hashOf, type ExcelComparison, type ExcelConflict } from './excelView.js';
import { zlibDeflater, zlibInflater } from './zlibInflater.js';

/*
 * 採り方の型と規則は @feathertree/domain（renderer のプレビュー・未決定の数と同じもの）。
 * ここでは core の名前で別名にして、main・テストの参照を保つ。
 */
export type ExcelConflictSide = ConflictSide;

/** 両方を採用するときの並び（git の ours → theirs / theirs → ours）。docs/07 7.2。 */
export type ExcelBothOrder = BothOrder;

/**
 * セル・行・列単位の採り方。sheet は比較の中のシートの添字、行・列は揃えた座標。rest はブック全体に効く。
 * 優先順位は 両方を採用 > 打った値 > セル > 行 > 列 > 残りすべて（conflict-plan の SheetRules）。
 */
export type ExcelCellChoices = ConflictChoices;

export type ExcelResolveRequest =
  | { readonly kind: 'file'; readonly side: ExcelConflictSide }
  | { readonly kind: 'cells'; readonly choices: ExcelCellChoices };

export interface CsvPlanResult {
  readonly plans: readonly CsvRowPlan[];
  /** 決まっていない違い（セル、または片側にしか無い行）の数。 */
  readonly unresolved: number;
}

const NO_COLS: ReadonlySet<number> = new Set();

/** シートごとの採り方の規則。セル単位で採れない・衝突セルが上限を超えた比較では断る。 */
function rulesOf(view: ExcelComparison, choices: ExcelCellChoices): SheetRules[] {
  const targets = conflictTargetsOf(view);
  if (targets === null) {
    throw new ConflictUnsupportedError('違いが多すぎるため、セル単位では採用できません。ファイル単位で採用してください。');
  }
  const maps = choiceMapsOf(choices);
  return targets.map((t, s) => new SheetRules(s, t, maps));
}

/**
 * CSV の採り方を、出すレコードの並びにする（純関数）。シートは 1 枚（添字 0）。行の並びは planSheet（docs/07 7.2・7.3）。
 *
 *   - 両側にある値の違う行: 値の違う列が全部同じ側なら、その側のレコードを丸ごと使う（元のバイトのまま）。
 *     混ざれば欄を継ぎ合わせる。打った値はその欄を差し替える
 *   - それ以外の行（違いの無い行・両方を採用の版・採った片側だけの行）: その側のレコード。打った値があれば欄を差し替える
 */
export function planCsvResolution(
  view: ExcelComparison,
  choices: ExcelCellChoices,
  /** 打った値を欄にする（引用符と文字コード）。書けなければ null。 */
  encodeField: (text: string) => Uint8Array | null = () => null,
): CsvPlanResult {
  const sheet = view.comparison.sheets[0];
  const rules = rulesOf(view, choices)[0];
  if (sheet === undefined || rules === undefined || view.comparison.sheets.length !== 1) return { plans: [], unresolved: 0 };
  const plan = planSheet(rules, sheet);

  const encodeAll = (values: ReadonlyMap<number, string>): Map<number, Uint8Array> => {
    const out = new Map<number, Uint8Array>();
    for (const [col, text] of values) {
      const field = encodeField(text);
      if (field === null) throw new ConflictUnsupportedError('打った値に、このファイルの文字コードで書けない文字があります。');
      out.set(col, field);
    }
    return out;
  };

  const plans: CsvRowPlan[] = [];
  for (const r of plan.rows) {
    if (r.kind === 'undecided') continue;
    if (r.kind === 'cells') {
      if (r.undecidedCols.size > 0) continue;
      const edits = encodeAll(r.edits);
      if (edits.size > 0) plans.push({ kind: 'mixed', oursRow: r.row, theirsRow: r.theirsRow, theirsCols: r.theirsCols, edits });
      else if (r.theirsCols.size === 0) plans.push({ kind: 'ours', row: r.row });
      else if (r.wholeTheirs) plans.push({ kind: 'theirs', row: r.theirsRow });
      else plans.push({ kind: 'mixed', oursRow: r.row, theirsRow: r.theirsRow, theirsCols: r.theirsCols });
      continue;
    }
    if (r.edits.size === 0) {
      plans.push({ kind: r.side, row: r.row });
      continue;
    }
    const edits = encodeAll(r.edits);
    plans.push(
      r.side === 'ours'
        ? { kind: 'mixed', oursRow: r.row, theirsRow: -1, theirsCols: NO_COLS, edits }
        : { kind: 'mixed', oursRow: -1, theirsRow: r.row, theirsCols: NO_COLS, edits },
    );
  }
  return { plans, unresolved: plan.unresolved };
}

/** 画面に一覧で送る衝突セルの上限（ブック全体）。超えたら送らず、ファイル単位で採ってもらう。 */
export const MAX_CONFLICT_CELLS = 200_000;

export type ExcelBlockReason = BlockReason;
export type ExcelBlockedTarget = BlockedTarget;

/** 1 シートの「決めるべき所」と「相手側を採れない所」（conflict-plan の ConflictTargets）。 */
export type ExcelConflictTargets = ConflictTargets & { readonly bothBlocked: BlockReason | null };

const BLOCK_MESSAGE: Record<ExcelBlockReason, string> = {
  'sheet-structure': 'シートの追加・削除は相手側を採れません。ファイル単位で採用してください。',
  'array-formula': '配列数式・データテーブルに関わる所は相手側を採れません。ファイル単位で採用してください。',
  'table-header': 'テーブルの見出しは相手側を採れません。ファイル単位で採用してください。',
  'unsafe-part': 'このシートは行のずらし方が分からない部品（ピボット等）を持つため、行の挿入・削除はできません。ファイル単位で採用してください。',
};

/**
 * 1 シートの「決めるべき所」と「相手側を採れない所」。判定は excel 層の `sheetConflictTargets` の 1 か所
 * （docs/07 3.2）。ここは比較と土台の部品の様子を渡すだけ。
 */
function targetsOfSheet(view: ExcelComparison, sheet: SheetComparison, isBook: boolean): ExcelConflictTargets {
  const inspection =
    isBook && sheet.old !== null ? view.conflict?.inspection?.get(sheet.old.name.toLowerCase()) : undefined;
  const sst = { old: view.comparison.old?.sst ?? [], new: view.comparison.new?.sst ?? [] };
  return sheetConflictTargets(sheet, sst, inspection, isBook);
}

const targetsCache = new WeakMap<ExcelComparison, ExcelConflictTargets[] | null>();

/**
 * シートごとの「決めるべき所」と「相手側を採れない所」（決定 34）。セル単位で採れない比較・
 * 衝突セルが上限を超えたときは null。renderer が未決定の数・採れない理由を出すのにも使う。比較ごとに 1 回だけ作る。
 */
export function conflictTargetsOf(view: ExcelComparison): ExcelConflictTargets[] | null {
  if (targetsCache.has(view)) return targetsCache.get(view) ?? null;
  const out = buildTargets(view);
  targetsCache.set(view, out);
  return out;
}

function buildTargets(view: ExcelComparison): ExcelConflictTargets[] | null {
  const conflict = view.conflict;
  if (conflict?.cellResolvable !== true) return null;
  const isBook = conflict.source === 'stages';
  const out: ExcelConflictTargets[] = [];
  let total = 0;
  for (const sheet of view.comparison.sheets) {
    const t = targetsOfSheet(view, sheet, isBook);
    total += t.cells.length / 2;
    if (total > MAX_CONFLICT_CELLS) return null;
    out.push(t);
  }
  return out;
}

export interface XlsxPlanResult {
  readonly sheets: readonly XlsxSheetMerge[];
  readonly unresolved: number;
  /** 相手側を採れない所で相手側（打った値・両方を採用）が選ばれていれば、その理由。 */
  readonly blocked: string | null;
}

/**
 * ブックの採り方を、シートごとの行の並びと行の対応にする（docs/07 5.1）。行の並びは planSheet。
 *
 * 両側にある行は必ず出す（違う列のうち相手側を採ったものを差し替える）。片側にしか無い行は、
 * その行がある側を採れば出し、無い側を採れば出さない（自分側の行なら削除、相手側の行なら挿入しない）。
 */
export function planXlsxResolution(view: ExcelComparison, choices: ExcelCellChoices): XlsxPlanResult {
  const rules = rulesOf(view, choices);
  const first = blockedChoicesOf(rules).first;
  const sheets: XlsxSheetMerge[] = [];
  let unresolved = 0;

  view.comparison.sheets.forEach((sheet, s) => {
    const sheetRules = rules[s];
    if (sheetRules === undefined) return;
    if (sheet.old === null || sheet.new === null) {
      // 片側にしか無いシートは自分側のまま（相手側・両方を採用は採れない所として上で断る）
      unresolved += sheetRules.unresolved();
      return;
    }
    const plan = planSheet(sheetRules, sheet);
    unresolved += plan.unresolved;

    const oursCount = maxOf(sheet.oldRow) + 1;
    const theirsCount = maxOf(sheet.newRow) + 1;
    const oursNewIndex = new Int32Array(oursCount).fill(-1);
    const theirsNewIndex = new Int32Array(theirsCount).fill(-1);
    const rows: OutRow[] = [];
    for (const p of plan.rows) {
      const at = rows.length;
      if (p.kind === 'undecided') {
        // 決まっていない間は自分側のまま並べておく（行の対応を作るため。書き込みは unresolved で止まる）
        if (p.side === 'ours') {
          oursNewIndex[p.row] = at;
          rows.push({ kind: 'ours', row: p.row, theirsRow: -1, theirsCols: NO_COLS });
        }
        continue;
      }
      if (p.side === 'theirs') {
        theirsNewIndex[p.row] = at;
        rows.push({ kind: 'theirs', row: p.row, edits: p.edits });
        continue;
      }
      oursNewIndex[p.row] = at;
      if (p.theirsRow >= 0) theirsNewIndex[p.theirsRow] = at;
      rows.push({ kind: 'ours', row: p.row, theirsRow: p.theirsRow, theirsCols: p.theirsCols, edits: p.edits });
    }

    sheets.push({
      oursName: sheet.old.name,
      theirsName: sheet.new.name,
      rows: plan.touched ? rows : null,
      oursNewIndex,
      oursTailShift: rows.length - oursCount,
      theirsNewIndex,
      theirsTailShift: rows.length - theirsCount,
    });
  });
  return { sheets, unresolved, blocked: first === null ? null : BLOCK_MESSAGE[first.reason] };
}

/** 書き出す中身を組み立てる用意。`stages` の段を（その順に）読み直して `finish` に渡すと、バイト列になる。 */
export interface PreparedCompose {
  readonly stages: readonly ExcelConflictSide[];
  finish(stages: ReadonlyMap<ExcelConflictSide, Uint8Array>): Uint8Array;
}

/**
 * 採用の計画を立てる。**段を読み直す前に**、断るべきもの（決まっていない違い・採れない所）を断る。
 *
 *   - 両側を読む … マーカーの方式（CSV）は読み直した作業ツリー（`fresh`）のマーカーを解く（走査は git 層の 1 か所）。
 *                  段の方式（ブック・マーカーの読めない CSV）は採る側の段を #49 で読み直す
 *   - 計画する   … `planCsvResolution` / `planXlsxResolution`（行の並びは domain の planSheet）
 *   - 組み立てる … `composeCsv`（欄のバイト列の継ぎ合わせ）/ `mergeXlsx`（土台のブックの書き換え）
 *
 * 失敗の種類:
 *   - 作業ツリー（ブックなら両側の段も）が比較を作ったときと違う → StaleDiffError（取り直してからやり直す）
 *   - 削除された側の採用・セル単位で採れないファイル・決まっていない違い・相手側を採れない所 → ConflictUnsupportedError
 */
export function prepareCompose(view: ExcelComparison, request: ExcelResolveRequest, fresh: Uint8Array | null): PreparedCompose {
  const conflict = view.conflict;
  if (conflict === null) throw new ConflictUnsupportedError('このファイルは未マージではありません。');
  if (conflict.source === 'markers') {
    const bytes = composeFromMarkers(view, conflict, request, fresh);
    return { stages: [], finish: () => bytes };
  }
  if (request.kind === 'file') {
    const { side } = request;
    if ((side === 'ours' ? view.old : view.new).state === 'absent') {
      throw new ConflictUnsupportedError('この側ではファイルが削除されています。削除は差分モードで行ってください。');
    }
    return { stages: [side], finish: (stages) => stageOf(stages, side) };
  }

  const oursBook = view.old.workbook;
  const theirsBook = view.new.workbook;
  if (!conflict.cellResolvable || oursBook === null || theirsBook === null) throw cellsUnsupported();
  const plan = planXlsxResolution(view, request.choices);
  if (plan.unresolved > 0) throw unresolvedError(plan.unresolved);
  if (plan.blocked !== null) throw new ConflictUnsupportedError(plan.blocked);
  return {
    stages: ['ours', 'theirs'],
    finish: (stages) => {
      const ours = stageOf(stages, 'ours');
      const theirs = stageOf(stages, 'theirs');
      // 比較に使った両側（読み取り済みのブック）と、いま index にある両側が同じか
      if (hashOf(ours) !== conflict.stageHashes.ours || hashOf(theirs) !== conflict.stageHashes.theirs) {
        throw new StaleDiffError('index の自分側・相手側が表示中の内容と食い違っています。取り直してからやり直してください。');
      }
      try {
        return mergeXlsx({
          ours,
          theirs,
          oursBook,
          theirsBook,
          sheets: plan.sheets,
          inflate: zlibInflater,
          deflate: zlibDeflater,
        });
      } catch (err) {
        if (err instanceof XlsxMergeError) throw new ConflictUnsupportedError(err.message);
        throw err;
      }
    },
  };
}

function composeFromMarkers(
  view: ExcelComparison,
  conflict: ExcelConflict,
  request: ExcelResolveRequest,
  fresh: Uint8Array | null,
): Uint8Array {
  if (fresh === null) throw new StaleDiffError();
  const split = splitCsvConflict(fresh, scanConflictMarkers(fresh));
  if (split.kind !== 'split') throw new StaleDiffError();
  if (request.kind === 'file') return request.side === 'ours' ? split.ours : split.theirs;
  if (!conflict.cellResolvable) throw cellsUnsupported();
  // 打った値は、ファイルの文字コード（UTF-8 / Shift_JIS）で書く
  const encoding = decodeCsv(split.ours)?.encoding ?? null;
  const { plans, unresolved } = planCsvResolution(view, request.choices, (text) =>
    encoding === null ? null : encodeCsvField(text, encoding),
  );
  if (unresolved > 0) throw unresolvedError(unresolved);
  return composeCsv(split.ours, split.theirs, plans);
}

/** 段がもう無い（比較を作った後に index が動いた）なら、表示が古い。 */
function stageOf(stages: ReadonlyMap<ExcelConflictSide, Uint8Array>, side: ExcelConflictSide): Uint8Array {
  const bytes = stages.get(side);
  if (bytes === undefined) throw new StaleDiffError();
  return bytes;
}

function cellsUnsupported(): ConflictUnsupportedError {
  return new ConflictUnsupportedError('このファイルはセル単位では採用できません。ファイル単位で採用してください。');
}

/** 配列の最大値（空なら -1）。100 万行あるので展開して Math.max に渡さない。 */
function maxOf(values: Int32Array): number {
  let max = -1;
  for (const v of values) if (v > max) max = v;
  return max;
}

function unresolvedError(count: number): ConflictUnsupportedError {
  return new ConflictUnsupportedError(`まだ決めていない違いが ${String(count)} 件あります。すべて決めてから書き込んでください。`);
}

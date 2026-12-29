import { EXCEL_LIMITS, type ExcelHandle, type ExcelSheetHead, type RepositorySession } from '@feathertree/core';
import { HandlerError } from '../errors.js';
import {
  EXCEL_ROW_PAGE_LIMIT,
  toCellDetailDto,
  toExcelFileListDto,
  toExcelViewDto,
  toRowDiffDto,
  toRowPageDto,
  toSheetLayoutDto,
} from './excelDto.js';
import { validResolution } from './excelValidation.js';
import type { Host } from '../host/host.js';
import { clampIndex } from '../host/validation.js';
import type { Handlers } from './types.js';

const STALE = '表示中の Excel の比較が古くなっています。取り直してください。';

/**
 * Excel 差分（決定 33 / 対応表 #49）と、未マージの Excel / CSV の採用（決定 34）。
 *
 * getView / getRowDiff だけが git（#49）を打ちうる。getSheet 以降は合言葉で引いた比較（作業スレッドが持つ。決定 36）に
 * 聞くだけなので git は 0 プロセス。比較の組み立ては**セッションごとに最新の要求だけが生きる**
 * （別のファイルを選び直すと、前のファイルの #49 と解析を core が止め、止めた側の応答は cancelled で返る）。
 */
export function excelHandlers(host: Host): Handlers<'excel'> {
  /** 比較を合言葉で引く。作り直されていれば diff-stale（renderer は getView から取り直す）。 */
  const requireComparison = (session: RepositorySession, token: string): ExcelHandle => {
    const view = session.excelByToken(token);
    if (view === null) throw new HandlerError({ kind: 'diff-stale', message: STALE });
    return view;
  };

  /** シートの鍵を照合する（renderer から来た数値をそのまま添字に使わない）。 */
  const requireSheet = (view: ExcelHandle, sheet: number): ExcelSheetHead => {
    const found = view.head.sheets[sheet];
    if (found === undefined) throw new HandlerError({ kind: 'internal', message: 'シートの指定が不正です。' });
    return found;
  };

  /** 比較に聞く。答えを待つ間に手放された（作業スレッドが止まった）なら、古い比較に聞いたのと同じ diff-stale。 */
  const ask = async <T>(session: RepositorySession, token: string, answer: Promise<T>): Promise<T> => {
    try {
      return await answer;
    } catch (err) {
      requireComparison(session, token);
      throw err;
    }
  };

  return {
    listFiles: ({ session }) => toExcelFileListDto(host.session(session).listExcelFiles()),

    getView: async ({ session, path, commit }, ctx) => {
      const target = host.session(session);
      host.inRoot(target, path);
      if (commit !== undefined) {
        if (commit.origPath !== null) host.inRoot(target, commit.origPath);
        return toExcelViewDto(await target.getExcelCommitComparison(path, commit, ctx.signal));
      }
      return toExcelViewDto(await target.getExcelComparison(path, ctx.signal));
    },

    getSheet: async ({ session, token, sheet }) => {
      const target = host.session(session);
      const view = requireComparison(target, token);
      const { index } = requireSheet(view, sheet);
      const layout = await ask(target, token, view.layout(index));
      if (layout === null) throw new HandlerError({ kind: 'internal', message: 'シートの指定が不正です。' });
      return toSheetLayoutDto(token, index, layout);
    },

    getRows: async ({ session, token, sheet, start, count }) => {
      const target = host.session(session);
      const view = requireComparison(target, token);
      const { index, rowCount } = requireSheet(view, sheet);
      const from = clampIndex(start, 0, Math.max(0, rowCount));
      const take = clampIndex(count, 1, EXCEL_ROW_PAGE_LIMIT);
      return toRowPageDto(token, index, from, await ask(target, token, view.rows(index, from, take)));
    },

    getCell: async ({ session, token, sheet, row, col }) => {
      const target = host.session(session);
      const view = requireComparison(target, token);
      const { index, rowCount } = requireSheet(view, sheet);
      if (row >= rowCount || col >= EXCEL_LIMITS.maxColumns) {
        throw new HandlerError({ kind: 'internal', message: 'セルの指定が不正です。' });
      }
      return toCellDetailDto(await ask(target, token, view.cell(index, row, col)), row, col);
    },

    getRowDiff: async ({ session, path }, ctx) => {
      const target = host.session(session);
      host.inRoot(target, path);
      const view = await target.getExcelComparison(path, ctx.signal);
      return toRowDiffDto(view, await view.rowDiff(host.deps.settings.current.preferences.diffContextLines));
    },

    /*
     * コンフリクトの採用。作業ツリーへ書き戻すだけで index には触れないので、status は取り直さない（決定 30 と同じ）。
     *
     * 確認は**段の方式で、作業ツリーが自分側・相手側・前回の自分の書き出しのどれとも違うとき**（確かめられないときを含む）
     * だけ（Unity と同じ。論点 8）。判定は全形式で共通の骨格（core の session/conflict/）が持ち、確認が要るときだけ
     * ここへ聞きに来る。比較を作ってから作業ツリーが変わっていれば、core が書く直前の照合で diff-stale にする。
     */
    resolveConflict: async ({ session, path, token, resolution }, ctx) => {
      const target = host.session(session);
      const gated = await host.conflictTarget(target, path);
      const view = requireComparison(target, token);
      if (view.path !== path || view.head.conflict === null) {
        throw new HandlerError({ kind: 'diff-stale', message: STALE });
      }
      // 座標の範囲は、表示中の比較（シートの大きさ）と突き合わせて初めて決まる
      const request = validResolution(resolution, view.head.sheets);
      const revs = await target.resolveExcelConflict(gated, view, request, {
        signal: ctx.signal,
        confirm: (action) => ctx.requireConfirmed(action),
      });
      return { revs };
    },

    /*
     * 抱えている比較を手放す（決定 33）。組み立て中のもの（LFS のダウンロードを含む）も止める。
     * **いつ手放すかは renderer が決める**（Excel の比較を使う画面を離れたとき）。以前は main が設定の
     * `viewMode` の変化から推測していたが、画面のモードは renderer のものなので、main は読まない。
     */
    release: () => {
      for (const session of host.deps.sessions()?.all() ?? []) session.releaseExcel();
      return null;
    },
  };
}

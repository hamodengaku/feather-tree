import {
  EXCEL_LIMITS,
  geometryOf,
  rowDiffOf,
  type ExcelComparison,
  type RepositorySession,
  type SheetComparison,
} from '@feathertree/core';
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
import type { Ctx, Host } from '../host/host.js';
import { clampIndex } from '../host/validation.js';
import type { Handlers } from './types.js';

const STALE = '表示中の Excel の比較が古くなっています。取り直してください。';

/**
 * Excel 差分（決定 33 / 対応表 #49）と、未マージの Excel / CSV の採用（決定 34）。
 *
 * getView / getRowDiff だけが git（#49）を打ちうる。getSheet 以降は合言葉で引いたキャッシュから組むので
 * git は 0 プロセス。
 */
export function excelHandlers(host: Host): Handlers<'excel'> {
  /**
   * 比較の組み立て（getView / getRowDiff）は**セッションごとに最新の要求だけを生かす**（決定 33）。
   *
   * 別のファイルを選び直したら、前のファイルの #49（LFS の実体のダウンロードを含みうる）を止める。
   * 置き去りにすると、見なくなったファイルのために git-lfs が走り続ける。
   * 止めた側の応答は cancelled で返り、renderer は世代で捨てる。
   */
  const latest = new Map<string, AbortController>();
  const latestOnly = async <T>(id: string, ctx: Ctx, run: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    latest.get(id)?.abort();
    const own = new AbortController();
    latest.set(id, own);
    const relay = (): void => own.abort();
    ctx.signal.addEventListener('abort', relay, { once: true });
    try {
      return await run(own.signal);
    } finally {
      ctx.signal.removeEventListener('abort', relay);
      if (latest.get(id) === own) latest.delete(id);
    }
  };

  /** 比較を合言葉で引く。作り直されていれば diff-stale（renderer は getView から取り直す）。 */
  const requireComparison = (session: RepositorySession, token: string): ExcelComparison => {
    const view = session.excelByToken(token);
    if (view === null) throw new HandlerError({ kind: 'diff-stale', message: STALE });
    return view;
  };

  /** シートの鍵を照合する（renderer から来た数値をそのまま添字に使わない）。 */
  const requireSheet = (view: ExcelComparison, sheet: number): SheetComparison => {
    const found = view.comparison.sheets[sheet];
    if (found === undefined) throw new HandlerError({ kind: 'internal', message: 'シートの指定が不正です。' });
    return found;
  };

  const handlers: Omit<Handlers<'excel'>, 'release'> = {
    listFiles: ({ session }) => toExcelFileListDto(host.session(session).listExcelFiles()),

    getView: async ({ session, path }, ctx) => {
      const target = host.session(session);
      host.inRoot(target, path);
      const view = await latestOnly(session, ctx, (signal) => target.getExcelComparison(path, signal));
      return toExcelViewDto(view);
    },

    getSheet: ({ session, token, sheet }) => {
      const view = requireComparison(host.session(session), token);
      const target = requireSheet(view, sheet);
      const geometry = geometryOf(view, target.index);
      if (geometry === null) throw new HandlerError({ kind: 'internal', message: 'シートの指定が不正です。' });
      return toSheetLayoutDto(
        token,
        target.index,
        geometry,
        view.old.workbook?.styles ?? null,
        view.new.workbook?.styles ?? null,
      );
    },

    getRows: ({ session, token, sheet, start, count }) => {
      const view = requireComparison(host.session(session), token);
      const target = requireSheet(view, sheet);
      const from = clampIndex(start, 0, Math.max(0, target.oldRow.length));
      const take = clampIndex(count, 1, EXCEL_ROW_PAGE_LIMIT);
      return toRowPageDto(view, target, from, take, EXCEL_LIMITS.maxColumns);
    },

    getCell: ({ session, token, sheet, row, col }) => {
      const view = requireComparison(host.session(session), token);
      const target = requireSheet(view, sheet);
      if (row >= target.oldRow.length || col >= EXCEL_LIMITS.maxColumns) {
        throw new HandlerError({ kind: 'internal', message: 'セルの指定が不正です。' });
      }
      return toCellDetailDto(view, target, row, col);
    },

    getRowDiff: async ({ session, path }, ctx) => {
      const target = host.session(session);
      host.inRoot(target, path);
      const view = await latestOnly(session, ctx, (signal) => target.getExcelComparison(path, signal));
      return toRowDiffDto(view, rowDiffOf(view, host.deps.settings.current.preferences.diffContextLines));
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
      if (view.path !== path || view.conflict === null) {
        throw new HandlerError({ kind: 'diff-stale', message: STALE });
      }
      // 座標の範囲は、表示中の比較（シートの大きさ）と突き合わせて初めて決まる
      const request = validResolution(resolution, view.comparison.sheets);
      const revs = await target.resolveExcelConflict(gated, view, request, {
        signal: ctx.signal,
        confirm: (action) => ctx.requireConfirmed(action),
      });
      return { revs };
    },
  };

  /*
   * 抱えている比較を手放す（決定 33）。組み立て中のもの（LFS のダウンロードを含む）も止める。
   * **いつ手放すかは renderer が決める**（Excel の比較を使う画面を離れたとき）。以前は main が設定の
   * `viewMode` の変化から推測していたが、画面のモードは renderer のものなので、main は読まない。
   */
  const releaseAll = (): void => {
    for (const session of host.deps.sessions()?.all() ?? []) session.releaseExcel();
    for (const controller of latest.values()) controller.abort();
  };

  return {
    ...handlers,
    release: () => {
      releaseAll();
      return null;
    },
  };
}

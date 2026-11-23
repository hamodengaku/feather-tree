import type { ExcelResolveRequestDto } from '@feathertree/ipc';
import { ExcelState } from '../lib/excelState.svelte.js';
import type { RepoPort } from './ports.js';

/**
 * Excel 差分モード（決定 33・34）。表示の状態（`ExcelState`）を、このタブのセッションと世代につなぐ。
 *
 * **モードが見えているときだけ取る。** 比較は作業ツリーと HEAD（未マージなら index の段）の中身から作るので、
 * 世代は「作業ツリーの世代」。進んだら一覧と選んでいるファイルを取り直す（シート・選択・スクロールは保つ）。
 */
export class ExcelStore extends ExcelState {
  readonly #repo: RepoPort;
  /** いま出しているものを取ったときの世代。null なら、まだ合わせていない。 */
  #syncedRev: number | null = null;

  constructor(repo: RepoPort) {
    const { api } = repo.shell;
    super(
      {
        listFiles: () => api.excel.listFiles({ session: repo.sessionId }),
        getView: (path) => api.excel.getView({ session: repo.sessionId, path }),
        getSheet: (token, sheet) => api.excel.getSheet({ session: repo.sessionId, token, sheet }),
        getRows: (token, sheet, start, count) => api.excel.getRows({ session: repo.sessionId, token, sheet, start, count }),
        getCell: (token, sheet, row, col) => api.excel.getCell({ session: repo.sessionId, token, sheet, row, col }),
      },
      () => repo.id,
      (error, sessionId) => repo.shell.log(error, sessionId),
    );
    this.#repo = repo;
  }

  /** 出しているものを、世代に合わせる（Excel 差分モードが呼ぶ）。 */
  async sync(): Promise<void> {
    if (this.#repo.id === null) return;
    const rev = this.#repo.revs.worktree;
    const stale = this.#syncedRev !== null && this.#syncedRev !== rev && this.filesLoaded;
    this.#syncedRev = rev;
    // 世代が進んだ: 一覧と選んでいるファイルを取り直す（main は HEAD 側を #49 で読み直す）
    if (stale) await this.reload();
    else await this.ensure();
  }

  /**
   * Excel のコンフリクトを採用して作業ツリーへ書き戻す（決定 34）。index には触れない。
   *
   * 送るのは座標と側だけ（本文は main が読み直したものから作る）。作業ツリーがどちらの側とも違うときの採用は
   * main が確認を求めてくる。書くと作業ツリーの世代が進むので、比較が作り直される。
   */
  async resolveConflict(resolution: ExcelResolveRequestDto['resolution']): Promise<void> {
    const view = this.view;
    if (view === null || (view.conflict ?? null) === null) return;
    const { path, token } = view;
    await this.#repo.operate(() =>
      this.#repo.shell.api.excel.resolveConflict({ session: this.#repo.sessionId, path, token, resolution }),
    );
  }
}

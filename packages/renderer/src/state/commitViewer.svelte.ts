import { ExcelState } from '../lib/excelState.svelte.js';
import { viewerKindOf, type ViewerKind } from '../lib/viewerKind.js';
import type { RepoPort } from './ports.js';
import { UnityStore } from './unity.svelte.js';

/** コミットの中で選んでいるファイル。 */
export interface CommitFile {
  readonly oid: string;
  readonly path: string;
  /** 名前を変えたファイルの元のパス。 */
  readonly origPath: string | null;
}

/**
 * コミットの「変更」タブの右側を、Unity / Excel の画面で見せる（決定 38）。
 *
 * 中身の状態は作業ツリーのモードと同じ部品（`UnityStore` / `ExcelState`）で、見る対象だけをここから渡す。
 * **見えているものだけを取る。** プレーン表示の間は #48・#49 を打たず、Unity / Excel の間は #36 を打たない
 * （後者は `ChangeSet` の `wantsDiff` が見る）。
 */
export class CommitViewer {
  readonly #repo: RepoPort;
  readonly #file: () => CommitFile | null;
  readonly unity: UnityStore;
  readonly excel: ExcelState;
  /** Excel の状態が、どのファイルのものか（同じパスでもコミットが違えば別物）。 */
  #excelKey: string | null = null;
  /** main に開かせたままの種類。 */
  #held: ViewerKind | null = null;

  constructor(repo: RepoPort, file: () => CommitFile | null) {
    this.#repo = repo;
    this.#file = file;
    const { api } = repo.shell;
    this.unity = new UnityStore(repo, {
      file: () => {
        const at = this.mode === 'unity' ? file() : null;
        return at === null
          ? null
          : { path: at.path, staged: false, commit: { oid: at.oid, origPath: at.origPath } };
      },
      // コミットの中身は変わらないので、作業ツリーの世代を見ない
      stamp: () => '',
      visible: () => repo.shell.viewMode === 'log',
    });
    this.excel = new ExcelState(
      {
        // 一覧は「変更」タブの左側が持つ。ここからは聞かない
        listFiles: () => Promise.resolve({ ok: true, value: { entries: [], truncated: false } }),
        getView: (path) => {
          const at = file();
          return api.excel.getView({
            session: repo.sessionId,
            path,
            ...(at === null ? {} : { commit: { oid: at.oid, origPath: at.origPath } }),
          });
        },
        getSheet: (token, sheet) => api.excel.getSheet({ session: repo.sessionId, token, sheet }),
        getRows: (token, sheet, start, count) => api.excel.getRows({ session: repo.sessionId, token, sheet, start, count }),
        getCell: (token, sheet, row, col) => api.excel.getCell({ session: repo.sessionId, token, sheet, row, col }),
      },
      () => repo.id,
      (error, sessionId) => repo.shell.log(error, sessionId),
      'commit',
    );
  }

  /** 選んでいるファイルを見られる専用の画面。無ければ null。 */
  get kind(): ViewerKind | null {
    const file = this.#file();
    return file === null ? null : viewerKindOf(file.path);
  }

  /** いまの見せ方。 */
  get mode(): 'plain' | ViewerKind {
    const kind = this.kind;
    return kind === null || this.#repo.shell.commitPlain[kind] ? 'plain' : kind;
  }

  /** 見せ方と選択に合わせる。見せなくなったほうは手放す。 */
  async sync(): Promise<void> {
    const mode = this.mode;
    this.#letGo(mode === 'plain' ? null : mode);
    const file = this.#file();
    if (mode === 'plain' || file === null) return;
    this.#held = mode;
    if (mode === 'unity') {
      await this.unity.sync();
      return;
    }
    const key = JSON.stringify([file.oid, file.origPath, file.path]);
    if (this.#excelKey !== key) {
      this.excel.reset();
      this.#excelKey = key;
    }
    await this.excel.select(file.path);
  }

  /** すべて手放す（コミットログモードを離れた）。main の読み取りも止める。 */
  release(): void {
    this.#letGo(null);
  }

  /** タブを閉じた。main の側はセッションごと片付くので、画面の状態だけを捨てる。 */
  dispose(): void {
    this.#held = null;
    this.#clear(null);
  }

  #letGo(keep: ViewerKind | null): void {
    const held = this.#held;
    if (held !== null && held !== keep) {
      this.#held = null;
      if (held === 'unity') void this.#repo.shell.api.unity.release();
      else void this.#repo.shell.api.excel.release();
    }
    this.#clear(keep);
  }

  #clear(keep: ViewerKind | null): void {
    if (keep !== 'unity') this.unity.release();
    if (keep !== 'excel') {
      this.excel.reset();
      this.#excelKey = null;
    }
  }
}

import type { CommitSummaryDto } from '@feathertree/ipc';
import { ChangeSet } from './changeSet.svelte.js';
import { CommitViewer, type CommitFile } from './commitViewer.svelte.js';
import type { RepoPort } from './ports.js';

/**
 * コミットログ（決定 27。対応表 #20 / #21 / #36）。
 *
 * **履歴は、コミットログモードが見えているときだけ取る**（見えていないもののために git を起動しない）。
 * 操作で履歴が古くなると main が `log` の世代を進めるので、見えていればその場で取り直し、
 * 見えていなければ世代だけ覚えておいて、モードに入ったときに取り直す。
 */
export class LogStore {
  readonly #repo: RepoPort;

  /** 取得済みのコミット。新しい順。追加ページは末尾に足す（#20 を skip 付きで呼ぶ）。 */
  commits = $state<readonly CommitSummaryDto[]>([]);
  loading = $state(false);
  /** これ以上のページが無い（最後の応答が 1 ページの件数に満たなかった）。 */
  complete = $state(false);
  /** 選択中のコミットの oid。 */
  selectedCommit = $state<string | null>(null);
  detailTab = $state<'info' | 'changes'>('info');
  /** 選んだコミットの変更ファイルと、その中の 1 ファイルの diff。 */
  readonly detail: ChangeSet<string>;
  /** その 1 ファイルを Unity / Excel の画面で見せる（決定 38）。 */
  readonly viewer: CommitViewer;

  /**
   * いま持っている履歴の鍵（世代と範囲）。null なら持っていない。
   * 範囲（`--all` か HEAD か）と 1 ページの件数は好みなので、変わったら取り直す。
   */
  #loadedStamp: string | null = null;
  /** 取得の世代。追い越された応答を捨てる。描画に使わないので反応的にしない。 */
  #seq = 0;

  constructor(repo: RepoPort) {
    this.#repo = repo;
    const { api } = repo.shell;
    this.detail = new ChangeSet<string>({
      keyOf: (oid) => oid,
      files: (oid) => api.log.commitFiles({ session: repo.sessionId, oid }),
      diff: (oid, path) => api.log.commitDiff({ session: repo.sessionId, oid, path }),
      wantsDiff: () => this.viewer.mode === 'plain',
      onError: (error) => repo.shell.report(error, repo.id),
    });
    this.viewer = new CommitViewer(repo, () => this.#selectedFile);
  }

  /** 「変更」タブで選んでいるファイル。 */
  get #selectedFile(): CommitFile | null {
    const { subject, selectedPath: path, files } = this.detail;
    if (subject === null || path === null) return null;
    return { oid: subject, path, origPath: files.find((f) => f.path === path)?.origPath ?? null };
  }

  get #stamp(): string {
    const preferences = this.#repo.shell.preferences;
    return [this.#repo.revs.log, preferences?.logCurrentBranchOnly ?? false, this.#pageSize].join(':');
  }

  get #pageSize(): number {
    return this.#repo.shell.preferences?.logPageSize ?? 200;
  }

  /** 履歴を、世代と範囲に合わせる（コミットログモードが呼ぶ）。合っていれば何もしない。 */
  async sync(): Promise<void> {
    if (this.#repo.id === null) return;
    if (this.#loadedStamp !== this.#stamp) await this.#loadFirstPage();
    // ほかのモードにいる間に手放したものを取り直す（出していれば何もしない）
    if (this.#repo.active) await this.viewer.sync();
  }

  /** 次に見せるときに取り直させる（「更新」を押したとき。履歴は main が中身を持たないので、世代が進まない）。 */
  invalidate(): void {
    this.#loadedStamp = null;
  }

  /** 履歴を 1 ページ目から取り直す（見えているときだけ意味がある）。 */
  async reload(): Promise<void> {
    this.invalidate();
    await this.sync();
  }

  /** 履歴の取り直し（1 ページ目から）。選択していたコミットは消える。 */
  async #loadFirstPage(): Promise<void> {
    const session = this.#repo.sessionId;
    const stamp = this.#stamp;
    const seq = (this.#seq += 1);
    this.loading = true;
    try {
      const result = await this.#repo.shell.api.log.getPage({ session, skip: 0 });
      if (seq !== this.#seq) return;
      if (!this.#repo.shell.check(result, session)) return;
      this.selectedCommit = null;
      this.detail.clear();
      this.detailTab = 'info';
      this.commits = [...result.value];
      this.complete = result.value.length < this.#pageSize;
      this.#loadedStamp = stamp;
    } finally {
      if (seq === this.#seq) this.loading = false;
    }
  }

  /** スクロールが末尾に届いたときの追加読み込み。skip は取得済みの件数そのもの（#20 の --skip）。 */
  async loadMore(): Promise<void> {
    const session = this.#repo.id;
    if (session === null || this.loading || this.complete) return;
    const skip = this.commits.length;
    const seq = (this.#seq += 1);
    this.loading = true;
    try {
      const result = await this.#repo.shell.api.log.getPage({ session, skip });
      // 追い越し（1 ページ目から取り直した）の応答は捨てる
      if (seq !== this.#seq || this.commits.length !== skip) return;
      if (!this.#repo.shell.check(result, session)) return;
      this.commits = [...this.commits, ...result.value];
      if (result.value.length < this.#pageSize) this.complete = true;
    } finally {
      if (seq === this.#seq) this.loading = false;
    }
  }

  /** コミットを選ぶ。変更ファイル一覧（#21）を 1 回だけ取る。 */
  async select(oid: string): Promise<void> {
    if (this.#repo.id === null || this.selectedCommit === oid) return;
    this.selectedCommit = oid;
    const files = this.detail.show(oid);
    // 前のコミットのファイルの選択は外れている。一覧を待たずに手放す
    await Promise.all([files, this.viewer.sync()]);
  }

  /** 「変更」タブでファイルを選ぶ。いまの見せ方に要るものだけを取る。 */
  async selectFile(path: string): Promise<void> {
    await Promise.all([this.detail.selectPath(path), this.viewer.sync()]);
  }

  /** 見せ方を切り替える（決定 38）。同じ種類のファイルでは、次からもその見せ方で開く。 */
  async setPlain(plain: boolean): Promise<void> {
    const kind = this.viewer.kind;
    if (kind === null) return;
    this.#repo.shell.commitPlain[kind] = plain;
    await Promise.all([this.detail.syncDiff(), this.viewer.sync()]);
  }

  /** コミットログモードを離れた。重いものを手放す（選択は残し、戻ったときに取り直す）。 */
  release(): void {
    this.viewer.release();
  }

  dispose(): void {
    this.#seq += 1;
    this.detail.clear();
    this.viewer.dispose();
  }
}

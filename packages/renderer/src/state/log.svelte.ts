import type { CommitSummaryDto } from '@feathertree/ipc';
import { ChangeSet } from './changeSet.svelte.js';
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
      onError: (error) => repo.shell.report(error, repo.id),
    });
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
    if (this.#loadedStamp === this.#stamp) return;
    await this.#loadFirstPage();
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
    await this.detail.show(oid);
  }

  dispose(): void {
    this.#seq += 1;
    this.detail.clear();
  }
}

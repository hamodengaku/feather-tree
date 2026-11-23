import type { BranchDto, GitIdentityDto } from '@feathertree/ipc';
import { planCurrentBranchSeed } from '../lib/branchTree.js';
import { Resource } from '../lib/resource.svelte.js';
import type { RepoPort } from './ports.js';

const EMPTY_BRANCHES: readonly BranchDto[] = [];
const EMPTY_NAMES: readonly string[] = [];

/**
 * ブランチとリモート（main のスナップショットを読むだけで、git は動かない）、
 * それらに対する操作、リポジトリ別の設定（SSH 鍵・ブランチペインの展開・コミット情報）。
 */
export class RefsStore {
  readonly #repo: RepoPort;
  /** ブランチ一覧（ローカル・リモートの両方）。世代は `branches`。 */
  readonly #branches: Resource<'all', readonly BranchDto[]>;
  /** リモート名の一覧。世代は `remotes`。 */
  readonly #remotes: Resource<'all', readonly string[]>;

  constructor(repo: RepoPort) {
    this.#repo = repo;
    const { api } = repo.shell;
    this.#branches = new Resource({ fetch: () => api.branch.list({ session: repo.sessionId }) });
    this.#remotes = new Resource({ fetch: () => api.remote.list({ session: repo.sessionId }) });
  }

  get branches(): readonly BranchDto[] {
    return this.#branches.value ?? EMPTY_BRANCHES;
  }

  /** リモート名の一覧。プッシュ／フェッチ先の選択に使う。 */
  get remotes(): readonly string[] {
    return this.#remotes.value ?? EMPTY_NAMES;
  }

  /** 一覧を世代に合わせる。リポジトリ別の設定は、最初の 1 回だけ読む（書くのはこのアプリだけ）。 */
  async sync(): Promise<void> {
    if (this.#repo.id === null) return;
    const { revs } = this.#repo;
    await Promise.all([
      this.#branches.ensure('all', String(revs.branches)),
      this.#remotes.ensure('all', String(revs.remotes)),
      this.#loadSettings(),
    ]);
    this.#seedCurrentBranch();
  }

  /** 今いるブランチ名。detached HEAD やリポジトリ未取得では null（作成の起点に使えない）。 */
  get currentBranch(): string | null {
    const head = this.#repo.tree.summary?.head ?? null;
    if (head === null || head.detached) return null;
    return head.branch;
  }

  /**
   * HEAD が指しているコミットの件名。無ければ null。出すのはリポジトリタブ（決定 24）だけ。
   *
   * 出所は取得済みのブランチ一覧（対応表 #3 の `%(contents:subject)`）なので git は増えない。
   * **どのブランチかは一覧の `isHead` ではなく、status 由来の `currentBranch` で決める。**
   * ブランチ切替の直後は一覧を取り直さない（#12 → #2）ので、一覧側の `isHead` は古いままになる。
   */
  get headSubject(): string | null {
    const head = this.#repo.tree.summary?.head ?? null;
    if (head === null || head.oid === null) return null;

    const current = this.currentBranch;
    if (current !== null) {
      return this.branches.find((b) => !b.isRemote && b.shortName === current)?.subject ?? null;
    }
    // detached HEAD。`*` 印の付く ref が無いので oid の一致で探す
    return this.branches.find((b) => b.oid === head.oid)?.subject ?? null;
  }

  get #api() {
    return this.#repo.shell.api;
  }

  /* ---------------------------------------------------------------- ブランチの操作 */

  /**
   * ブランチのダブルクリックによる切替。確認不要（決定: ブランチ移動は無確認）。
   * リモートブランチを渡すと main が取り出す（対応表 #47。ローカル枝が 1 本増える）。
   * 一覧と履歴の読み直しは書かない（main が進めた世代に従って、見せているものだけが読み直される）。
   */
  async switchBranch(name: string): Promise<void> {
    await this.#repo.operate(() => this.#api.branch.switch({ session: this.#repo.sessionId, name }));
  }

  /**
   * ブランチの新規作成（起点から分岐して切替まで）。確認不要・push はしない。
   *
   * @returns 作れたら true（呼び出し元はこれでダイアログを閉じるかどうかを決める）。
   */
  createBranch(name: string, startPoint: string): Promise<boolean> {
    return this.#repo.operate(() => this.#api.branch.create({ session: this.#repo.sessionId, name, startPoint }));
  }

  /**
   * ローカルブランチを削除する（対応表 #16。リモートには触れない）。
   * マージ済みなら確認なしで消える。未マージなら main が確認を求める。
   */
  async deleteBranch(name: string): Promise<void> {
    await this.#repo.operate(() => this.#api.branch.delete({ session: this.#repo.sessionId, name }));
  }

  /**
   * 現在のブランチへ取り込む（対応表 #35）。確認が必要（決定 16。判定は main）。
   * 競合で失敗したときも、main が status の世代を進めて知らせてくるので、競合したファイルが一覧に出る。
   */
  async mergeBranch(name: string): Promise<void> {
    await this.#repo.operate(() => this.#api.branch.merge({ session: this.#repo.sessionId, name }));
  }

  /**
   * 「マージをキャンセル」（対応表 #51。Unity モード・Excel 差分モードで共有。決定 32・34）。確認が必要。
   */
  async abortMerge(): Promise<void> {
    await this.#repo.operate(() => this.#api.branch.abortMerge({ session: this.#repo.sessionId }));
  }

  /* ---------------------------------------------------------------- リモートの操作（対応表 #22〜#25。確認は不要） */

  async fetch(remote: string): Promise<void> {
    await this.#repo.operate(() => this.#api.remote.fetch({ session: this.#repo.sessionId, remote }));
  }

  async pull(): Promise<void> {
    await this.#repo.operate(() => this.#api.remote.pull({ session: this.#repo.sessionId }));
  }

  /**
   * setUpstream が真なら対応表 #25（上流を張りながらプッシュ）。
   *
   * @returns 成功したら true（失敗したらダイアログを閉じず、条件を変えて再試行させる）。
   */
  push(remote: string, branch: string, setUpstream: boolean): Promise<boolean> {
    return this.#repo.operate(() =>
      this.#api.remote.push({ session: this.#repo.sessionId, remote, branch, setUpstream }),
    );
  }

  /* ---------------------------------------------------------------- リポジトリ別の設定 */

  /*
   * このリポジトリの値（SSH 鍵・ブランチペインの展開）。**2 つは別々に持つ**——片方を書き換えるときに、
   * まだ読み終えていないもう片方を既定値で上書きしないため（1 つのまとまりで持つと、設定を読む前に
   * フォルダを開いたとき、手元の SSH 鍵の表示が「未登録」に化ける）。
   */
  #sshKeyPath = $state<string | null>(null);
  /** 展開中のフォルダ。null は「まだ読んでいない」。 */
  #expanded = $state<readonly string[] | null>(null);
  #settingsLoaded = $state(false);
  #settingsRequested = false;

  async #loadSettings(): Promise<void> {
    if (this.#settingsRequested) return;
    this.#settingsRequested = true;
    const result = await this.#api.settings.repository({ session: this.#repo.sessionId });
    if (!result.ok) {
      // 読めなかったら、次の機会にもう一度読む
      this.#settingsRequested = false;
      return;
    }
    this.#sshKeyPath = result.value.sshKeyPath;
    // 読んでいる間に利用者が開閉していたら、そちらが新しい
    this.#expanded ??= result.value.branchExpanded;
    this.#settingsLoaded = true;
  }

  /** リポジトリ別の設定を読み終えたか。読む前に「現在のブランチまでの経路」を開くと、保存してある展開を捨ててしまう。 */
  get settingsLoaded(): boolean {
    return this.#settingsLoaded;
  }

  /**
   * 現在のブランチへの経路を開いた（開く必要が無かったと確かめた）「タブ × ブランチ」の印。
   * **部品ではなくここに持つ**（docs/08-refactor-plan.md 4.5）。ブランチペインが破棄されて作り直されても
   * 空に戻らないので、利用者が畳み直したフォルダを開き直さない。描画に使わないので反応的にしない。
   */
  readonly #seeded: string[] = [];

  /**
   * 現在のブランチへの経路だけは自動で開く（「タブ × ブランチ」の組ごとに一度きり）。
   * 判断そのものは純関数（lib/branchTree.ts の `planCurrentBranchSeed`）で、ここはその適用だけ。
   * 呼ぶのは `sync` の終わり——現在のブランチ（status）とリポジトリ別の設定が揃ったところ。
   */
  #seedCurrentBranch(): void {
    const decision = planCurrentBranchSeed({
      sessionId: this.#repo.id,
      branch: this.currentBranch,
      settingsReady: this.settingsLoaded,
      expanded: this.branchExpanded,
      seeded: this.#seeded,
    });
    if (decision.mark === null) return;
    this.#seeded.push(decision.mark);
    // 保存の失敗は setBranchExpanded が見せる（表示は元へ戻る）
    if (decision.expanded !== null) void this.setBranchExpanded(decision.expanded);
  }

  /** このリポジトリに登録されている SSH 鍵。未登録・タブ無しなら null。 */
  get sshKeyPath(): string | null {
    return this.#sshKeyPath;
  }

  /**
   * ブランチペインで展開中のフォルダ。既定は全折りたたみなので、設定には「開いている側」を保存している。
   */
  get branchExpanded(): readonly string[] {
    return this.#expanded ?? EMPTY_NAMES;
  }

  /**
   * ブランチペインの展開状態を覚える（リポジトリごと）。
   *
   * **先に画面へ反映する。** IPC の往復を待つと、main が重い git を抱えている間、
   * クリックしても三角マークすら変わらず「無反応」に見える。保存できなかったら元へ戻して、失敗を見せる。
   */
  async setBranchExpanded(paths: readonly string[]): Promise<void> {
    const session = this.#repo.id;
    if (session === null) return;
    const previous = this.#expanded;
    // `$state` のプロキシを剥がしてから送る（プロキシは IPC の structured clone を通らない）
    const expanded = Array.from(paths);
    this.#expanded = expanded;
    try {
      const result = await this.#api.settings.setBranchExpanded({ session, expanded });
      if (result.ok) return;
      this.#expanded = previous;
      this.#repo.shell.report(result.error, session);
    } catch (err) {
      this.#expanded = previous;
      this.#repo.shell.report(
        { kind: 'internal', message: err instanceof Error ? err.message : '不明なエラー' },
        session,
      );
    }
  }

  /**
   * このリポジトリで使う SSH 秘密鍵（決定 13 の追記）。null で「使わない」。
   * git は動かない（次にこのリポジトリで git を実行するときから効く）。
   */
  async setSshKeyPath(path: string | null): Promise<void> {
    const session = this.#repo.id;
    if (session === null) return;
    const result = await this.#api.settings.setSshKey({ session, keyPath: path });
    if (this.#repo.shell.check(result, session)) this.#sshKeyPath = result.value.sshKeyPath;
  }

  /** SSH 秘密鍵を選び、このリポジトリに登録する。キャンセルなら何もしない。 */
  async pickSshKey(): Promise<void> {
    const picked = await this.#repo.shell.pickSshKeyPath();
    if (picked === null) return;
    await this.setSshKeyPath(picked);
  }

  /* ---------------------------------------------------------------- コミット情報（対応表 #42〜#44） */

  /** 設定ダイアログの Git タブが出すコミット情報。null は「まだ読んでいない」か「タブが無い」。 */
  gitIdentity = $state<GitIdentityDto | null>(null);
  gitIdentityLoading = $state(false);

  /**
   * コミット情報を読む（#42 → 必要なら #43）。設定ダイアログの Git タブを開いたとき・
   * 対象のタブが変わったときだけ呼ぶ。タブが無ければ git を動かさずに空にする。
   */
  async loadGitIdentity(): Promise<void> {
    const session = this.#repo.id;
    if (session === null) {
      this.gitIdentity = null;
      return;
    }
    this.gitIdentityLoading = true;
    try {
      const result = await this.#api.settings.getIdentity({ session });
      this.gitIdentity = this.#repo.shell.check(result, session) ? result.value : null;
    } finally {
      this.gitIdentityLoading = false;
    }
  }

  /**
   * コミット情報をこのリポジトリの .git/config に保存する（#44）。
   *
   * **変えたキーだけ**を送る（両方同じなら git を 1 本も動かさない）。
   * main は保存後に読み直さないので、手元の状態をローカル値として進める（書いたキーがローカル値になるのは確実）。
   */
  async saveGitIdentity(name: string, email: string): Promise<boolean> {
    const session = this.#repo.id;
    if (session === null) return false;

    const current = this.gitIdentity;
    const changed = (key: 'name' | 'email', value: string): string | null => {
      const field = current?.[key];
      // 継承値と同じ文字でも、ローカルに固定する意味があるので「変更」と見なす
      return field?.scope === 'local' && field.value === value ? null : value;
    };
    const req = { name: changed('name', name), email: changed('email', email) };
    if (req.name === null && req.email === null) return true;

    const result = await this.#api.settings.setIdentity({ session, name: req.name, email: req.email });
    if (!this.#repo.shell.check(result, session)) return false;

    this.gitIdentity = {
      name: req.name === null ? (current?.name ?? { value: null, scope: 'unset' }) : { value: req.name, scope: 'local' },
      email: req.email === null ? (current?.email ?? { value: null, scope: 'unset' }) : { value: req.email, scope: 'local' },
    };
    return true;
  }
}

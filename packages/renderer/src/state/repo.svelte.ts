import { SLICES, ZERO_REVISIONS } from '@feathertree/domain';
import type { Result, RevisionsDto, SessionDto } from '@feathertree/ipc';
import { ExcelStore } from './excel.svelte.js';
import { LogStore } from './log.svelte.js';
import { RefsStore } from './refs.svelte.js';
import type { OperateOptions, RepoPort, ShellPort } from './ports.js';
import { StashStore } from './stash.svelte.js';
import { WorktreeStore } from './tree.svelte.js';
import { UnityStore } from './unity.svelte.js';

export type { OperateOptions } from './ports.js';

/**
 * タブ 1 枚ぶんの状態（docs/08-refactor-plan.md 4.5）。**タブの数だけある。**
 *
 * 以前は 1 つの状態がアクティブなタブの中身を持ち、タブを切り替えるたびに全項目を退避・復元していた。
 * 項目を足すたびに退避と復元の 2 か所を書き足す必要があり、書き忘れると「タブを切り替えたら消える」になった。
 * いまはタブごとに状態があるので、切り替えは「どれを見せるか」を替えるだけ。
 *
 * **読み直しの規則はここ 1 つ**（`sync`）:
 *   - main は、操作や更新で古くなった断面の世代を進めて知らせてくる（呼び出しの結果と、通知の両方で）
 *   - このタブが見えているときだけ、**いまのモードが出しているもの**のうち世代が古いものを取り直す
 *   - 見えていないタブ・出していないモードのものは、取り直さない。世代だけ覚えておき、見せるときに取り直す
 *
 * 操作ごとに「どれを読み直すか」を書かない（以前は操作ごとに書いていて、main の取り直しと食い違っていた）。
 */
export class RepoStore implements RepoPort {
  readonly shell: ShellPort;
  /** このタブのセッション。**null は「タブが無い」ときの空の状態**（部品がタブの有無を個別に扱わずに済むように）。 */
  readonly session: SessionDto | null;

  /** 作業ツリー（変更一覧・選択・差分・コミット欄）。 */
  readonly tree: WorktreeStore;
  /** ブランチとリモート、リポジトリ別の設定。 */
  readonly refs: RefsStore;
  /** コミットログ。 */
  readonly log: LogStore;
  /** stash。 */
  readonly stash: StashStore;
  /** Unity 差分（Prefab / シーン / .anim）。 */
  readonly unity: UnityStore;
  /** Excel 差分。 */
  readonly excel: ExcelStore;

  /** main から聞いた、断面ごとの世代。 */
  revs = $state<RevisionsDto>(ZERO_REVISIONS);
  #disposed = false;

  constructor(shell: ShellPort, session: SessionDto | null) {
    this.shell = shell;
    this.session = session;
    this.tree = new WorktreeStore(this);
    this.refs = new RefsStore(this);
    this.log = new LogStore(this);
    this.stash = new StashStore(this);
    this.unity = new UnityStore(this);
    this.excel = new ExcelStore(this);
  }

  get id(): string | null {
    return this.session?.id ?? null;
  }

  /** 橋を呼ぶときのセッション id。タブが無ければ投げる（`shell.run` が失敗として見せる）。 */
  get sessionId(): string {
    const id = this.id;
    if (id === null) throw new Error('アクティブなリポジトリがありません');
    return id;
  }

  /** このタブがいま見えているか。 */
  get active(): boolean {
    return !this.#disposed && this.id !== null && this.shell.activeId === this.id;
  }

  /** 変更一覧を一度でも読んだか。 */
  get loaded(): boolean {
    return this.tree.summary !== null;
  }

  /**
   * main から届いた世代を取り込む。進んだ断面があり、このタブが見えていれば読み直す。
   * 同じ世代を 2 度受け取っても（呼び出しの結果と通知の両方で届く）何も起きない。
   */
  applyRevs(next: RevisionsDto): void {
    /*
     * このタブで呼び出し（操作・更新）が飛んでいる間は、取り込むだけにする。main は通知を送ってから応答を返すので、
     * ここで読み直すと、続けて届く結果の後の読み直しと二重になる（履歴のように git が走るものもある）。
     * 呼び出しの側が、終わったあとに必ず読み直す。
     */
    if (this.adoptRevs(next) && this.active && this.#calls === 0) void this.sync();
  }

  /** このタブで飛んでいる呼び出し（`operate` / `refresh`）の数。 */
  #calls = 0;

  /** 呼び出し 1 つを包む。飛んでいる間に届いた通知は取り込むだけになる（`applyRevs`）。 */
  async #calling<T>(body: () => Promise<T>): Promise<T> {
    this.#calls += 1;
    try {
      return await body();
    } finally {
      this.#calls -= 1;
    }
  }

  /** 世代を取り込むだけ（読み直しは呼び出し側が続けて行う）。進んだ断面があれば true。 */
  adoptRevs(next: RevisionsDto): boolean {
    const current = this.revs;
    if (SLICES.every((slice) => next[slice] <= current[slice])) return false;
    const merged = { ...current };
    for (const slice of SLICES) merged[slice] = Math.max(current[slice], next[slice]);
    this.revs = merged;
    return true;
  }

  /**
   * 見せているものを、世代に合わせる。**世代が古いものだけ**を取り直す（どれも main のスナップショットを
   * 読むか、選んでいるものの中身を取るだけ）。
   *
   * 呼ぶのは、世代が進んだとき・タブを見せたとき・モードを替えたとき・選択を替えたとき。
   * 何度呼んでもよい（合っていれば何もしない）。
   */
  async sync(): Promise<void> {
    if (!this.active) return;
    // 変更一覧が先（未マージかどうか・選んでいるファイルがまだあるかで、取りに行くものが変わる）
    await this.tree.syncStatus();
    if (!this.active) return;
    await Promise.all([this.refs.sync(), this.shell.mode.sync(this)]);
  }

  /**
   * 手動更新（決定 14 のもう一方の入口）。
   *
   * 非アクティブの間に外部（ターミナル・他のツール）で操作されている可能性があるので、main に取り直させる。
   * git の実行回数は main 側の scope が決める（`full` は #2 → #3）。
   * 履歴と stash の一覧は main が中身を持たないので、**見ているときだけ**ここで取り直す
   * （対応表の例外「『更新』ボタン（コミットログモード）: #2 → #3 → #20」。見えていないものは取り直さない）。
   */
  async refresh(scope: 'status' | 'full' = 'full'): Promise<void> {
    const id = this.id;
    if (id === null) return;
    await this.shell.run(() =>
      this.shell.updating(id, async () => {
        const result = await this.#calling(() => this.shell.api.session.refresh({ session: id, scope }));
        if (!this.shell.check(result, id)) {
          // 失敗の間に届いた通知は取り込んだだけなので、ここで合わせる（進んでいなければ何もしない）
          await this.sync();
          return;
        }
        this.adoptRevs(result.value.revs);
        if (this.active) {
          if (this.shell.viewMode === 'log') this.log.invalidate();
          if (this.shell.viewMode === 'stash-list') this.stash.invalidate();
        }
        await this.sync();
      }),
    );
  }

  /**
   * 状態を変えうる操作の共通の流れ。
   *
   *   1. 呼ぶ
   *   2. main が確認を求めてきたら（'needs-confirmation'）、確認ダイアログを出して終わる。承認されたら、
   *      main が添えた合言葉で続きを実行する（確認の判定は renderer では行わない。決定 16）
   *   3. 失敗なら見せる
   *   4. 成功なら、結果に載っている世代を取り込んで、見せているものを読み直す
   *
   * **何を読み直すかは書かない。** 失敗しても状態が動く操作（マージやプルの競合）は、
   * main が世代を進めて通知してくる。呼び出しの間に届いた通知は取り込むだけにして（二重に読まないため）、
   * 終わったあとに成功・失敗を問わず `sync` で合わせる。
   *
   * 対象のタブは**このストアのタブに固定される**。操作中に別のタブへ移られても、読み込み帯と世代は
   * 操作を始めたタブに付き、戻ったときに読み直される。
   *
   * @returns 成功したら true（確認待ちで止まった・失敗したら false）。
   */
  async operate<T>(call: () => Promise<Result<T>>, options: OperateOptions<T> = {}): Promise<boolean> {
    const id = this.id;
    let succeeded = false;
    const body = async (): Promise<void> => {
      const result = await this.#calling(call);
      if (!result.ok) {
        const confirmation = result.error.confirmation;
        const token = confirmation?.token;
        if (result.error.kind === 'needs-confirmation' && confirmation !== undefined && token !== undefined) {
          this.shell.pendingConfirmation = {
            confirmation,
            accept: async () => {
              await this.operate(() => this.shell.api.confirm(token) as Promise<Result<T>>, options);
            },
            ...(options.secondary === undefined ? {} : { secondary: options.secondary }),
          };
          return;
        }
        this.shell.report(result.error, id);
        /*
         * 失敗しても状態が動く操作（マージやプルの競合）は、main が世代を進めて通知してくる。呼び出しの間に届いた
         * 通知は取り込むだけなので（`applyRevs`）、ここで読み直す。進んでいなければ何もしない
         */
        await this.sync();
        return;
      }
      succeeded = true;
      options.onSuccess?.(result.value);
      const revs = (result.value as { readonly revs?: RevisionsDto } | null)?.revs;
      if (revs !== undefined) this.adoptRevs(revs);
      await this.sync();
    };
    // タブが無いときは call の中の sessionId が投げ、shell.run が失敗として見せる
    await this.shell.run(() => (id === null ? body() : this.shell.updating(id, body)));
    return succeeded;
  }

  /** タブを閉じたとき。飛んでいる取得を止め、以後の読み直しをしない。 */
  dispose(): void {
    this.#disposed = true;
    this.tree.dispose();
    this.log.dispose();
    this.stash.dispose();
    this.unity.release();
    this.excel.release();
  }
}

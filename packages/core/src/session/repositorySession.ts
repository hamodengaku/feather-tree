import {
  getCommitFileDiff,
  getCommitFiles,
  getFileDiff,
  getHeadMessage,
  getLog,
  getStashFileDiff,
  getStashFiles,
  getStatus,
  getUntrackedFileDiff,
  listBranches,
  listRemotes,
  listStashes,
  readConflictFile,
  readUserIdentity,
  resolveRepository,
  setLocalUserIdentity,
  type BranchRef,
  type CommitFileChange,
  type CommitSummary,
  type ConflictFile,
  type DiffSide,
  type FileDiff,
  type GitActivity,
  type GitCommandKind,
  type GitContext,
  type GitObserver,
  type StashEntry,
  type StatusSnapshot,
  type UserIdentity,
} from '@feathertree/git';
import { SerialQueue, type CommandLog } from '@feathertree/base-core';
import { gitSshEnv, sshKeyFor } from '../env/sshCommand.js';
import { createGitObserver } from '../diagnostics/gitObserver.js';
import { toMappedError } from '../policy/errorMapping.js';
import { redactUrl } from '../policy/redactUrl.js';
import type { AppSettings } from '../settings/schema.js';
import { pageEntries, type StatusFilter, type StatusPage, type StatusSummary } from './statusView.js';
import { buildScriptIndex, type ScriptIndex } from './scriptIndex.js';
import type { CommitFileSource } from './commitFile.js';
import { UnityViews, type UnityHandle } from './unityViews.js';
import { unityConflictWrite } from './unityConflict.js';
import type { ConflictSide } from '@feathertree/unity';
import { ExcelViews, type ExcelHandle } from './excelViews.js';
import { isExcelPath, listExcelFiles, type ExcelFileList } from './excelFiles.js';
import type { ExcelResolveRequest } from './excelConflict.js';
import { excelConflictWrite } from './excelConflictWrite.js';
import { MediaPreviews, type MediaContent, type MediaPreview } from './mediaPreview.js';
import type { OpenDocumentPort } from '../document/protocol.js';
import type { ConflictTarget } from './conflict/gate.js';
import { OwnWrites } from './conflict/overwrite.js';
import { writeConflict, type ConflictExecuted, type ConflictWrite, type ConflictWriteOptions } from './conflict/writer.js';
import { OPERATION_EFFECTS, type OperationName } from './effects.js';
import { SliceClock, isHeldSlice, type HeldSlice, type Revisions, type SessionChange, type SliceName } from './slices.js';

/** パッチ適用のために diff を取り直すときの行数上限（設定の上限値と同じ）。 */
const PATCH_MAX_LINES = 200000;

const NO_NAMES: ReadonlyMap<string, string> = new Map();

/**
 * git の実行が「今まさに走っている」ことの通知。
 * コマンドログ（CommandLogEntry）は終わったものだけを持つので、それでは実行中が分からない。
 */
export interface CommandStart {
  readonly sessionId: string;
  /** 開始と終了を突き合わせるための識別子。セッション内で一意。 */
  readonly opId: string;
  /** コマンドログと同じ短い見出し（['fetch', 'origin'] など）。実際の引数ではない。 */
  readonly args: readonly string[];
  /** git の実行なら、読み取りか書き込みか。git ではない作業（作業ツリーの直接読み書き）では無い。 */
  readonly kind?: GitCommandKind;
  /**
   * タブの読み込み帯の扱い。git の実行なら記述子のもの、git ではない作業なら「読むだけか」で決まる。
   * `view` は選択やスクロールに伴う読み取りで、帯を出さない。
   */
  readonly activity?: GitActivity;
}

export interface SessionDeps {
  readonly gitPath: string;
  /**
   * `GIT_SSH_COMMAND` に埋める ssh の絶対パス（決定 13 の追記）。
   * 見つかっていなければ null で、その場合は鍵を登録していても何も注入しない。
   * 解決は locateSsh が起動時に 1 回だけ行う（bare 名を渡さないため。診断 1-A）。
   */
  readonly sshPath?: string | null;
  readonly tempDir: string;
  readonly commandLog: CommandLog;
  readonly settings: () => AppSettings;
  /** 重いファイルを読む作業スレッドを立てる口（決定 36）。無ければ、それを要る表示だけが失敗する。 */
  readonly openDocument?: OpenDocumentPort;
  /**
   * git の実行開始と終了。コマンドバーに出すためのもの（決定 26）。
   * 省略可能にしてあるのは、通知先を持たない使い方（テスト・将来の CLI）を壊さないため。
   */
  readonly onCommandStart?: (event: CommandStart) => void;
  readonly onCommandEnd?: (opId: string) => void;
  /**
   * 断面の世代が進んだことの通知（操作・更新 1 つにつき 1 回）。main はこれを renderer へ送る。
   * renderer は世代を見て、自分が出している断面だけを読み直す（docs/08-refactor-plan.md 4.4）。
   */
  readonly onSessionChange?: (sessionId: string, change: SessionChange) => void;
}

/**
 * 操作の手続きの中から使う口（`RepositorySession.execute` が渡す）。
 *
 * ほとんどの操作は git を打つだけで、これを使わない（取り直しは効果表に従ってセッションが行う）。
 * 手続きの途中で最新の状態が要る操作（stash の展開の後の揃え直し）だけが使う。
 */
export interface OperationStep {
  /**
   * 手続きの途中で断面を取り直す。取り直した断面は、操作の終わりにもう一度は取り直さない
   * （効果表に書いてあっても）。この後でさらに git が状態を変えたら、もう一度これを呼ぶこと。
   */
  refresh(slices: readonly HeldSlice[]): Promise<void>;
  /**
   * 何も変えずに終わったことを伝える（対象が 0 件だった、など）。成功の後始末（取り直し）を省く。
   * git を 1 度も打っていないのに status だけ取り直す、ということを避ける。
   */
  unchanged(): void;
}

/** `execute` の結果。操作の値と、後始末まで済んだ時点の世代。 */
export interface Executed<T> {
  readonly value: T;
  readonly revs: Revisions;
}

/**
 * タブ 1 つ = セッション 1 つ。
 *
 * status のスナップショットの正本はここに置く。renderer には可視範囲だけを渡す
 * （docs/01-architecture.md 6 章）。セッション間で状態を共有しない。
 */
export class RepositorySession {
  readonly id: string;
  readonly #deps: SessionDeps;
  #root: string;
  #gitDir = '';

  #status: StatusSnapshot | null = null;
  #branches: readonly BranchRef[] = [];
  #remotes: readonly string[] = [];

  /** 断面ごとの世代（slices.ts）。renderer はこれを見て、古くなった表示だけを読み直す。 */
  readonly #clock = new SliceClock();
  /**
   * 状態を変える仕事（操作・断面の取り直し）の列。**セッションごとに 1 本で、1 つずつ順に走る。**
   * 読み取り（diff・履歴など）は列を通さず、並行のまま。
   */
  readonly #queue = new SerialQueue();
  /**
   * status を取りに行った順の番号と、いま持っているスナップショットの番号。
   * 遅れて返った古い結果で、新しいスナップショットを上書きしないために使う。
   */
  #statusTicket = 0;
  #statusApplied = 0;
  /** 変化の通知をまとめている間に進んだ断面。列の仕事 1 つにつき 1 回だけ通知するため。 */
  #batch: Set<SliceName> | null = null;
  /** 開始の通知に付ける opId の連番（git の実行と、git ではない作業で共有）。 */
  #opSeq = 0;
  /** 走っている git の runId → opId（終了の通知で同じ opId を返すため）。 */
  readonly #runOps = new Map<number, string>();
  /** この文脈で走る git の観測の口（#createObserver）。 */
  readonly #observe: GitObserver;

  /**
   * Unity モードのビュー（決定 32）。**セッションあたり 1 件だけ**持つ。
   *
   * LRU にすらしないのは、100MB のシーンを 2 側ぶん抱えると
   * それだけでメモリが数百 MB になるため（F-1）。別のファイルを選んだ時点で、作業スレッドごと捨てる。
   */
  readonly #unity: UnityViews;
  /**
   * 未マージの解消（テキスト・CSV・ブック・Unity）で最後に書いた中身の指紋（パスごと。conflict/overwrite.ts）。
   * 同じなら次の書き出しで上書きの確認を出さない。以前は Unity だけが持っていた（論点 8 で Excel も揃えた）。
   */
  readonly conflictWrites = new OwnWrites();

  /**
   * guid -> スクリプト名 / Prefab 名（要件 11）。**セッションの間は持ち続ける。**
   *
   * ビューのキャッシュと違って中身は小さく（数千件の短い文字列）、
   * 作るのに数千ファイルを読むので、モードを行き来するたびに作り直したくない。
   */
  #scriptIndex: ScriptIndex | null = null;
  /** 索引を作り直した回数。Unity のビューには名前が焼き付くので、キャッシュの鍵に含める。 */
  #scriptIndexVersion = 0;

  /**
   * Excel 差分の比較（決定 33）。**セッションあたり 1 件だけ**持つ（Unity と同じ理由）。
   */
  readonly #excel: ExcelViews;
  /** 画像・音声のプレビュー（決定 37）。最新の 1 件だけを持つ。 */
  readonly #media: MediaPreviews;

  readonly #listeners = new Set<(change: SessionChange) => void>();

  constructor(id: string, root: string, deps: SessionDeps) {
    this.id = id;
    this.#root = root;
    this.#deps = deps;
    this.#media = new MediaPreviews(this, deps.openDocument);
    this.#unity = new UnityViews(this, deps.openDocument);
    this.#excel = new ExcelViews(this, deps.openDocument);
    this.#observe = this.#createObserver();
  }

  get root(): string {
    return this.#root;
  }

  get gitDir(): string {
    return this.#gitDir;
  }

  /** 断面ごとの世代。 */
  get revisions(): Revisions {
    return this.#clock.current;
  }

  /**
   * 作業ツリーと index の中身の世代。ファイルの中身を読んで作るもの（Unity のビュー・Excel の比較）の鍵。
   * アプリが作業ツリーへ書くたび、および status を取り直すたびに進む。
   */
  get worktreeRev(): number {
    return this.#clock.of('worktree');
  }

  get branches(): readonly BranchRef[] {
    return this.#branches;
  }

  get remotes(): readonly string[] {
    return this.#remotes;
  }

  /**
   * 断面の世代が進んだことの通知。列の仕事（操作・更新）1 つにつき 1 回だけ出る。
   * 戻り値を呼ぶと購読をやめる。
   */
  onChange(listener: (change: SessionChange) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** 一覧を取得済みか。復元したタブは未取得の状態で始まる。 */
  get loaded(): boolean {
    return this.#status !== null;
  }

  /**
   * 対応表 #1 のみ。リポジトリの実在確認とルート解決だけを行う。
   *
   * 起動時のタブ復元ではこれだけを実行する。
   * 「起動時に全リポジトリの状態を先読みしない」を守るため
   * （docs/00-decisions.md やらないこと）。
   */
  async resolve(signal?: AbortSignal): Promise<void> {
    // ルート解決は記録しない（docs/01-architecture.md「記録しない実行」。セッションが立つ前の確認で、
    // 復元の失敗だけは sessionManager が記録する）ので、観測の口を載せない文脈で打つ
    const location = await resolveRepository(this.#baseContext(signal));
    this.#root = location.root;
    this.#gitDir = location.gitDir;
  }

  /**
   * 対応表の許可された例外: タブを開いた瞬間のみ #1 から #4 を続けて実行する。
   */
  async open(signal?: AbortSignal): Promise<void> {
    await this.resolve(signal);
    await this.ensureLoaded(signal);
  }

  /** 未取得なら一覧を取得する。取得済みなら git を 1 度も実行しない。 */
  async ensureLoaded(signal?: AbortSignal): Promise<void> {
    if (this.loaded) return;
    await this.#queue.run(() =>
      this.#batched(async () => {
        // 待っている間に、先に並んでいた仕事が読み込みを済ませていることがある
        if (this.loaded) return;
        await this.#refetch(['status', 'branches', 'remotes'], signal);
      }),
    );
  }

  /**
   * 断面を取り直す（手動の更新・ウィンドウ復帰）。操作と同じ列に並ぶので、走っている操作の途中の状態を
   * 拾って、操作の後の取り直しを上書きすることが無い。
   *
   * 対応表 #2（status）/ #3（branches）/ #4（remotes）。
   */
  refresh(slices: readonly HeldSlice[], signal?: AbortSignal): Promise<Revisions> {
    return this.#queue.run(() =>
      this.#batched(async () => {
        await this.#refetch(slices, signal);
        return this.revisions;
      }),
    );
  }

  /** 対応表 #2。ウィンドウ復帰時と手動更新のみが入口。 */
  async refreshStatus(signal?: AbortSignal): Promise<void> {
    await this.refresh(['status'], signal);
  }

  /** 対応表 #3。 */
  async refreshBranches(signal?: AbortSignal): Promise<void> {
    await this.refresh(['branches'], signal);
  }

  /** 対応表 #4。 */
  async refreshRemotes(signal?: AbortSignal): Promise<void> {
    await this.refresh(['remotes'], signal);
  }

  /**
   * 操作を実行する（docs/08-refactor-plan.md 4.4）。**書き込みはすべてここを通す。**
   *
   *   1. セッションの列に並ぶ（前の操作・更新が終わってから始まる）
   *   2. `run` を実行する（git を打つ。取り直しは書かない）
   *   3. 効果表（effects.ts）に従って、古くなった断面の世代を進める。中身を持っている断面は取り直す
   *      ——成功なら `onSuccess`、失敗なら `onFailure`（失敗のときは取り直しに失敗しても黙って諦め、
   *      **元の失敗をそのまま返す**。利用者が読むべきなのは git の言い分）
   *   4. 変化を 1 回だけ通知する
   *
   * @returns `run` の値と、後始末まで済んだ時点の世代。
   */
  execute<T>(
    name: OperationName,
    run: (step: OperationStep) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<Executed<T>> {
    const effect = OPERATION_EFFECTS[name];
    return this.#queue.run(() =>
      this.#batched(async () => {
        const fresh = new Set<SliceName>();
        let unchanged = false;
        const step: OperationStep = {
          refresh: async (slices) => {
            await this.#refetch(slices, signal);
            for (const slice of slices) fresh.add(slice);
          },
          unchanged: () => {
            unchanged = true;
          },
        };

        let value: T;
        try {
          value = await run(step);
        } catch (err) {
          // 失敗の後始末では、途中で取り直した断面も取り直す（どこで止まったか分からない）
          await this.#settle(effect.onFailure, signal).catch(() => undefined);
          throw err;
        }
        if (!unchanged) {
          await this.#settle(
            effect.onSuccess.filter((slice) => !fresh.has(slice)),
            signal,
          );
        }
        return { value, revs: this.revisions };
      }),
    );
  }

  /** 古くなった断面を片付ける。中身を持っているものは取り直し、持っていないものは世代だけを進める。 */
  async #settle(slices: readonly SliceName[], signal?: AbortSignal): Promise<void> {
    const held = slices.filter(isHeldSlice);
    for (const slice of slices) {
      if (!isHeldSlice(slice)) this.#advance(slice);
    }
    await this.#refetch(held, signal);
  }

  /** 中身を持っている断面を取り直す。**列の中からだけ呼ぶ**（列を通さない）。 */
  async #refetch(slices: readonly HeldSlice[], signal?: AbortSignal): Promise<void> {
    // 順番は #2 → #3 → #4 に固定する（対応表の例外表の書き方と揃える。指定の順には依らない）
    if (slices.includes('status')) {
      const ticket = ++this.#statusTicket;
      const settings = this.#deps.settings().preferences;
      const snapshot = await getStatus(this.context(signal), { noRenames: settings.noRenames });
      // 後から取りに行ったものが先に入っていたら、古い結果では上書きしない
      if (ticket > this.#statusApplied) {
        this.#statusApplied = ticket;
        this.#status = snapshot;
        this.#advance('status');
        // status が動いたなら、index か作業ツリーが動いている。中身を読んで作ったものは古い
        this.#advance('worktree');
      }
    }
    if (slices.includes('branches')) {
      this.#branches = await listBranches(this.context(signal));
      this.#advance('branches');
    }
    if (slices.includes('remotes')) {
      this.#remotes = await listRemotes(this.context(signal));
      this.#advance('remotes');
    }
  }

  /** 断面の世代を進める。通知は列の仕事の終わりにまとめて出す。 */
  #advance(slice: SliceName): void {
    this.#clock.bump(slice);
    // 作業ツリーの世代を鍵にしたキャッシュは、進んだ時点でもう使えない。抱えたままにしない
    if (slice === 'worktree') this.#dropStaleViews();
    if (this.#batch === null) this.#emit([slice]);
    else this.#batch.add(slice);
  }

  /** 仕事 1 つぶんの変化をまとめて、終わりに 1 回だけ通知する。 */
  async #batched<T>(run: () => Promise<T>): Promise<T> {
    const batch = new Set<SliceName>();
    this.#batch = batch;
    try {
      return await run();
    } finally {
      this.#batch = null;
      if (batch.size > 0) this.#emit([...batch]);
    }
  }

  /** renderer へ返すページ。IPC にパス配列を流さないための境界。 */
  getStatusPage(offset: number, limit: number, filter?: StatusFilter): StatusPage {
    if (this.#status === null) return { offset: 0, entries: [], filteredTotal: 0 };
    return pageEntries(this.#status, offset, limit, filter ?? {});
  }

  getStatusSummary(): StatusSummary {
    if (this.#status === null) {
      return {
        counts: { staged: 0, unstaged: 0, untracked: 0, unmerged: 0, total: 0 },
        hasSnapshot: false,
      };
    }
    return { counts: this.#status.counts, hasSnapshot: true };
  }

  /** 内部利用（操作対象の解決など）。スナップショットそのものは renderer へ渡さない。 */
  get snapshot(): StatusSnapshot | null {
    return this.#status;
  }

  /**
   * 対応表 #18 / #19 / #52。選択された 1 件に対してのみ実行する。
   *
   * 未追跡ファイルは index にも HEAD にも無いので、`unstaged` でも `combined` でも
   * ファイルを直接読んで全行追加として返す（git は 0 プロセス）。
   */
  async getDiff(path: string, side: DiffSide, signal?: AbortSignal): Promise<FileDiff | null> {
    this.#releaseExcelUnless(path);
    const settings = this.#deps.settings().preferences;
    const options = { contextLines: settings.diffContextLines, maxLines: settings.diffMaxLines };

    const entry = this.#status?.entries.find((e) => e.path === path);
    if (entry?.kind === 'untracked' && side !== 'staged') {
      return this.activity(['read-untracked', path], () =>
        getUntrackedFileDiff(this.context(signal), path, options),
      );
    }

    return getFileDiff(this.context(signal), path, side, options);
  }

  /**
   * 未マージファイルのマーカー表示（対応表の対象外。**git は 0 プロセス**）。
   *
   * `git diff` は未マージのファイルに結合 diff を出すだけでマーカーの中身を返さないため、
   * 作業ツリーのファイルを直接読む。文脈行数・行数上限は diff の表示と同じ設定に従う。
   * ファイルが作業ツリーに無ければ（削除との衝突）null。
   */
  async getConflict(path: string, signal?: AbortSignal): Promise<ConflictFile | null> {
    this.#releaseExcelUnless(path);
    const settings = this.#deps.settings().preferences;
    return this.activity(['read-conflict', path], () =>
      readConflictFile(this.context(signal), path, {
        contextLines: settings.diffContextLines,
        maxLines: settings.diffMaxLines,
      }),
    );
  }

  /**
   * 未マージの解消の書き戻し（テキスト・CSV・ブック・Unity で共通の骨格。conflict/writer.ts）。
   * 門（`assertConflictTarget`）を通った印の付いた要求だけを受け付ける。
   */
  writeConflict<S, T>(spec: ConflictWrite<S, T>, options: ConflictWriteOptions = {}): Promise<ConflictExecuted<T>> {
    return writeConflict(this, spec, options);
  }

  /** パッチ生成に使う文脈行数。diff の取得と apply のフラグを揃えるために公開する。 */
  get diffContextLines(): number {
    return this.#deps.settings().preferences.diffContextLines;
  }

  /** `getDiffForPatch` の diff の条件。 */
  get patchDiffOptions(): { readonly contextLines: number; readonly maxLines: number } {
    return { contextLines: this.diffContextLines, maxLines: PATCH_MAX_LINES };
  }

  /**
   * パッチ適用の直前に取り直す diff（対応表 #33 / #34）。
   *
   * 表示用の diffMaxLines では足りない場合がある。パッチは欠けの無いデータからしか
   * 作れないので、ここだけ上限を大きく取る。文脈行数は表示と揃える
   * （揃えないと renderer が送ってきた hunk の添字と対応が取れない）。
   */
  async getDiffForPatch(
    path: string,
    staged: boolean,
    signal?: AbortSignal,
    patch: { readonly bytewise?: boolean } = {},
  ): Promise<FileDiff | null> {
    // Unity のビューが座標を引く diff（`patchDiffOptions`）と条件を揃える（hunk の添字が食い違わないように）
    // bytewise: パッチを組む直前の取り直しでは、出力のバイト列のままの写しも付ける（UTF-8 でないファイルを壊さない）
    const options = { ...this.patchDiffOptions, bytewise: patch.bytewise === true };

    // 未追跡は表示と同じ合成 diff を返す。preamble が空なので
    // 呼び出し側の canBuildPatch が「パッチ生成不可」と正しく答えられる
    const entry = this.#status?.entries.find((e) => e.path === path);
    if (entry?.kind === 'untracked' && !staged) {
      return this.activity(['read-untracked', path], () =>
        getUntrackedFileDiff(this.context(signal), path, options),
      );
    }

    return getFileDiff(this.context(signal), path, staged ? 'staged' : 'unstaged', options);
  }

  /**
   * Unity モードのビュー（決定 32）。解析したものは作業スレッドにある（決定 36）。
   * 索引（要件 11）がまだ無ければ、名前は `MonoBehaviour (a1b2c3d4)` のままになる。
   */
  async getUnityView(path: string, staged: boolean, signal?: AbortSignal): Promise<UnityHandle> {
    this.#excel.release();
    const names = { version: this.#scriptIndexVersion, names: this.#scriptIndex?.names ?? NO_NAMES };
    return this.#unity.open(path, staged, names, signal);
  }

  /** コミットの中のファイルを Unity として見る（親 ↔ そのコミット。決定 38）。 */
  async getUnityCommitView(path: string, commit: CommitFileSource, signal?: AbortSignal): Promise<UnityHandle> {
    this.#excel.release();
    const names = { version: this.#scriptIndexVersion, names: this.#scriptIndex?.names ?? NO_NAMES };
    return this.#unity.openCommit(path, commit, names, signal);
  }

  /** 小分けの続きを求める番号から、いま持っているビューを引く。手放していれば null。 */
  unityViewById(id: string): UnityHandle | null {
    return this.#unity.byId(id);
  }

  /**
   * リポジトリ内の `*.meta` を走査して guid の索引を作る（要件 11）。**git は 0 プロセス。**
   *
   * **利用者が明示的にボタンを押したときだけ呼ぶ。** 巨大プロジェクトでは数千の
   * `.meta` を読むことになり、この環境はファイル I/O が極端に遅い（CLAUDE.md）。
   *
   * **押すたびに走査し直す**（2026-10-02、利用者の指示）。以前は 1 度作ったら使い回していたが、
   * 後から足したスクリプトや付け替えた .meta が拾えず、ボタンも消えて打つ手が無かった。
   * 自動では走らない（押したときだけ）ので、読み直しの重さは利用者が選んだ分だけに収まる。
   */
  async indexUnityScripts(signal?: AbortSignal): Promise<ScriptIndex> {
    this.#scriptIndex = await this.activity(['scan-meta'], () =>
      buildScriptIndex(this.#root, signal),
    );
    // 既に組んだビューには古い名前が焼き付いている。索引の版はビューの鍵なので、次の取得で作り直される
    this.#scriptIndexVersion += 1;
    return this.#scriptIndex;
  }

  /** トークンが今の未マージビューを指していればそれを返す。作り直されていれば null（呼び出し側は diff-stale）。 */
  unityConflictByToken(path: string, token: string): UnityHandle | null {
    return this.#unity.byToken(path, token);
  }

  /**
   * Unity の GameObject 単位の解消を作業ツリーへ書き出す。index には触れない（共通の骨格。conflict/writer.ts）。
   *
   * index を動かさないので status は変わらない。作業ツリーの世代だけが進み（効果表の `writeWorktree`）、
   * 書く前の作業ツリーを読んで作ったビューは鍵が合わなくなる。
   */
  async resolveUnityConflict(
    target: ConflictTarget,
    view: UnityHandle,
    choices: ReadonlyMap<string, ConflictSide>,
    options: ConflictWriteOptions = {},
  ): Promise<Revisions> {
    const { revs } = await view.whileWriting(() => this.writeConflict(unityConflictWrite(target, view, choices), options));
    return revs;
  }

  /**
   * このアプリが未マージの解消で書き出した記録を忘れる。マージを取り消した（対応表 #51）ときに呼ぶ
   * ——マージ前に戻ったので、「前回の自分の書き出しと同じなら確認を省く」の根拠が無くなる。
   * 抱えている比較（Excel・Unity）は、status を取り直した時点で作業ツリーの世代が進むので、ここでは触らない。
   */
  forgetOwnWrites(): void {
    this.conflictWrites.clear();
  }

  /** Unity モードを離れたときに持ち物を手放す（100MB を掴み続けない）。 */
  releaseUnityView(): void {
    this.#unity.release();
  }

  /* ---------------------------------------------------------------- Excel 差分（決定 33） */

  /** Excel ファイルの一覧。status のスナップショットを絞るだけで、git は 0 プロセス。 */
  listExcelFiles(): ExcelFileList {
    return listExcelFiles(this.#status);
  }

  /** Excel の比較（HEAD ↔ 作業ツリー。未マージなら自分側 ↔ 相手側）。開いたブックは作業スレッドにある（決定 36）。 */
  async getExcelComparison(path: string, signal?: AbortSignal): Promise<ExcelHandle> {
    this.#unity.release();
    return this.#excel.open(path, signal);
  }

  /** コミットの中のファイルを Excel として見る（親 ↔ そのコミット。決定 38）。 */
  async getExcelCommitComparison(path: string, commit: CommitFileSource, signal?: AbortSignal): Promise<ExcelHandle> {
    this.#unity.release();
    return this.#excel.openCommit(path, commit, signal);
  }

  /** トークンが今の比較を指していればそれを返す。作り直されていれば null（呼び出し側は diff-stale）。 */
  excelByToken(token: string): ExcelHandle | null {
    return this.#excel.byToken(token);
  }

  /** Excel の比較を手放す（モードを離れたとき）。組み立ての途中でも止める。 */
  releaseExcel(): void {
    this.#excel.release();
  }

  /**
   * Excel のコンフリクトを採用して作業ツリーへ書き戻す（決定 34）。index には触れない（共通の骨格。conflict/writer.ts）。
   *
   * index を動かさないので status は変わらない。作業ツリーの世代だけが進み（効果表の `writeWorktree`。
   * 失敗でも進む——書きかけ・照合で食い違った比較を残さない）、書く前の比較は鍵が合わなくなる。
   */
  async resolveExcelConflict(
    target: ConflictTarget,
    view: ExcelHandle,
    request: ExcelResolveRequest,
    options: ConflictWriteOptions = {},
  ): Promise<Revisions> {
    const spec = excelConflictWrite(this, target, view, request, options.signal);
    const { revs } = await view.whileWriting(() => this.writeConflict(spec, options));
    return revs;
  }

  /** 差分モードで Excel 以外のファイルを見たら、抱えているブックを手放す。 */
  #releaseExcelUnless(path: string): void {
    if (!isExcelPath(path)) this.#excel.release();
  }

  /**
   * 作業ツリーの世代が進んだときに、その世代を鍵にしたキャッシュを手放す（`#advance` から呼ぶ）。
   * 鍵が合わなくなった時点でもう使えないので、次に見るまで数百 MB を抱えたままにしない。
   * **キャッシュを捨てる処理はここ 1 か所。** 操作ごとに「書いたら捨てる」を書かない。
   */
  #dropStaleViews(): void {
    this.#unity.dropStale();
    this.#excel.dropStale();
  }

  /* ---------------------------------------------------------------- 画像・音声（決定 37） */

  /**
   * 選んだ画像・音声の、変更後の中身。`staged` は index（対応表 #53）、ほかは作業ツリー（git は 0 プロセス）。
   * 前の要求が走っていれば、git と作業スレッドごと止める。
   */
  getMediaPreview(path: string, side: DiffSide, signal?: AbortSignal): Promise<MediaPreview> {
    this.#releaseExcelUnless(path);
    return this.#media.open(path, side, signal);
  }

  /** `ft-media:` の番号から中身を引く。 */
  mediaById(id: string): MediaContent | null {
    return this.#media.find(id);
  }

  /** プレビューを手放す。走っている読み取りも止める。 */
  releaseMedia(): Promise<void> {
    return this.#media.release();
  }

  /** 作業スレッドと一時ファイルを、すべて手放す（タブを閉じたとき・アプリの終了時。決定 36）。 */
  releaseDocuments(): Promise<void> {
    this.#unity.release();
    this.#excel.release();
    return this.#media.release();
  }

  /* ---------------------------------------------------------------- コミットログ */

  /** 対応表 #20。範囲は設定 `logCurrentBranchOnly`（オフなら `--all`、オンなら HEAD）。 */
  async getLogPage(skip: number, signal?: AbortSignal): Promise<CommitSummary[]> {
    const settings = this.#deps.settings().preferences;
    return getLog(this.context(signal), {
      maxCount: settings.logPageSize,
      skip,
      scope: settings.logCurrentBranchOnly ? 'head' : 'all',
    });
  }

  /** 対応表 #50: HEAD のメッセージ全文（amend の初期値）。コミットが無ければ null。 */
  async getHeadMessage(signal?: AbortSignal): Promise<string | null> {
    return getHeadMessage(this.context(signal));
  }

  /** 対応表 #21: コミットの変更ファイル一覧。マージコミットでは空になる（git の既定）。 */
  async getCommitFiles(oid: string, signal?: AbortSignal): Promise<CommitFileChange[]> {
    return getCommitFiles(this.context(signal), oid);
  }

  /**
   * 対応表 #36: コミット内の 1 ファイルの diff。
   * 文脈行数と行数上限は作業ツリーの diff（#18 / #19）と同じ設定に従う。
   */
  async getCommitDiff(oid: string, path: string, signal?: AbortSignal): Promise<FileDiff | null> {
    const settings = this.#deps.settings().preferences;
    return getCommitFileDiff(this.context(signal), oid, path, {
      contextLines: settings.diffContextLines,
      maxLines: settings.diffMaxLines,
    });
  }

  /* ---------------------------------------------------------------- stash（決定 31） */

  /**
   * 対応表 #28: stash の一覧。
   *
   * **スナップショットとして持たない**（branches / remotes と違う扱いにしてある）。
   * 持つとリポジトリを開くとき（#1 〜 #4）に 1 プロセス増えるが、Stash 解放モードを
   * 開かない利用者にはその 1 本が丸ごと無駄になる。履歴（#20）と同じく、
   * **見えているモードに入った瞬間に初めて取る**。
   */
  async listStashes(signal?: AbortSignal): Promise<StashEntry[]> {
    return listStashes(this.context(signal));
  }

  /**
   * 対応表 #45: stash の変更ファイル一覧。
   *
   * 参照は**生の oid**。`stash@{n}` の n は drop / pop のたびにずれるので、
   * 一覧が古いまま読むと別の stash を見せてしまう（docs/02-git-command-map.md の
   * 「参照の渡し方」）。
   */
  async getStashFiles(oid: string, signal?: AbortSignal): Promise<CommitFileChange[]> {
    return getStashFiles(this.context(signal), oid);
  }

  /**
   * 対応表 #46: stash 内の 1 ファイルの diff。
   * 文脈行数と行数上限は作業ツリーの diff（#18 / #19）と同じ設定に従う。
   *
   * `fromUntracked` は外部で `-u` 付きに作られた stash 用の打ち直し（#46 の注記）。
   */
  async getStashDiff(
    oid: string,
    path: string,
    fromUntracked: boolean,
    signal?: AbortSignal,
  ): Promise<FileDiff | null> {
    const settings = this.#deps.settings().preferences;
    return getStashFileDiff(this.context(signal), oid, path, {
      contextLines: settings.diffContextLines,
      maxLines: settings.diffMaxLines,
      fromUntracked,
    });
  }

  /**
   * 対応表 #42（→ 必要なら #43）: コミット情報を読む。
   *
   * 読むだけでリポジトリの状態は変わらないので、スナップショット（status / branches）にも
   * 世代番号にも触れない。SessionOperations ではなくこちら側に置いているのはそのため。
   */
  async getCommitIdentity(signal?: AbortSignal): Promise<UserIdentity> {
    return readUserIdentity(this.context(signal));
  }

  /**
   * 対応表 #44: コミット情報を**このリポジトリの .git/config** に書く。
   *
   * 変えるキーだけを渡す（null は「変えない」）。`git config` は 1 回に 1 キーしか
   * 設定できないので、両方変えれば git は 2 回動く（例外表に記載）。
   * 値の検証は呼び出し側（main）が済ませている前提。
   * 保存後に読み直さない——書いた値がそのままローカル値になるのは確実なので、
   * プロセスを増やす意味が無い。
   */
  async setLocalCommitIdentity(
    patch: { readonly name?: string; readonly email?: string },
    signal?: AbortSignal,
  ): Promise<void> {
    for (const key of ['name', 'email'] as const) {
      const value = patch[key];
      if (value === undefined) continue;
      await setLocalUserIdentity(this.context(signal), key, value);
    }
  }

  /**
   * 書き込み操作（SessionOperations）からも使うので公開する。
   *
   * env は毎回 settings から作り直す。文脈はコマンドごとに組み立てられるので、
   * **SSH 鍵の設定を変えたら次の git から効く**（アプリの再起動もセッションの張り直しも要らない）。
   * 鍵は**このリポジトリに登録されたもの**だけを見る（決定 13 の 2026-09-19 改定 2）。
   *
   * **観測の口（#observe）を必ず載せる。** この文脈で走る git はすべて、spawn の 1 か所から
   * 実行ログへ記録され、開始と終了がコマンドバーへ通知される（決定 16 の透明性）。
   * 操作を足すたびに記録や通知を書き足す必要は無い。
   */
  context(signal?: AbortSignal): GitContext {
    return { ...this.#baseContext(signal), observe: this.#observe };
  }

  /** 観測の口を載せない文脈。記録しない実行（ルート解決 #1）だけが使う。 */
  #baseContext(signal?: AbortSignal): GitContext {
    const env = gitSshEnv(
      this.#deps.sshPath ?? null,
      sshKeyFor(this.#deps.settings(), this.#root),
    );
    return {
      gitPath: this.#deps.gitPath,
      cwd: this.#root,
      tempDir: this.#deps.tempDir,
      ...(Object.keys(env).length === 0 ? {} : { env }),
      ...(signal === undefined ? {} : { signal }),
    };
  }

  /**
   * git の実行の観測（diagnostics/gitObserver.ts）。開始で実行中の通知、終了で実行ログへの記録と終了の通知。
   * 実行ログの引数は**実際に渡した引数そのもの**（前置オプションを含む）で、見出しは記述子のもの。
   * URL の資格情報は記録する前に伏せる（診断 §11 残存指摘。fetch / pull / push の stderr に出ることがある）。
   */
  #createObserver(): GitObserver {
    return createGitObserver({
      commandLog: this.#deps.commandLog,
      scope: this.id,
      onStart: (event, label) => {
        const opId = this.#nextOpId();
        this.#runOps.set(event.runId, opId);
        this.#deps.onCommandStart?.({
          sessionId: this.id,
          opId,
          args: label,
          ...(event.meta === null ? {} : { kind: event.meta.kind, activity: event.meta.activity }),
        });
      },
      onEnd: (end) => {
        const opId = this.#runOps.get(end.runId);
        if (opId === undefined) return;
        this.#runOps.delete(end.runId);
        this.#deps.onCommandEnd?.(opId);
      },
    });
  }

  /**
   * **git ではない作業**（作業ツリーの直接読み書き・.meta の走査）を実行ログへ記録する。
   *
   * git の実行は観測の口が記録するので、ここを通さない（通すと二重に載る）。
   * ここに来るのは `read-untracked` / `read-conflict` / `write-conflict` / `read-worktree` /
   * `write-worktree` / `scan-meta` のように、git を起動せずにファイルを読み書きするものだけ。
   * それでも実行ログとコマンドバーに出すのは、利用者から見れば「何かを読んでいる」のは同じだから。
   */
  async activity<T>(args: readonly string[], run: () => Promise<T>): Promise<T> {
    const startedAt = Date.now();
    const opId = this.#nextOpId();
    /*
     * 読み込み帯の扱い。作業ツリーを読むだけのもの（`read-…`）は、選択に伴う読み取りと同じ `view`。
     * 書き込みと走査（`write-…` / `scan-meta`）は `state`。renderer は見出しの文字列を照合せず、これだけを見る。
     */
    const activity: GitActivity = args[0]?.startsWith('read-') === true ? 'view' : 'state';
    this.#deps.onCommandStart?.({ sessionId: this.id, opId, args, activity });
    try {
      const result = await run();
      this.#deps.commandLog.add({
        cwd: this.#root,
        args,
        exitCode: 0,
        elapsedMs: Date.now() - startedAt,
        // 実行ログをタブごとに見せるため、どのタブの実行かを残す
        scope: this.id,
      });
      return result;
    } catch (err) {
      const mapped = toMappedError(err);
      // 作業ツリーの読み書きの失敗の文面にもパスが入るだけで URL は入らないはずだが、git の実行と同じく伏せておく
      // （redactUrl は冪等）
      this.#deps.commandLog.add({
        cwd: this.#root,
        args,
        exitCode: mapped.exitCode ?? -1,
        elapsedMs: Date.now() - startedAt,
        ...(mapped.detail === undefined ? {} : { stderr: redactUrl(mapped.detail) }),
        scope: this.id,
      });
      throw err;
    } finally {
      this.#deps.onCommandEnd?.(opId);
    }
  }

  #nextOpId(): string {
    return this.id + ':' + String(++this.#opSeq);
  }

  #emit(changed: readonly SliceName[]): void {
    const change: SessionChange = { revs: this.revisions, changed };
    const notify = this.#deps.onSessionChange;
    const listeners = notify === undefined ? [...this.#listeners] : [...this.#listeners, (c: SessionChange) => notify(this.id, c)];
    for (const listener of listeners) {
      try {
        listener(change);
      } catch {
        // 通知先の不具合で、操作や更新を失敗にしない
      }
    }
  }
}

import { clampSize, type LayoutSizeKey } from '@feathertree/domain';
import type {
  AppInfoDto,
  Bridge,
  CloneOutcomeDto,
  CloneRequest,
  CloneStageDto,
  CommandLogEntryDto,
  CommandStartEvent,
  EnvironmentDto,
  FtErrorDto,
  LayoutDto,
  PreferencesDto,
  Result,
  SessionDto,
  UpdateStateDto,
} from '@feathertree/ipc';
import { tick } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { applyTheme } from '../lib/theme.js';
import { isOpenableExcelPath } from '../lib/excelPath.js';
import { TabActivity } from '../lib/tabActivity.js';
import { MODES, modeOf, type ModeDefinition, type ViewMode } from './modes.js';
import type { PendingConfirmation, ShellPort } from './ports.js';
import { RepoStore } from './repo.svelte.js';

/** 実行ログを renderer に持つ件数。main の CommandLog の保持数（500）に合わせる。 */
const COMMAND_LOG_LIMIT = 500;

/**
 * 失敗の履歴を持つ件数（docs/01-architecture.md 5 章「操作の失敗も同じパネルに集める」）。
 * 実行ログと違い main 側に正本が無く、遡って読みたいのは直近だけなので短くてよい。
 */
const ERROR_LOG_LIMIT = 50;

/**
 * 失敗の履歴 1 件（docs/01-architecture.md 5 章）。
 *
 * 直近の失敗（`error`）は 1 件しか持てず、次の操作を始めるまで消えないので
 * 「原因が解消した後も今も壊れているように見える」。履歴なら後から追える。
 */
export interface ErrorLogEntry {
  /** 単調増加。リストの key に使う（同じミリ秒に 2 件出ても衝突しない）。 */
  readonly id: number;
  readonly at: number;
  /** どのタブの失敗か。タブの外（クローン・設定）なら null。 */
  readonly sessionId: string | null;
  readonly message: string;
  /** git の原文（あれば）。 */
  readonly detail?: string;
}

export type { PendingConfirmation } from './ports.js';

export interface AppShellOptions {
  /** 読み込み帯の時間の規則を差し替える（テストは 0 にして同期的に確かめる）。 */
  readonly tabActivity?: TabActivity;
}

/**
 * アプリ全体の状態（docs/08-refactor-plan.md 4.5）。
 *
 * ここが持つのは**タブに属さないもの**だけ——タブの一覧、好みとレイアウト、ダイアログ、失敗の履歴、
 * 実行ログ、実行中のコマンド。**タブ 1 枚ぶんの状態は `RepoStore` が持ち、タブの数だけある。**
 * タブ切替は「いま見せる `RepoStore` の差し替え」で、退避も復元もしない。
 *
 * 重要な制約:
 *  - タブ切替では git を起動しない（main へアクティブの通知を 1 回送るだけ）
 *  - 見えていないもののために git を起動しない（取りに行くのは、いまのモードが出しているものだけ）
 *  - 破棄などの確認は main 側が 'needs-confirmation' で断ってくるので、それを受けて出す
 */
export class AppShell implements ShellPort {
  readonly api: Bridge;
  /** タブの読み込み帯（発動条件は lib/tabActivity.ts）。 */
  readonly #tabActivity: TabActivity;
  /** タブごとの状態。鍵はセッション id。 */
  readonly #repos = new SvelteMap<string, RepoStore>();
  /** タブが 1 つも無いときに見せる、空の状態（部品が「タブが無い」を個別に扱わずに済むように）。 */
  readonly #empty: RepoStore;

  constructor(api: Bridge, options: AppShellOptions = {}) {
    this.api = api;
    this.#tabActivity = options.tabActivity ?? new TabActivity();
    this.#empty = new RepoStore(this, null);
  }

  environment = $state<EnvironmentDto | null>(null);
  /** 設定ダイアログの「更新」節で現在のバージョンを出すためだけに持つ。 */
  appInfo = $state<AppInfoDto | null>(null);
  /** 好み（設定画面で変えるもの）。項目の定義は domain の settings/definitions.ts。 */
  preferences = $state<PreferencesDto | null>(null);
  /** レイアウト（モード・畳みの状態・寸法）。renderer のもので、main は保存するだけ。 */
  layout = $state<LayoutDto | null>(null);

  /**
   * 更新通知（決定 29）。既定は 'unknown'（まだ 1 度も確認結果を受け取っていない）。
   * 起動時の自動確認は main 側で本体表示から数秒後に走るので、initialize() で取りこぼしに備えて読み、
   * 以後は通知で更新する。
   */
  updateState = $state<UpdateStateDto>({ outcome: 'unknown', version: null });
  /** 「今すぐ確認」ボタンの実行中表示。 */
  checkingUpdate = $state(false);

  sessions = $state<SessionDto[]>([]);
  activeId = $state<string | null>(null);

  /**
   * いま見せているタブの状態。**タブが無いときも null にはならない**（空の状態を返す）。
   * 部品は `shell.repo.xxx` を読むだけで、タブ切替に追従する。
   */
  get repo(): RepoStore {
    const id = this.activeId;
    return (id === null ? undefined : this.#repos.get(id)) ?? this.#empty;
  }

  /** そのタブの状態。閉じたタブ・知らないタブなら null。 */
  repoOf(sessionId: string): RepoStore | null {
    return this.#repos.get(sessionId) ?? null;
  }

  get activeSession(): SessionDto | null {
    return this.sessions.find((s) => s.id === this.activeId) ?? null;
  }

  /** 縦帯下端の設定ボタンにバッジを出すか（決定 29）。 */
  get hasUpdateAvailable(): boolean {
    return this.updateState.outcome === 'new-version';
  }

  /* ---------------------------------------------------------------- 実行中のコマンドと読み込み帯 */

  /**
   * 実行中の git コマンド（決定 26）。末尾が最新。全タブ分を溜めて、表示する段で絞る
   * （ここで絞ると、終了通知を取りこぼしたものが残り続ける）。
   */
  runningCommands = $state<readonly CommandStartEvent[]>([]);

  /**
   * 今アクティブなタブで実行中のコマンドのうち、最後に始まったもの。
   * コマンドバーはこれ 1 つだけを映す（複数を並べても読めない）。
   */
  get runningCommand(): CommandStartEvent | null {
    for (let i = this.runningCommands.length - 1; i >= 0; i -= 1) {
      const event = this.runningCommands[i];
      if (event !== undefined && event.sessionId === this.activeId) return event;
    }
    return null;
  }

  /**
   * このタブに読み込み帯を出すか（決定 26）。
   * 意味は「このタブに出ている内容は古く、まもなく変わる」。発動条件は lib/tabActivity.ts。
   */
  isUpdating(id: string): boolean {
    return this.#tabActivity.isShown(id);
  }

  /**
   * 実行中の通知が変わったタブについて、状態を変えうる実行が走っているかを読み込み帯へ伝える。
   * main が自発的に走らせる git（ウィンドウ復帰時の更新）は renderer に意図が無いので、これでしか拾えない。
   *
   * **見るのは main が付けた種別（`activity`）だけ。** 以前はコマンドの見出しの先頭語を一覧と照合していて、
   * コマンドを足すたびに一覧の書き足しが要った。種別は git 層の記述子が持っている。
   */
  #syncGitActivity(sessionId: string): void {
    const running = this.runningCommands.some((c) => c.sessionId === sessionId && c.activity !== 'view');
    this.#tabActivity.setGit(sessionId, running);
  }

  /* ---------------------------------------------------------------- 操作中・失敗・確認 */

  /**
   * 実行中の `run` の本数。boolean で持つと、並行する `run` 同士が互いの busy を上書きする
   * （先に終わったほうが、まだ走っている操作の busy を解除してしまう）。
   */
  #busyCount = $state(0);

  /** 何かしらの操作が実行中か。 */
  get busy(): boolean {
    return this.#busyCount > 0;
  }

  /**
   * 直近の失敗。**自動では消さない**。消える口は次の操作の開始（`run` の冒頭）と `dismissError()`。
   * これ自体は描画しない（決定 26 の 2026-09-19 改定で画面下端のエラー帯を廃止した）。
   * 利用者に見える口は実行ログパネルの「エラー」タブで、そこへ導くのは `report`。
   */
  error = $state<FtErrorDto | null>(null);

  /** 失敗の履歴（新しい順）。上限 ERROR_LOG_LIMIT 件。 */
  #errorLog = $state<ErrorLogEntry[]>([]);
  #errorSeq = 0;

  get errorLog(): readonly ErrorLogEntry[] {
    return this.#errorLog;
  }

  /**
   * パネルに出す失敗。**実行ログと同じ表示範囲の規則に従う**（`visibleCommandLog` と同じ `#inScope`）。
   *
   * 「開いているすべてのリポジトリ」を選んだときだけ、タブに属さない失敗（クローンはセッションが立つ前に走る）
   * と閉じたタブの失敗が出る。
   */
  get visibleErrorLog(): readonly ErrorLogEntry[] {
    return this.#errorLog.filter((e) => this.#inScope(e.sessionId));
  }

  clearErrorLog(): void {
    this.#errorLog = [];
  }

  pendingConfirmation = $state<PendingConfirmation | null>(null);
  focusRefreshPrompt = $state<{ sessionId: string } | null>(null);

  /**
   * 操作 1 つぶんを包む。次の操作を始めた時点で前の失敗を消し（履歴には残る）、終わるまで busy にする。
   * 投げられたものは失敗として見せる（押したのに何も起きない、を作らない）。
   */
  async run(body: () => Promise<void>): Promise<void> {
    this.error = null;
    this.#busyCount += 1;
    try {
      await body();
    } catch (err) {
      this.report({ kind: 'internal', message: err instanceof Error ? err.message : '不明なエラー' });
    } finally {
      this.#busyCount -= 1;
    }
  }

  /**
   * 表示を更新する操作を、読み込み帯の「意図」として包む（lib/tabActivity.ts）。
   * 反映の終わりは DOM の更新まで（tick）とする。
   *
   * @param immediate 中身がまだ無いタブなら true（帯を遅延なしで出す）。
   */
  async updating(id: string, body: () => Promise<void>, immediate = false): Promise<void> {
    this.#tabActivity.begin(id, immediate);
    try {
      await body();
      await tick();
    } finally {
      this.#tabActivity.end(id);
    }
  }

  /**
   * 失敗を履歴へ積む。**パネルは開かない。**
   *
   * 利用者が操作を始めた覚えの無い失敗（選択に伴う読み取り、設定の保存）はこれを使う。
   * 勝手にパネルが出ると「何もしていないのに壊れた」と読まれるため。
   *
   * @param sessionId 省略時はアクティブなタブ。タブの外の失敗なら null を明示する。
   */
  log(error: FtErrorDto, sessionId: string | null = this.activeId): void {
    this.#errorSeq += 1;
    const entry: ErrorLogEntry =
      error.detail === undefined
        ? { id: this.#errorSeq, at: Date.now(), sessionId, message: error.message }
        : { id: this.#errorSeq, at: Date.now(), sessionId, message: error.message, detail: error.detail };
    // 新しい順。上限を超えた分は古いほうから落とす
    this.#errorLog = [entry, ...this.#errorLog].slice(0, ERROR_LOG_LIMIT);
  }

  /**
   * 失敗を履歴へ積み、**その場で見せる**（実行ログパネルのエラータブを開く）。
   * 利用者が始めた操作が失敗したときはこちら。
   */
  report(error: FtErrorDto, sessionId: string | null = this.activeId): void {
    this.log(error, sessionId);
    this.error = error;
    /*
     * 積んだ失敗が今の表示範囲で見えないなら「開いているすべてのリポジトリ」へ広げる。広げずに開くと、
     * タブが無いときの失敗（sessionId が null）が絞り込みで落ち、空のパネルが出てしまう。
     */
    if (!this.#inScope(sessionId)) this.commandLogScope = 'all';
    this.commandLogView = 'errors';
    if (this.showCommandLog) return;
    this.showCommandLog = true;
    // 開くときは main の保持分を取り直す。取り直せなくてもパネルを開くこと自体は止めない
    void this.reloadCommandLog().catch(() => undefined);
  }

  /** 結果が失敗なら見せて false を返す。 */
  check<T>(result: Result<T>, sessionId: string | null = this.activeId): result is { ok: true; value: T } {
    if (result.ok) return true;
    this.report(result.error, sessionId);
    return false;
  }

  dismissError(): void {
    this.error = null;
  }

  cancelConfirmation(): void {
    this.pendingConfirmation = null;
  }

  async acceptConfirmation(): Promise<void> {
    const pending = this.pendingConfirmation;
    this.pendingConfirmation = null;
    if (pending !== null) await pending.accept();
  }

  /* ---------------------------------------------------------------- 実行ログ */

  /** 実行ログ（全タブ分、新しい順）。main の追記通知で増える。 */
  commandLog = $state<CommandLogEntryDto[]>([]);
  showCommandLog = $state(false);
  /**
   * パネルのどちらの内容を見せるか。パネルの外（`report`）から「エラー」へ切り替えるので、ここに置く。
   */
  commandLogView = $state<'log' | 'errors'>('log');
  /**
   * 表示範囲。tab はアクティブなタブの分だけ、all はすべて
   * （クローンのようにタブに属さない実行や、閉じたタブの実行も含む）。
   */
  commandLogScope = $state<'tab' | 'all'>('tab');

  /** その実行・失敗が、今の表示範囲に入るか。実行ログと失敗の履歴が同じ規則を使う。 */
  #inScope(sessionId: string | null): boolean {
    if (this.commandLogScope === 'all') return true;
    return this.activeId !== null && sessionId === this.activeId;
  }

  /** パネルに出す実行ログ。 */
  get visibleCommandLog(): CommandLogEntryDto[] {
    return this.commandLog.filter((e) => this.#inScope(e.sessionId));
  }

  /** 実行ログを main の保持分（最大 500 件）から取り直す。パネルを開いたときに呼ぶ。 */
  async reloadCommandLog(): Promise<void> {
    const result = await this.api.diagnostics.commandLog({ limit: COMMAND_LOG_LIMIT });
    if (result.ok) this.commandLog = [...result.value];
  }

  /** 実行ログパネルの開閉。開くときは、通知を受け取る前の分も含めて取り直す。 */
  async toggleCommandLog(): Promise<void> {
    this.showCommandLog = !this.showCommandLog;
    if (this.showCommandLog) await this.reloadCommandLog();
  }

  setCommandLogScope(scope: 'tab' | 'all'): void {
    this.commandLogScope = scope;
  }

  /* ---------------------------------------------------------------- 起動 */

  async initialize(): Promise<void> {
    const { api } = this;
    const [info, env, settings, layout, list, updateState] = await Promise.all([
      api.app.getInfo(),
      api.app.getEnvironment(),
      api.settings.get(),
      api.layout.get(),
      api.session.list(),
      api.update.getState(),
    ]);

    if (info.ok) this.appInfo = info.value;
    if (env.ok) this.environment = env.value;
    if (settings.ok) {
      this.preferences = settings.value.preferences;
      applyTheme(settings.value.preferences.theme);
    }
    if (layout.ok) this.layout = layout.value;

    /*
     * 通知の購読は、タブの一覧を読むより前に張る。読んでいる間に届いた世代の通知を取りこぼさないため
     * （届いた世代は、そのタブの状態ができた時点で読み直しに使われる）。
     */
    this.#subscribe();

    if (list.ok) {
      this.sessions = [...list.value.sessions];
      for (const session of this.sessions) this.#repoFor(session);
      this.activeId = list.value.activeId;
      if (this.activeId !== null) await this.repo.sync();
    }
    /*
     * 起動時の自動確認（決定 29）は main 側で本体表示から数秒後に走る。
     * ここで取っておくのは、それが renderer の初期化より先に終わっていた場合の取りこぼし対策。
     */
    if (updateState.ok) this.updateState = updateState.value;
  }

  #subscribe(): void {
    const { api } = this;

    api.on.updateAvailable((event) => {
      this.updateState = { outcome: 'new-version', version: event.version };
    });

    /*
     * セッションの断面の世代が進んだ（操作・更新 1 つにつき 1 回）。そのタブの状態へ渡すだけで、
     * 何を読み直すかはタブの状態が決める（見せているものだけ）。自分の呼び出しの結果でも同じ世代が届くが、
     * 同じ世代なら何も起きない。
     */
    api.on.sessionChanged((event) => {
      this.#repos.get(event.sessionId)?.applyRevs(event.revs);
    });

    // refocusUpdateMode === 'modal' のとき、main はここに「更新するか」を委ねてくる
    api.on.focusRefreshPrompt((event) => {
      if (event.sessionId !== this.activeId) return;
      this.focusRefreshPrompt = event;
    });

    api.on.commandStart((event) => {
      this.runningCommands = [...this.runningCommands, event];
      this.#syncGitActivity(event.sessionId);
    });
    api.on.commandEnd((event) => {
      // 終了通知は opId しか持たないので、取り除く前にどのタブのものかを引いておく
      const ended = this.runningCommands.find((c) => c.opId === event.opId);
      this.runningCommands = this.runningCommands.filter((c) => c.opId !== event.opId);
      if (ended !== undefined) this.#syncGitActivity(ended.sessionId);
    });

    /*
     * 実行ログの追記。取り直しを操作の後に頼ると、差分の表示・履歴の読み込み・タブが無いときの
     * クローンなどが古いまま残るので、増えた分を main から受け取る。
     * 一覧の取り直し（reloadCommandLog）と行き違っても seq で重複を捨てる。
     */
    api.on.commandLogged((entry) => {
      if (this.commandLog.some((e) => e.seq === entry.seq)) return;
      this.commandLog = [entry, ...this.commandLog].slice(0, COMMAND_LOG_LIMIT);
    });

    /*
     * クローンの段階表（docs/01-architecture.md 6 章）。main で 200ms に間引かれて届く。
     * クローン中でなければ捨てる（終わった後に遅れて届いた行で表示を書き戻さない）。
     */
    api.on.cloneProgress((event) => {
      if (!this.cloning) return;
      this.cloneStages = event.stages;
    });
  }

  /* ---------------------------------------------------------------- タブ */

  /** そのセッションの状態を引く。無ければ作る。 */
  #repoFor(session: SessionDto): RepoStore {
    const existing = this.#repos.get(session.id);
    if (existing !== undefined) return existing;
    const created = new RepoStore(this, session);
    this.#repos.set(session.id, created);
    return created;
  }

  /**
   * リポジトリを開く。**タブを先に立ててから読み込む**（2 段階）。
   *
   * 1 段目（フォルダ選択と対応表 #1）はすぐ返る。そこでタブを足してアクティブにしてから、
   * 2 段目（#2 → #3 → #4）を投げる。順序を逆にすると、読み込みが終わるまでタブが現れず、
   * 巨大リポジトリでは数十秒のあいだ画面が前のタブのまま動かない。
   *
   * `run` で包むのは 1 段目のため——切断された UNC を選ぶと #1 はタイムアウトまで返らず、
   * タブもコマンドバーも手がかりが無い。busy が立てば少なくとも操作中だと分かる。
   */
  async openRepository(): Promise<void> {
    await this.run(async () => {
      const picked = await this.api.session.pickAndCreate();
      if (!this.check(picked) || picked.value === null) return;
      await this.#addOpenedTab(picked.value);
    });
  }

  /** 1 段目で立ったセッションをタブとして見せ、2 段目（読み込み）を投げる。ローカルとクローンで共用する。 */
  async #addOpenedTab(opened: SessionDto): Promise<void> {
    // 既に開いているリポジトリを選んだときはタブを増やさず、そのタブへ切り替える
    if (this.sessions.some((s) => s.id === opened.id)) {
      await this.activate(opened.id);
      return;
    }

    this.repo.tree.releaseMedia();
    const repo = this.#repoFor(opened);
    this.sessions = [...this.sessions, opened];
    this.activeId = opened.id;

    // 中身がまだ無いタブなので、読み込み帯は遅延なしで出す
    await this.run(() =>
      this.updating(
        opened.id,
        async () => {
          const loaded = await this.api.session.load({ session: opened.id });
          if (!this.check(loaded, opened.id)) return;
          await repo.sync();
        },
        true,
      ),
    );
  }

  /**
   * タブ切替。**いま見せる状態を差し替えるだけ**で、退避も復元もしない。
   *
   * main へはアクティブの通知を 1 回送る（復元直後でまだ読み込んでいないタブなら、main がそこで #2 〜 #4 を走らせる）。
   * **先に切り替えてから**送る——応答を待ってから切り替えると、その間の git がコマンドバーに映らず、
   * 画面も前のタブのまま固まって見える。
   * 切り替えた先のタブは、見せているものの世代が古ければ読み直す（main のスナップショットを読むだけで git は走らない）。
   */
  async activate(id: string): Promise<void> {
    if (id === this.activeId) return;
    const repo = this.#repos.get(id);
    if (repo === undefined) return;
    // 見えなくなるタブの画像・音声は、読み取りも再生も止める（決定 37）。戻ったときに取り直す
    this.repo.tree.releaseMedia();
    this.activeId = id;
    // まだ一度も読んでいないタブなら、帯を遅延なしで出す
    await this.updating(
      id,
      async () => {
        const result = await this.api.session.activate({ session: id });
        if (!this.check(result, id)) return;
        await repo.sync();
      },
      !repo.loaded,
    );
  }

  /** タブのドラッグ並び替え中のプレビュー。IPC は呼ばない。 */
  reorderTabs(order: readonly string[]): void {
    const sessions = this.sessions;
    this.sessions = order
      .map((id) => sessions.find((s) => s.id === id))
      .filter((s): s is SessionDto => s !== undefined);
  }

  /** ドロップ確定時に一度だけ呼び、並び順を main 側（再起動用のタブの並びを含む）に反映する。 */
  async commitTabOrder(): Promise<void> {
    this.check(await this.api.session.reorder({ order: this.sessions.map((s) => s.id) }));
  }

  async closeTab(id: string): Promise<void> {
    const result = await this.api.session.close({ session: id });
    if (!this.check(result)) return;
    this.#repos.get(id)?.dispose();
    this.#repos.delete(id);
    this.#tabActivity.forget(id);

    const list = await this.api.session.list();
    if (!list.ok) return;
    this.sessions = [...list.value.sessions];
    for (const session of this.sessions) this.#repoFor(session);
    this.activeId = list.value.activeId;
    if (this.activeId !== null) await this.repo.sync();
  }

  /** 手動更新（決定 14 のもう一方の入口）。 */
  refresh(scope: 'status' | 'full' = 'full'): Promise<void> {
    return this.repo.refresh(scope);
  }

  dismissFocusRefreshPrompt(): void {
    this.focusRefreshPrompt = null;
  }

  async acceptFocusRefreshPrompt(): Promise<void> {
    this.focusRefreshPrompt = null;
    await this.refresh('full');
  }

  /* ---------------------------------------------------------------- 開く口のポップアップとクローン */

  /**
   * 「リポジトリを開く」のポップアップ（ローカル／クローン）の表示位置。null なら出していない。
   * 押す口は 2 つ（初期画面のボタンとタブ段の「＋」）あるが、メニューは最上位に 1 つだけ置く。
   */
  openRepoMenu = $state<{ x: number; y: number } | null>(null);

  showOpenRepositoryMenu(x: number, y: number): void {
    this.openRepoMenu = { x, y };
  }

  /**
   * 押されたボタンの真下（2px 空けて左端を揃える）にポップアップを出す。
   * 押す口が 2 つ（初期画面のボタンとタブ段の「＋」）あり、位置の決め方を両方に写すとずれていくので、ここ 1 か所に置く。
   */
  showOpenRepositoryMenuBelow(anchor: Element): void {
    const rect = anchor.getBoundingClientRect();
    this.showOpenRepositoryMenu(Math.round(rect.left), Math.round(rect.bottom + 2));
  }

  closeOpenRepositoryMenu(): void {
    this.openRepoMenu = null;
  }

  cloneDialogOpen = $state(false);
  /**
   * 最終確認中のクローン要求。null なら確認を出していない（入力ダイアログを出している）。
   * 実行とクローン中の進捗表示も確認ダイアログが受け持つ。
   */
  cloneConfirm = $state<CloneRequest | null>(null);
  /** クローン実行中。この間はダイアログを閉じさせない（止めるときは cancelClone）。 */
  cloning = $state(false);
  /** 中止を要求して、main の応答を待っている。 */
  cancellingClone = $state(false);
  /** クローンの段階表。実行中は main から届いたもの、終わったら結果の最終形。null なら未実行。 */
  cloneStages = $state<readonly CloneStageDto[] | null>(null);
  /** クローンの結果。null なら実行前か実行中。完了してもダイアログは自動では閉じない（決定 9）。 */
  cloneOutcome = $state<CloneOutcomeDto | null>(null);

  openCloneDialog(): void {
    this.#resetClone();
    this.cloneDialogOpen = true;
  }

  /**
   * クローンの入力と確認をまとめて閉じる。
   * クローン中は閉じさせない。閉じても git は止まらず、終わったタブだけが突然現れることになるため。
   */
  closeCloneDialog(): void {
    if (this.cloning) return;
    this.#resetClone();
    this.cloneDialogOpen = false;
  }

  /** 入力ダイアログの「決定」。git はまだ動かさず、最終確認を出す。 */
  confirmClone(req: CloneRequest): void {
    this.cloneConfirm = req;
  }

  /**
   * 確認から入力へ戻る（入力内容は入力ダイアログ側に残っている）。
   * 実行中は戻らない。終わった後は、クローンできなかった（failed）ときだけ戻れる
   * ——タブが立った後に入力を直して再実行すると、同じ場所へのクローンになって必ず失敗するため。
   */
  backToCloneForm(): void {
    if (this.cloning) return;
    if (this.cloneOutcome !== null && this.cloneOutcome.result !== 'failed') return;
    this.#resetClone();
  }

  #resetClone(): void {
    this.cloneConfirm = null;
    this.cloneStages = null;
    this.cloneOutcome = null;
    this.cancellingClone = false;
  }

  /** 保存先（親フォルダ）の選択。キャンセルなら null。 */
  async pickCloneDirectory(): Promise<string | null> {
    const picked = await this.api.clone.pickDirectory();
    return this.check(picked) ? picked.value : null;
  }

  /**
   * クローンしてタブを立てる（対応表 #37 → #1、その後 #2 〜 #4 は openRepository と同じ 2 段目）。
   *
   * ダイアログは閉じない（完了表示・ヒント・生ログを読ませるため。決定 9）。
   * git の失敗や中止は結果（cloneOutcome）で届く。失敗として見せるのは入力検証の違反（ok: false）だけ。
   * クローン自体ができていれば、失敗・中止でもタブを立てる。
   *
   * `run`（busy）は使わない。大規模クローンは数時間かかりうるので、その間アプリ全体を busy にしない
   * （確認ダイアログがモーダルなので、他の操作はどのみち触れない）。
   */
  async cloneRepository(req: CloneRequest): Promise<void> {
    if (this.cloning) return;
    this.cloning = true;
    this.cancellingClone = false;
    this.cloneStages = null;
    this.cloneOutcome = null;
    let outcome: CloneOutcomeDto | null = null;
    try {
      /*
       * 送る前に普通のオブジェクトへ組み直す。確認ダイアログは $state に入った cloneConfirm（Proxy）を
       * そのまま渡してくるが、Proxy は IPC の structured clone を通らない。
       */
      const result = await this.api.clone.run({
        url: req.url,
        parentDir: req.parentDir,
        name: req.name,
        mode: req.mode,
        ...(req.sshKeyPath === undefined ? {} : { sshKeyPath: req.sshKeyPath }),
      });
      // クローンはまだタブに属さないので sessionId は null
      if (!this.check(result, null)) return;
      outcome = result.value;
      this.cloneOutcome = outcome;
      // 結果の段階表が最終形。git を走らせなかった場合（既存タブ・git 未導入）は空なので、届いていた表を残す
      if (outcome.stages.length > 0) this.cloneStages = outcome.stages;
    } catch (err) {
      this.report({ kind: 'internal', message: err instanceof Error ? err.message : '不明なエラー' }, null);
    } finally {
      this.cloning = false;
      this.cancellingClone = false;
    }
    if (outcome !== null && outcome.session !== null) await this.#addOpenedTab(outcome.session);
  }

  /** 実行中のクローンを中止する。結果は cloneRepository の戻り（cancelled）で届く。 */
  async cancelClone(): Promise<void> {
    if (!this.cloning || this.cancellingClone) return;
    this.cancellingClone = true;
    this.check(await this.api.clone.cancel(), null);
  }

  /* ---------------------------------------------------------------- ダイアログ */

  /**
   * ダイアログの開閉は、ここ（アプリ全体）に置く。開くボタンはペインやツールバーにあるが、
   * ダイアログ自体は最上位に置く（ペインの中に position: fixed を置くと後続のペインに隠れる）。
   */
  createBranchOpen = $state(false);
  pushDialogOpen = $state(false);
  /** 「コミット&プッシュ」の確認ダイアログを出しているか。 */
  commitPushConfirmOpen = $state(false);
  /**
   * コミット欄の「同時にプッシュ」。**保存しない**（起動し直すとオフ）。取り消しの難しい操作を、
   * 前回の状態のまま気づかずに実行させないため。アプリを閉じるまではタブを跨いでも保つ。
   */
  pushWithCommit = $state(false);

  openCreateBranch(): void {
    if (this.repo.refs.currentBranch === null) return;
    this.createBranchOpen = true;
  }

  closeCreateBranch(): void {
    this.createBranchOpen = false;
  }

  openPushDialog(): void {
    if (this.activeId === null || this.repo.refs.remotes.length === 0) return;
    this.pushDialogOpen = true;
  }

  closePushDialog(): void {
    this.pushDialogOpen = false;
  }

  /** 設定ダイアログ。開く口は縦帯の下端の設定ボタン。 */
  optionsOpen = $state(false);
  /** ようこそ画面の銘を押したときに出る、出典を見せるだけのダイアログ。 */
  mottoOpen = $state(false);

  openOptions(): void {
    this.optionsOpen = true;
  }

  closeOptions(): void {
    this.optionsOpen = false;
  }

  openMotto(): void {
    this.mottoOpen = true;
  }

  closeMotto(): void {
    this.mottoOpen = false;
  }

  /* ---------------------------------------------------------------- モード */

  /** 今のモード。レイアウトに保存してあるので、再起動しても読んでいた続きから開く。 */
  get viewMode(): ViewMode {
    return this.layout?.viewMode ?? 'diff';
  }

  /** コミットの「変更」タブで、プレーン表示を選んでいるか（決定 38）。設定には書かない。 */
  readonly commitPlain = $state({ unity: false, excel: false });

  get mode(): ModeDefinition {
    return modeOf(this.viewMode);
  }

  /** 縦帯に並べるモード。 */
  get modes(): readonly ModeDefinition[] {
    return MODES;
  }

  /**
   * モードを切り替える。離れるモードの持ち物を手放し、入るモードが出すものを取りに行く。
   * 選んでいるファイルはそのまま（どの一覧の行として見せるかは、モードの定義から決まる）。
   */
  async setViewMode(next: ViewMode): Promise<void> {
    const previous = this.mode;
    if (previous.id === next) return;
    const entering = modeOf(next);

    for (const repo of this.#repos.values()) previous.leave?.(repo);
    // main が抱えているものも手放させる。いつ手放すかを決めるのは renderer（main は画面のモードを読まない）
    if (previous.holds === 'unity') void this.api.unity.release();
    if (previous.usesExcelComparison === true && entering.usesExcelComparison !== true) void this.api.excel.release();

    // モードと、入るときに一緒に変えるレイアウトを 1 回で書く
    await this.updateLayout({ viewMode: next, ...entering.enterLayout });
    await this.repo.sync();
  }

  /**
   * Excel 差分モードへ入る。差分モードで開ける Excel ファイルを選んでいたら、それを開いた状態で入る。
   * ブランチペインには触れない（Excel 差分モードではその位置を Excel ファイル一覧に使う。決定 33）。
   */
  async enterExcelMode(): Promise<void> {
    const selected = this.repo.tree.selected;
    if (selected !== null && isOpenableExcelPath(selected.path)) this.repo.excel.preselect(selected.path);
    await this.setViewMode('excel');
  }

  /** 差分ペインの「Excel モードで開く」。main のキャッシュに当たるので git は走らない。 */
  async openInExcelMode(path: string): Promise<void> {
    this.repo.excel.preselect(path);
    await this.setViewMode('excel');
  }

  /* ---------------------------------------------------------------- レイアウト */

  /**
   * レイアウトを書き換える。**先に画面へ反映してから保存する**（分割線を離した瞬間に寸法が戻って見えないように）。
   * 保存に失敗したら履歴に残すだけで、画面は戻さない（次の起動で前の値に戻るだけで、操作は続けられる）。
   *
   * 好みとは別の口なので、寸法のドラッグが好みの検証・git の探し直し・タイトルバーの塗り直しを通らない。
   */
  async updateLayout(patch: Partial<LayoutDto>): Promise<void> {
    if (this.layout !== null) this.layout = { ...this.layout, ...patch };
    const result = await this.api.layout.update({ patch });
    if (!result.ok) {
      this.log(result.error, null);
      return;
    }
    // main が範囲に収めた結果を正とする。ただし載せた項目だけ（後から積んだ手元の変更を巻き戻さない）
    if (this.layout === null) {
      this.layout = result.value;
      return;
    }
    const merged: Record<string, unknown> = { ...this.layout };
    for (const key of Object.keys(patch)) merged[key] = (result.value as unknown as Record<string, unknown>)[key];
    this.layout = merged as unknown as LayoutDto;
  }

  /** 寸法 1 つを保存する。範囲は domain の寸法の表（`LAYOUT_SIZES`）から取る。 */
  setSize(key: LayoutSizeKey, px: number): Promise<void> {
    return this.updateLayout({ [key]: clampSize(key, px) });
  }

  /** 寸法 1 つの今の値。レイアウトを読む前は表の既定値。 */
  sizeOf(key: LayoutSizeKey): number {
    return this.layout?.[key] ?? clampSize(key, Number.NaN);
  }

  /** 作業ツリーペインと差分ペインの比率。 */
  setCenterRatio(ratio: number): Promise<void> {
    return this.updateLayout({ centerRatio: Math.min(0.9, Math.max(0.1, ratio)) });
  }

  setBranchPaneCollapsed(collapsed: boolean): Promise<void> {
    return this.updateLayout({ branchPaneCollapsed: collapsed });
  }

  setExcelFileListCollapsed(collapsed: boolean): Promise<void> {
    return this.updateLayout({ excelFileListCollapsed: collapsed });
  }

  /* ---------------------------------------------------------------- 好み */

  /**
   * 好みを書き換える（項目単位）。main が検査して保存した結果を、そのまま手元に置く。
   *
   * @returns 成功したら書き換えた後の好み、失敗したら null（失敗は見せる）。
   */
  async updatePreferences(patch: Partial<PreferencesDto>): Promise<PreferencesDto | null> {
    const result = await this.api.settings.update({ patch });
    if (!this.check(result, null)) return null;
    this.preferences = result.value.preferences;
    return result.value.preferences;
  }

  async setTheme(theme: PreferencesDto['theme']): Promise<void> {
    const applied = await this.updatePreferences({ theme });
    if (applied !== null) applyTheme(applied.theme);
  }

  /**
   * コミットログを「現在のブランチ履歴のみ」にするか（対応表 #20 の範囲）。
   * 範囲は履歴の鍵に入っているので、変えれば履歴は取り直される（コミットログモードでなければ、入ったときに）。
   */
  async setLogCurrentBranchOnly(only: boolean): Promise<void> {
    if ((await this.updatePreferences({ logCurrentBranchOnly: only })) === null) return;
    await this.repo.sync();
  }

  async setConfirmCommitAndPush(confirm: boolean): Promise<void> {
    await this.updatePreferences({ confirmCommitAndPush: confirm });
  }

  async setTabShowCurrentInfo(show: boolean): Promise<void> {
    await this.updatePreferences({ tabShowCurrentInfo: show });
  }

  async setRefocusUpdateMode(mode: PreferencesDto['refocusUpdateMode']): Promise<void> {
    await this.updatePreferences({ refocusUpdateMode: mode });
  }

  async setCheckForUpdates(enabled: boolean): Promise<void> {
    await this.updatePreferences({ checkForUpdates: enabled });
  }

  /**
   * git のパス（決定 7）。null で自動探索に戻す。
   *
   * main は gitPath が変わると git を解決し直すので、**検出結果（environment）も取り直す**。
   * 取り直さないと「どの git を使っているか」の表示が古いまま残り、指定したのに効いていないように見える。
   */
  async setGitPath(path: string | null): Promise<void> {
    if ((await this.updatePreferences({ gitPath: path })) === null) return;
    await this.refreshEnvironment();
  }

  /** git の検出結果を取り直す。git は動かない（main が持っている解決済みの情報を読むだけ）。 */
  async refreshEnvironment(): Promise<void> {
    const result = await this.api.app.getEnvironment();
    if (result.ok) this.environment = result.value;
  }

  /** git を選んで保存する。キャンセルなら何もしない。 */
  async pickGitExecutable(): Promise<void> {
    const picked = await this.api.settings.pickFile({ kind: 'git-executable' });
    if (!this.check(picked, null) || picked.value === null) return;
    await this.setGitPath(picked.value);
  }

  /**
   * SSH 秘密鍵を選ぶだけ（**保存しない**）。キャンセル・失敗なら null。
   * クローンの入力欄のように「まだ保存先が決まっていない」場面で使う。
   */
  async pickSshKeyPath(): Promise<string | null> {
    const picked = await this.api.settings.pickFile({ kind: 'ssh-private-key' });
    return this.check(picked, null) ? picked.value : null;
  }

  /* ---------------------------------------------------------------- 更新通知（決定 29） */

  /**
   * 「今すぐ確認」。24 時間の間引きも dismissed も無視して確認する（main 側の仕様）。
   */
  async checkForUpdatesNow(): Promise<void> {
    if (this.checkingUpdate) return;
    this.checkingUpdate = true;
    try {
      const result = await this.api.update.checkNow();
      if (this.check(result, null)) this.updateState = result.value;
    } finally {
      this.checkingUpdate = false;
    }
  }

  /** ダウンロードページを既定のブラウザで開く。URL は main が持つ検証済み tag から組み立てる。 */
  async openUpdateReleasePage(): Promise<void> {
    this.check(await this.api.update.openReleasePage(), null);
  }

  /** 「この版は通知しない」。通知中の版が消え、バッジも下がる。 */
  async dismissUpdate(): Promise<void> {
    if (!this.check(await this.api.update.dismiss(), null)) return;
    this.updateState = { outcome: 'up-to-date', version: null };
  }
}

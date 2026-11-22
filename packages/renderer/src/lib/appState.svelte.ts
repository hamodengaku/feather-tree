import type { FeatherTreeBridge } from '@feathertree/ipc';
import type {
  AppInfoDto,
  BranchDto,
  CloneOutcomeDto,
  CloneRequest,
  CloneStageDto,
  CommandLogEntryDto,
  CommandStartEvent,
  CommitFileChangeDto,
  CommitSummaryDto,
  ConflictChoiceDto,
  ConflictFileDto,
  ConflictSectionDto,
  ConfirmationDto,
  ExcelResolveRequestDto,
  ExcelRowDiffDto,
  EnvironmentDto,
  GitIdentityDto,
  FileDiffDto,
  FileEntryDto,
  HunkSelectionDto,
  FtErrorDto,
  OperationTargetDto,
  Result,
  SessionDto,
  SettingsDto,
  StashEntryDto,
  StashRefDto,
  StatusGroupDto,
  DiffSideDto,
  StatusSummaryDto,
  UnityNodeDetailDto,
  UnityNodeDto,
  UnityResolveRequestDto,
  UnityViewDto,
  UpdateStateDto,
} from '@feathertree/ipc';
import { tick } from 'svelte';
import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import { ft } from '../bridge.js';
import { applyTheme } from './theme.js';
import { nextSelectionAfterRemoval } from './selection.js';
import { commitPushTarget } from './pushTarget.js';
import { copyText } from './clipboard.js';
import { fileNameOf, fullPathOf } from './pathText.js';
import { initialUnityExpansion } from './unityTree.js';
import { ExcelState } from './excelState.svelte.js';
import { isOpenableExcelPath, isRowDiffPath } from './excelPath.js';
import { TabActivity } from './tabActivity.js';

/** ブランチペインの展開状態が無いときに返す共通の空配列（毎回作り直さない）。 */
const EMPTY_EXPANDED: readonly string[] = [];

/** 1 セクションが一度に取得する件数。仮想化しているので画面分 + 余裕で足りる。 */
const PAGE_LIMIT = 200;

/** 実行ログを renderer に持つ件数。main の CommandLog の保持数（500）に合わせる。 */
const COMMAND_LOG_LIMIT = 500;

/**
 * 失敗の履歴を持つ件数（docs/01-architecture.md 5 章「操作の失敗も同じパネルに集める」）。
 * 実行ログと違い main 側に正本が無く、遡って読みたいのは直近だけなので短くてよい。
 */
const ERROR_LOG_LIMIT = 50;

/**
 * タブの読み込み帯の対象にしない実行（ラベルの先頭語、または先頭 2 語）。
 *
 * どれも選択やスクロールに伴う読み取りで、タブに出ている状態は変わらない。
 * 高頻度なので、拾うとファイルを選ぶたびに帯が出入りする。
 * 除外リストにしてあるのは、状態を変える git を将来足したときに書き足し忘れても
 * 「帯が出ない」失敗にならないようにするため（逆の失敗＝ちらつきは目で気づける）。
 * `read-untracked` は git ではないが、track() を通るので同じラベル体系に載っている。
 *
 * **2 語のものがあるのは stash のため**（決定 31）。`stash list` / `stash show` は読み取りだが、
 * `stash push` / `pop` / `drop` は状態を変える。先頭語だけで見ると、
 * `stash` を 1 語で除外した瞬間に**書き込みの帯まで消える**。
 */
const VIEW_ONLY_COMMANDS: ReadonlySet<string> = new Set([
  'diff',
  'read-untracked',
  'read-conflict',
  // 作業ツリーの直接読み（Unity / Excel の新側）と、Excel の HEAD 版（#49）。どちらも読むだけ
  'read-worktree',
  'cat-file',
  'show',
  'log',
  'stash list',
  'stash show',
]);

/** その実行が読み取りだけか（先頭語と先頭 2 語の両方で照合する）。 */
function isViewOnlyCommand(args: readonly string[]): boolean {
  const first = args[0] ?? '';
  if (VIEW_ONLY_COMMANDS.has(first)) return true;
  const second = args[1];
  return second !== undefined && VIEW_ONLY_COMMANDS.has(first + ' ' + second);
}

/** 選択を動かさない（操作の対象が選択中のファイルと関係ないとき）。#selectionPastTarget が返す。 */
const KEEP_SELECTION = (): void => {
  /* 何もしない */
};

/**
 * 選んだファイルと、**どの一覧から選んだか**。差分の取り方もこれで決まる。
 *
 * - `staged`: ステージ済みの一覧（HEAD → index。#19）
 * - `unstaged`: 変更の一覧（index → 作業ツリー。#18）
 * - `combined`: Stash 保存モードの一覧（HEAD → 作業ツリー。#52）
 *
 * 同じパスでも side が違えば中身が別物なので、別のファイルとして扱う。
 */
export interface SelectedFile {
  readonly path: string;
  readonly side: DiffSideDto;
}

/**
 * 失敗の履歴 1 件（docs/01-architecture.md 5 章）。
 *
 * エラー帯（`error`）は 1 件しか持てず、手で閉じるまで消えないので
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

/**
 * `$state` のプロキシを剥がし、structured clone（contextBridge）を通る素の辞書に組み直す。
 *
 * `branchExpanded` の値（配列）はリポジトリごとに `$state` の中で育つので、
 * `{ ...settings.branchExpanded }` の浅いコピーではプロキシ配列がそのまま残る。
 * リポジトリを 2 つ以上開いて両方に展開状態があると、送るたびに他リポジトリの
 * プロキシ配列が IPC 境界へ出ていき「An object could not be cloned.」で落ちる。
 */
function plainExpanded(source: Readonly<Record<string, readonly string[]>>): Record<string, string[]> {
  const plain: Record<string, string[]> = {};
  for (const key of Object.keys(source)) {
    const value = source[key];
    if (value !== undefined) plain[key] = Array.from(value);
  }
  return plain;
}

export interface PendingConfirmation {
  readonly confirmation: ConfirmationDto;
  /** 承認されたら再実行する処理。 */
  readonly retry: () => Promise<void>;
  /**
   * 承認以外の代替行動（例: 実行されうるファイルを開く確認での「フォルダで表示」）。
   * 無ければ ConfirmDialog はキャンセル／承認の 2 択のまま出す。
   */
  readonly secondary?: { readonly label: string; readonly onClick: () => void };
}

export interface Section {
  entries: (FileEntryDto | undefined)[];
  total: number;
}

/** 差分ペインに出すファイルの同一性。side が違えば中身が別物なので区別する。 */
function diffKeyOf(file: SelectedFile): string {
  return file.path + ':' + file.side;
}

/**
 * その side の行が並ぶ一覧のグループ。
 *
 * Stash 保存モードの一覧（'all'）は 1 パス 1 行で、ステージ済みかつ未ステージの変更もある
 * ファイルが 2 つの一覧に跨がらない（跨がると「別々のものが退避される」と誤認させる）。
 */
function groupOf(side: DiffSideDto): 'staged' | 'changes' | 'all' {
  if (side === 'staged') return 'staged';
  return side === 'unstaged' ? 'changes' : 'all';
}

function emptySection(): Section {
  return { entries: [], total: 0 };
}

/**
 * renderer の状態。
 *
 * 重要な制約:
 *  - タブ切替では一覧を取り直さない（保持済みの状態を表示するだけ）
 *  - 一覧は常にページングで取得し、全件を renderer に持たない
 *  - 破棄などの確認は main 側が 'needs-confirmation' で拒否してくるので、それを受けて出す
 */
export class AppState {
  readonly #ft: FeatherTreeBridge;
  /** タブの読み込み帯（発動条件は tabActivity.ts）。 */
  readonly #tabActivity: TabActivity;

  /** tabActivity を差し替えられるのはテストのため（時間の規則を 0 にして同期的に確かめる）。 */
  constructor(bridge: FeatherTreeBridge, options: { readonly tabActivity?: TabActivity } = {}) {
    this.#ft = bridge;
    this.#tabActivity = options.tabActivity ?? new TabActivity();
    this.excel = new ExcelState(
      bridge,
      () => this.activeId,
      (error, sessionId) => this.#logError(error, sessionId),
    );
  }

  /** Excel 差分モード（決定 33）の状態。 */
  readonly excel: ExcelState;

  environment = $state<EnvironmentDto | null>(null);
  settings = $state<SettingsDto | null>(null);
  /** 設定ダイアログの「更新」節で現在のバージョンを出すためだけに持つ。 */
  appInfo = $state<AppInfoDto | null>(null);

  /**
   * 設定ダイアログの Git タブが出すコミット情報（対応表 #42〜#44）。
   * null は「まだ読んでいない」か「対象のタブが無い」。
   */
  gitIdentity = $state<GitIdentityDto | null>(null);
  gitIdentityLoading = $state(false);

  /**
   * 更新通知（決定 29）。既定は 'unknown'（まだ 1 度も確認結果を受け取っていない）。
   * 起動時の自動確認は main 側で本体表示から数秒後に走るので、initialize() で
   * updateGetState を呼んで取りこぼしに備え、以後は onUpdateAvailable の通知で更新する。
   */
  updateState = $state<UpdateStateDto>({ outcome: 'unknown', version: null });
  /** 「今すぐ確認」ボタンの実行中表示。 */
  checkingUpdate = $state(false);

  sessions = $state<SessionDto[]>([]);
  activeId = $state<string | null>(null);

  summary = $state<StatusSummaryDto | null>(null);
  staged = $state<Section>(emptySection());
  changes = $state<Section>(emptySection());
  /** 変更のあるパスすべてを 1 回ずつ（Stash 保存モードの一覧。groupOf の注記）。 */
  all = $state<Section>(emptySection());

  /**
   * ブランチ一覧（ローカル・リモートの両方）。
   * main のスナップショットを読むだけで git は動かない（#3 を実行するのは main 側）。
   */
  branches = $state<readonly BranchDto[]>([]);
  /** リモート名の一覧。プッシュ／フェッチ先の選択に使う。 */
  remotes = $state<readonly string[]>([]);

  /**
   * 実行中の git コマンド（決定 26）。末尾が最新。
   *
   * 並行して走ることがある（diff を読みながら status を取り直す等）ので配列で持つ。
   * 終了通知が来たものから取り除く。
   */
  runningCommands = $state<readonly CommandStartEvent[]>([]);

  selected = $state<SelectedFile | null>(null);
  diff = $state<FileDiffDto | null>(null);
  diffLoading = $state(false);
  /**
   * いま差分ペインに出している（最後に応答を受け取った）ファイル。diffKeyOf の値。
   * 同じファイルの読み直しかどうかを見分け、読み込み表示への差し替えを省くのに使う。
   */
  #diffShownKey = $state<string | null>(null);
  /** 最後に取りに行ったファイル（diffKeyOf）。読み込み中の要求がどのファイルのものかを見分ける。 */
  #diffRequestedKey: string | null = null;
  /**
   * 追加ページを要求中のタブとグループ（`${id}:${group}`）。loadMore の重複要求を捨てるのに使う。
   * **反応的にしない。** loadMore は仮想リストの $effect から同期的に呼ばれるので、反応的だと
   * その効果の依存になり、応答（失敗を含む）のたびに効果が走り直して取り直しを繰り返す。
   */
  readonly #pagesInFlight: string[] = [];
  /**
   * diff の取得に失敗したときの理由。成功なら null。
   *
   * 失敗で `diff` を null に戻すだけだと、画面には「差分はありません。」と出てしまい
   * **取れなかったことと差分がゼロであることが区別できない**。描画の出し分けは View 層が持つ。
   */
  diffError = $state<FtErrorDto | null>(null);

  /**
   * 未マージファイルを選んでいるときの、コンフリクトマーカーの中身。
   *
   * `diff` とは**排他**。未マージのファイルに `git diff` を打っても結合 diff
   * （`diff --cc`）しか返らず、利用者が読みたいマーカーの中身が出ないため、
   * 選んだファイルが未マージなら diff ではなくこちらを取りに行く。
   */
  conflict = $state<ConflictFileDto | null>(null);
  /** 選択中のファイルが未マージか（差分ペインの出し分け）。 */
  selectedUnmerged = $state(false);

  /**
   * 差分モードで Excel ファイルを選んでいるときの、行単位の比較（決定 33 の C 案）。
   *
   * `diff` / `conflict` と**排他**。Excel は ZIP なので `git diff` はバイナリ（LFS ならポインタの差分）
   * しか出さない。比較は HEAD ↔ 作業ツリーで、ステージ済み／未ステージを区別しない。
   */
  excelRowDiff = $state<ExcelRowDiffDto | null>(null);

  /* ---------------------------------------------------------------- コミットログモード（決定 27） */

  /** 取得済みのコミット。新しい順。追加ページは末尾に足す（#20 を skip 付きで呼ぶ）。 */
  commits = $state<readonly CommitSummaryDto[]>([]);
  logLoading = $state(false);
  /** これ以上のページが無い（最後の応答が logPageSize 未満だった）。 */
  logComplete = $state(false);
  /** 選択中のコミットの oid。 */
  selectedCommit = $state<string | null>(null);
  commitFiles = $state<readonly CommitFileChangeDto[]>([]);
  commitFilesLoading = $state(false);
  /** コミット詳細「変更」タブで選択中のファイル。 */
  selectedCommitPath = $state<string | null>(null);
  commitDiff = $state<FileDiffDto | null>(null);
  commitDiffLoading = $state(false);
  commitDetailTab = $state<'info' | 'changes'>('info');

  /**
   * コミット関係の要求の世代番号。#diffSeq と同じ理由（古い応答で新しい選択を上書きしない）。
   * 描画に使わないので $state にしない。
   */
  #commitFilesSeq = 0;
  #commitDiffSeq = 0;

  /**
   * diff 要求の世代番号。$state にしない（描画に使わないため）。
   *
   * diffGet は ipcRenderer.invoke なので途中で止められない。古い応答が後から
   * 届いて新しい選択の diff を上書きしないよう、最後に投げた要求だけを採る。
   */
  #diffSeq = 0;

  /* ---------------------------------------------------------------- stash（決定 31） */

  /**
   * stash スタック（新しい順）。**main はスナップショットを持たない**ので、
   * これが renderer 側の唯一の正本になる（branches と違い、読むたびに git が走る）。
   */
  stashes = $state<readonly StashEntryDto[]>([]);
  /**
   * #28 を一度でも打ったか。`commits.length > 0` のような「中身の有無」では代用できない
   * ——**stash が 0 件なのは普通の状態**なので、件数で判定すると解放モードを開くたびに
   * git が走り直す。
   */
  stashesLoaded = $state(false);
  stashesLoading = $state(false);
  /** 選択中の stash の oid。番号は drop / pop でずれるので oid で持つ。 */
  selectedStash = $state<string | null>(null);
  stashFiles = $state<readonly CommitFileChangeDto[]>([]);
  stashFilesLoading = $state(false);
  /** stash 詳細で選択中のファイル。 */
  selectedStashPath = $state<string | null>(null);
  stashDiff = $state<FileDiffDto | null>(null);
  stashDiffLoading = $state(false);
  /** Stash 保存モードのメッセージ欄。コミットメッセージとは別に持つ（用途が違う）。 */
  stashMessage = $state('');

  /** stash 関係の要求の世代番号。#commitFilesSeq と同じ理由。 */
  #stashFilesSeq = 0;
  #stashDiffSeq = 0;

  commitMessage = $state('');
  amend = $state(false);
  /**
   * amend のチェックで流し込んだ HEAD のメッセージ（#50）。
   * チェックを外したとき、流し込んだまま手を付けていなければ欄を空に戻すための控え。
   */
  #amendPrefill: string | null = null;
  /** 「コミット&プッシュ」の確認ダイアログを出しているか。 */
  commitPushConfirmOpen = $state(false);
  /**
   * コミット欄の「同時にプッシュ」（2026-10-02、利用者の指示でボタンからチェックボックスへ）。
   * **保存しない**（起動し直すとオフ）。取り消しの難しい操作を、前回の状態のまま
   * 気づかずに実行させないため。アプリを閉じるまではタブを跨いでも保つ。
   */
  pushWithCommit = $state(false);

  /**
   * 実行中の `#run` の本数。
   *
   * boolean で持つと、**並行する `#run` 同士が互いの busy を上書きする**
   * （先に終わったほうが、まだ走っている操作の busy を解除してしまう）。
   * 読む側（ボタンの disabled 等）の意味は boolean のままにするので、露出は `busy` の getter。
   */
  #busyCount = $state(0);

  /** 何かしらの操作が実行中か。 */
  get busy(): boolean {
    return this.#busyCount > 0;
  }

  /**
   * 直近の失敗。**自動では消さない**——同期的に読む呼び出し元が多いため。
   * 消える口は次の操作の開始（`#run` の冒頭）と `dismissError()`。履歴は `errorLog`。
   *
   * **これ自体は描画しない**（決定 26 の 2026-09-19 改定で画面下端のエラー帯を廃止した）。
   * 利用者に見える口は実行ログパネルの「エラー」タブで、そこへ導くのは `#revealErrorLog()`。
   * ここに残しているのは「直近の失敗」を同期的に問い合わせる先が要るため。
   */
  error = $state<FtErrorDto | null>(null);

  /** 失敗の履歴（新しい順）。上限 ERROR_LOG_LIMIT 件。 */
  #errorLog = $state<ErrorLogEntry[]>([]);
  #errorSeq = 0;

  get errorLog(): readonly ErrorLogEntry[] {
    return this.#errorLog;
  }

  /**
   * パネルに出す失敗。**実行ログと同じ表示範囲の規則に従う**（visibleCommandLog と対称）。
   *
   * 「開いているすべてのリポジトリ」を選んだときだけ、**タブに属さない失敗**（クローンは
   * セッションが立つ前に走るので sessionId が null）と**閉じたタブの失敗**が出る。
   * 既定（アクティブなタブの分だけ）では辿り着けないので、
   * パネルは空のときの文言でチェックを入れるよう案内する。
   */
  get visibleErrorLog(): readonly ErrorLogEntry[] {
    if (this.commandLogScope === 'all') return this.#errorLog;
    const id = this.activeId;
    if (id === null) return [];
    return this.#errorLog.filter((e) => e.sessionId === id);
  }

  clearErrorLog(): void {
    this.#errorLog = [];
  }

  pendingConfirmation = $state<PendingConfirmation | null>(null);
  focusRefreshPrompt = $state<{ sessionId: string } | null>(null);

  /** 実行ログ（全タブ分、新しい順）。main の追記通知（onCommandLogged）で増える。 */
  commandLog = $state<CommandLogEntryDto[]>([]);
  showCommandLog = $state(false);
  /**
   * パネルのどちらの内容を見せるか。
   *
   * **パネルのローカル状態ではなく AppState に置く。** 失敗したときに `#setError` が
   * 「エラー」へ切り替えるので、パネルの外から決められる必要がある
   * （ローカルに持つと、開くたび必ず「コマンド」から始まり、自動で開いても失敗が見えない）。
   */
  commandLogView = $state<'log' | 'errors'>('log');
  /**
   * 実行ログの表示範囲。tab はアクティブなタブの実行だけ、all はすべて
   * （クローンのようにタブに属さない実行や、閉じたタブの実行も含む）。
   */
  commandLogScope = $state<'tab' | 'all'>('tab');

  /** パネルに出す実行ログ。 */
  get visibleCommandLog(): CommandLogEntryDto[] {
    if (this.commandLogScope === 'all') return this.commandLog;
    const id = this.activeId;
    if (id === null) return [];
    return this.commandLog.filter((e) => e.sessionId === id);
  }

  /**
   * 「新しいブランチを作成」ダイアログの開閉。
   * 開くボタンはブランチペインにあるが、ダイアログ自体は App.svelte の最上位に置く
   * （ペインの中に position: fixed を置くと後続のペインに隠れる）。
   */
  createBranchOpen = $state(false);

  /**
   * プッシュのダイアログ。
   * 開くボタンはツールバー段にあるが、ダイアログ自体は App.svelte の最上位に置く
   * （createBranchOpen と同じ理由）。
   */
  pushDialogOpen = $state(false);

  /**
   * 「リポジトリを開く」のポップアップ（ローカル／クローンを選ばせる）の表示位置。null なら出していない。
   * 押す口は 2 つ（初期画面のボタンとタブ段の「＋」）あるが、メニューは App.svelte の最上位に 1 つだけ置く
   * （タブ段はドラッグ領域かつ横スクロールの器なので、その中に出すとクリックが吸われたり切れたりする）。
   */
  openRepoMenu = $state<{ x: number; y: number } | null>(null);

  /** クローンのダイアログ。置き場所は createBranchOpen と同じ理由で App.svelte の最上位。 */
  cloneDialogOpen = $state(false);
  /**
   * 最終確認中のクローン要求。null なら確認を出していない（入力ダイアログを出している）。
   * 実行とクローン中の進捗表示も確認ダイアログ（CloneConfirmDialog）が受け持つ。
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

  /** セッションごとの状態。タブ切替で一覧を取り直さないためのキャッシュ。 */
  readonly #cache = new SvelteMap<
    string,
    {
      summary: StatusSummaryDto | null;
      staged: Section;
      changes: Section;
      all: Section;
      selected: SelectedFile | null;
      branches: readonly BranchDto[];
      remotes: readonly string[];
      commits: readonly CommitSummaryDto[];
      logComplete: boolean;
      selectedCommit: string | null;
      commitFiles: readonly CommitFileChangeDto[];
      selectedCommitPath: string | null;
      commitDiff: FileDiffDto | null;
      stashes: readonly StashEntryDto[];
      stashesLoaded: boolean;
      selectedStash: string | null;
      stashFiles: readonly CommitFileChangeDto[];
      selectedStashPath: string | null;
      stashDiff: FileDiffDto | null;
      /** Excel 差分モードで選んでいたファイル。中身は戻ったときに取り直す（main のキャッシュに当たる）。 */
      excelPath: string | null;
    }
  >();

  get activeSession(): SessionDto | null {
    return this.sessions.find((s) => s.id === this.activeId) ?? null;
  }

  /** 縦帯下端の設定ボタンにバッジを出すか（決定 29）。 */
  get hasUpdateAvailable(): boolean {
    return this.updateState.outcome === 'new-version';
  }

  get canCommit(): boolean {
    if (this.busy || this.activeId === null) return false;
    if (this.commitMessage.trim().length === 0) return false;
    return this.amend || (this.summary?.counts.staged ?? 0) > 0;
  }

  /** amend できるか。コミットが 1 つも無いリポジトリでは直前のコミットが無い。 */
  get canAmend(): boolean {
    return (this.summary?.head?.oid ?? null) !== null;
  }

  /**
   * 「コミット&プッシュ」を押せるか。
   * amend とは組み合わせない（プッシュ済みを書き換えると非 fast-forward で必ず拒否される）。
   * 行き先が決まらない場合（上流の枝名が違う等）はコミット後にプッシュダイアログを開くので、
   * ここではブランチ上にいてリモートがあることだけを見る。
   */
  get canCommitAndPush(): boolean {
    return this.canCommit && this.canPushWithCommit;
  }

  /** 「同時にプッシュ」を選べるか（amend 中・detached・リモート無しでは選べない）。 */
  get canPushWithCommit(): boolean {
    return !this.amend && this.currentBranch !== null && this.remotes.length > 0;
  }

  /** コミットボタンがプッシュまで行うか。チェックが入っていても選べない状況なら行わない。 */
  get commitPushes(): boolean {
    return this.pushWithCommit && this.canPushWithCommit;
  }

  /** コミットボタン。「同時にプッシュ」が効いていればコミット&プッシュ（確認つき）。 */
  async submitCommit(): Promise<void> {
    if (this.commitPushes) await this.requestCommitAndPush();
    else await this.commit();
  }

  /**
   * stash に保存できるか。作業ツリーに変更（追跡済み・未追跡を問わない）がある＋メッセージがある。
   *
   * **0 件で押させないのはここが唯一の防壁。** 退避するものが無いと git は
   * `No local changes to save` を出して exit 0 のまま stash を作らない（#27 の実測表 2 行目）ので、
   * 押させると「保存できた」ように見えて何も起きない。
   */
  get canSaveStash(): boolean {
    if (this.busy || this.activeId === null) return false;
    if (this.stashMessage.trim().length === 0) return false;
    return (this.summary?.counts.total ?? 0) > 0;
  }

  /** 選択中の stash。一覧から引き直すので、pop / drop で消えたら null になる。 */
  get selectedStashEntry(): StashEntryDto | null {
    if (this.selectedStash === null) return null;
    return this.stashes.find((s) => s.oid === this.selectedStash) ?? null;
  }

  /**
   * ブランチペインで展開中のフォルダ（アクティブなリポジトリの分だけ）。
   * 既定は全折りたたみなので、設定には「開いている側」を保存している。
   */
  get branchExpanded(): readonly string[] {
    const root = this.activeSession?.root ?? null;
    if (root === null || this.settings === null) return EMPTY_EXPANDED;
    return this.settings.branchExpanded[root] ?? EMPTY_EXPANDED;
  }

  /** 今いるブランチ名。detached HEAD やリポジトリ未取得では null（作成の起点に使えない）。 */
  get currentBranch(): string | null {
    const head = this.summary?.head ?? null;
    if (head === null || head.detached) return null;
    return head.branch;
  }

  /**
   * HEAD が指しているコミットの件名。無ければ null。
   *
   * 出すのはリポジトリタブ（決定 24）だけ。
   *
   * 出所は取得済みのブランチ一覧（対応表 #3 の `%(contents:subject)`）なので git は増えない。
   * **どのブランチかは一覧の `isHead` ではなく status 由来の `currentBranch` で決める。**
   * ブランチ切替・作成の直後は一覧を取り直さない（#12 → #2 / #14 → #2）ので、
   * 一覧側の `isHead` は古いままになる。
   */
  get headSubject(): string | null {
    const head = this.summary?.head ?? null;
    if (head === null || head.oid === null) return null;

    const current = this.currentBranch;
    if (current !== null) {
      return this.branches.find((b) => !b.isRemote && b.shortName === current)?.subject ?? null;
    }
    // detached HEAD。`*` 印の付く ref が無いので oid の一致で探す
    return this.branches.find((b) => b.oid === head.oid)?.subject ?? null;
  }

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

  async initialize(): Promise<void> {
    const [info, env, settings, list, updateState] = await Promise.all([
      this.#ft.appGetInfo(),
      this.#ft.appGetEnvironment(),
      this.#ft.settingsGet(),
      this.#ft.sessionList(),
      this.#ft.updateGetState(),
    ]);

    if (info.ok) this.appInfo = info.value;
    if (env.ok) this.environment = env.value;
    if (settings.ok) {
      this.settings = settings.value;
      applyTheme(settings.value.theme);
    }
    if (list.ok) {
      this.sessions = [...list.value.sessions];
      this.activeId = list.value.activeId;
      if (this.activeId !== null) await this.reloadAll();
    }
    /*
     * 起動時の自動確認（決定 29）は main 側で本体表示から数秒後に走る。
     * ここで取っておくのは、それが renderer の初期化より先に終わっていた場合の取りこぼし対策。
     * 後から届く分は onUpdateAvailable が更新する。
     */
    if (updateState.ok) this.updateState = updateState.value;
    this.#ft.onUpdateAvailable((event) => {
      this.updateState = { outcome: 'new-version', version: event.version };
    });

    // main 側の自動更新（ウィンドウ復帰時）を受けて表示を合わせる
    this.#ft.onSessionChanged((event) => {
      if (event.sessionId !== this.activeId) return;
      const id = event.sessionId;
      void this.#updating(id, () => this.#reflect(id, () => this.reloadActive()));
    });

    // refocusUpdateMode === 'modal' のとき、main はここに「更新するか」を委ねてくる
    this.#ft.onFocusRefreshPrompt((event) => {
      if (event.sessionId !== this.activeId) return;
      this.focusRefreshPrompt = event;
    });

    /*
     * 実行中の git コマンド（決定 26）。
     * ここでセッションを絞り込まないのは、終了通知を取りこぼすと配列に残り続けるため。
     * 全タブ分を溜めて、表示する段（runningCommand）で絞る。
     */
    this.#ft.onCommandStart((event) => {
      this.runningCommands = [...this.runningCommands, event];
      this.#syncGitActivity(event.sessionId);
    });
    this.#ft.onCommandEnd((event) => {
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
    this.#ft.onCommandLogged((entry) => {
      if (this.commandLog.some((e) => e.seq === entry.seq)) return;
      this.commandLog = [entry, ...this.commandLog].slice(0, COMMAND_LOG_LIMIT);
    });

    /*
     * クローンの段階表（docs/01-architecture.md 6 章）。main で 200ms に間引かれて届く。
     * クローン中でなければ捨てる（終わった後に遅れて届いた行で表示を書き戻さない）。
     */
    this.#ft.onCloneProgress((event) => {
      if (!this.cloning) return;
      this.cloneStages = event.stages;
    });
  }

  /**
   * このタブに読み込み帯を出すか（決定 26）。
   * 意味は「このタブに出ている内容は古く、まもなく変わる」。発動条件は tabActivity.ts。
   */
  isUpdating(id: string): boolean {
    return this.#tabActivity.isShown(id);
  }

  /**
   * リポジトリを開く。**タブを先に立ててから読み込む**（2 段階）。
   *
   * 1 段目 sessionPickAndCreate は対応表 #1 だけなのですぐ返る。そこでタブを足して
   * アクティブにしてから、2 段目 sessionLoad（#2 → #3 → #4）を投げる。
   *
   * 順序を逆にしてはいけない。読み込みが終わるまでタブが現れないと、
   * 巨大リポジトリでは数十秒のあいだ画面が前のタブのまま動かず、
   * コマンドバーも（実行中のセッションがアクティブでないため）何も映さない。
   * アプリが固まったようにしか見えなくなる。
   */
  /*
   * `#run` で包むのは 1 段目（フォルダ選択と #1）のため。ここが返らないと——切断された UNC や
   * オフラインの OneDrive を選ぶと #1 はタイムアウトまで返らない——タブもまだ無く、
   * コマンドバーにも映らない（#1 は track() を通らない）ので、**手がかりがひとつも無い**。
   * busy が立てば少なくとも操作中だと分かる。2 段目の読み込み帯は `#addOpenedTab` が出す。
   */
  async openRepository(): Promise<void> {
    await this.#run(async () => {
      const picked = await this.#ft.sessionPickAndCreate();
      if (!this.#check(picked) || picked.value === null) return;
      await this.#addOpenedTab(picked.value);
    });
  }

  /* ---------------------------------------------------------------- 開く口のポップアップとクローン */

  showOpenRepositoryMenu(x: number, y: number): void {
    this.openRepoMenu = { x, y };
  }

  closeOpenRepositoryMenu(): void {
    this.openRepoMenu = null;
  }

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
    const picked = await this.#ft.clonePickDirectory();
    if (!this.#check(picked)) return null;
    return picked.value;
  }

  /**
   * クローンしてタブを立てる（対応表 #37 → #1、その後 #2 〜 #4 は openRepository と同じ 2 段目）。
   *
   * ダイアログは閉じない（完了表示・ヒント・生ログを読ませるため。決定 9）。
   * git の失敗や中止は結果（cloneOutcome）で届き、エラー帯には出さない。エラー帯に出るのは
   * 入力検証の違反（ok: false）だけ。クローン自体ができていれば、失敗・中止でもタブを立てる。
   *
   * `#run`（busy）は使わない。大規模クローンは数時間かかりうるので、その間アプリ全体を busy にしない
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
       * そのまま渡してくるが、Proxy は IPC の structured clone を通らず
       * 「An object could not be cloned.」で git を起動する前に落ちる。
       */
      const plain: CloneRequest = { url: req.url, parentDir: req.parentDir, name: req.name, mode: req.mode };
      const result = await this.#ft.sessionCloneAndCreate(plain);
      if (!this.#check(result)) return;
      outcome = result.value;
      this.cloneOutcome = outcome;
      // 結果の段階表が最終形。git を走らせなかった場合（既存タブ・git 未導入）は空なので、届いていた表を残す
      if (outcome.stages.length > 0) this.cloneStages = outcome.stages;
    } catch (err) {
      // クローンはまだタブに属さないので sessionId は null
      this.#setError({ kind: 'internal', message: err instanceof Error ? err.message : '不明なエラー' }, null);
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
    this.#check(await this.#ft.cloneCancel());
  }

  /**
   * 1 段目で立ったセッションをタブとして見せ、2 段目（sessionLoad）を投げる。
   * ローカルを開く経路とクローンの経路で共用する。
   */
  async #addOpenedTab(opened: SessionDto): Promise<void> {
    // 既に開いているリポジトリを選んだときはタブを増やさず、そのタブへ切り替える
    if (this.sessions.some((s) => s.id === opened.id)) {
      await this.activate(opened.id);
      return;
    }

    this.#saveCache();
    this.sessions = [...this.sessions, opened];
    this.activeId = opened.id;
    this.#clearActive();

    // 中身がまだ無いタブなので、読み込み帯は遅延なしで出す
    await this.#run(() =>
      this.#updating(
        opened.id,
        async () => {
          const loaded = await this.#ft.sessionLoad(opened.id);
          if (!this.#check(loaded)) return;
          await this.#reflect(opened.id, () => this.reloadAll());
        },
        true,
      ),
    );
  }

  /**
   * タブ切替。読み込み済みのタブは、一覧の取り直しをせずキャッシュから復元する。
   *
   * キャッシュが無いタブ（復元直後でまだ読み込んでいない・操作中に離れて捨てた）は
   * **先に切り替えてから読み込む**。main は sessionActivate の中で #2 〜 #4 を走らせるので、
   * 応答を待ってから activeId を移すと、その間の git がコマンドバーに映らず、
   * 画面も前のタブのまま固まって見える（リポジトリを開くときと同じ理由）。
   */
  async activate(id: string): Promise<void> {
    if (id === this.activeId) return;
    this.#saveCache();

    const cached = this.#cache.get(id);
    if (cached === undefined) {
      this.activeId = id;
      this.#clearActive();
      // 中身がまだ無いタブなので、読み込み帯は遅延なしで出す
      await this.#updating(
        id,
        async () => {
          const result = await this.#ft.sessionActivate(id);
          if (!this.#check(result)) return;
          await this.#reflect(id, () => this.reloadAll());
        },
        true,
      );
      return;
    }

    const result = await this.#ft.sessionActivate(id);
    if (!this.#check(result)) return;

    this.activeId = id;
    this.summary = cached.summary;
    this.staged = cached.staged;
    this.changes = cached.changes;
    this.all = cached.all;
    // モードは全タブ共通なので、別のモードで選んだまま残っている選択を今のモードの一覧へ合わせる
    this.selected = cached.selected === null ? null : this.#alignSide(cached.selected);
    this.branches = cached.branches;
    this.remotes = cached.remotes;
    this.commits = cached.commits;
    this.logComplete = cached.logComplete;
    this.selectedCommit = cached.selectedCommit;
    this.commitFiles = cached.commitFiles;
    this.selectedCommitPath = cached.selectedCommitPath;
    this.commitDiff = cached.commitDiff;
    this.stashes = cached.stashes;
    this.stashesLoaded = cached.stashesLoaded;
    this.selectedStash = cached.selectedStash;
    this.stashFiles = cached.stashFiles;
    this.selectedStashPath = cached.selectedStashPath;
    this.stashDiff = cached.stashDiff;
    this.#invalidateDiff();
    if (this.viewMode === 'excel') {
      // Excel 差分モードは作業ツリーの選択を見ていない。選んでいた Excel だけを戻す
      this.excel.restore(cached.excelPath);
      await this.excel.ensure();
      return;
    }
    if (cached.selected !== null) await this.loadDiff(cached.selected);
  }

  /** タブのドラッグ並び替え中のプレビュー。IPC は呼ばない。 */
  reorderTabs(order: readonly string[]): void {
    const sessions = this.sessions;
    this.sessions = order
      .map((id) => sessions.find((s) => s.id === id))
      .filter((s): s is SessionDto => s !== undefined);
  }

  /** ドロップ確定時に一度だけ呼び、並び順を main 側（再起動用の openRepositories 含む）に反映する。 */
  async commitTabOrder(): Promise<void> {
    const result = await this.#ft.sessionReorder(this.sessions.map((s) => s.id));
    this.#check(result);
  }

  async closeTab(id: string): Promise<void> {
    const result = await this.#ft.sessionClose(id);
    if (!this.#check(result)) return;
    this.#cache.delete(id);
    this.#tabActivity.forget(id);

    const list = await this.#ft.sessionList();
    if (!list.ok) return;
    this.sessions = [...list.value.sessions];
    this.activeId = list.value.activeId;
    this.#clearActive();
    if (this.activeId !== null) await this.reloadAll();
  }

  /**
   * 手動更新。決定 14 のもう一方の入口。
   *
   * 非アクティブの間に外部（ターミナル・他のツール）でブランチが操作されている可能性があるため、
   * 表示しているものはすべて取り直す。git の実行回数は main 側の scope が決めるので、
   * ここでブランチを読み直しても git は増えない（#3 は 'full' のときに main が既に実行済み）。
   */
  async refresh(scope: 'status' | 'full' = 'full'): Promise<void> {
    const id = this.activeId;
    if (id === null) return;
    await this.#run(() =>
      this.#updating(id, async () => {
        const result = await this.#ft.sessionRefresh(id, scope);
        if (!this.#check(result)) return;
        await this.#reflect(id, async () => {
          await this.reloadAll();
          /*
           * 履歴を見ているのに更新しても変わらない、では筋が通らないので取り直す。
           * 対応表の例外「『更新』ボタン（コミットログモード）: #2 → #3 → #20」。
           * **差分モードでは走らせない**（見えていないものを取り直さない）。
           */
          if (this.viewMode === 'log' && this.activeId === id) await this.loadLog();
          // Stash 解放モードも同じ理由で取り直す（見ているものが変わらないのは筋が通らない）
          if (this.viewMode === 'stash-list' && this.activeId === id) await this.loadStashes();
        });
      }),
    );
  }

  /**
   * 表示物をすべて取り直す（更新ボタン・タブの切り替わり）。
   * 書き込み操作の後は main がブランチを取り直さないので、こちらではなく reloadActive を使う。
   */
  async reloadAll(): Promise<void> {
    await this.reloadActive();
    await this.reloadBranches();
    await this.reloadRemotes();
  }

  /** リモート名の取り直し。ブランチ一覧と同じく main のスナップショットを読むだけ。 */
  async reloadRemotes(): Promise<void> {
    const id = this.activeId;
    if (id === null) return;
    const result = await this.#ft.remoteList(id);
    // 待っている間に別のタブへ移られていたら、そちらの表示を上書きしない
    if (result.ok && id === this.activeId) this.remotes = [...result.value];
  }

  /** ブランチ一覧の取り直し。main のスナップショットを読むだけで git は動かない。 */
  async reloadBranches(): Promise<void> {
    const id = this.activeId;
    if (id === null) return;
    const result = await this.#ft.branchList(id);
    // 待っている間に別のタブへ移られていたら、そちらの表示を上書きしない
    if (result.ok && id === this.activeId) this.branches = [...result.value];
  }

  async reloadActive(): Promise<void> {
    const id = this.activeId;
    if (id === null) return;

    /*
     * 3 つの一覧をいつも揃えて取る。どれも main のスナップショットを切り出すだけで git は動かず、
     * モードを切り替えた瞬間に取り直しを待たせずに済む（'all' は Stash 保存モードでだけ見える）。
     */
    const [summary, staged, changes, all] = await Promise.all([
      this.#ft.statusGetSummary(id),
      this.#ft.statusGetPage(id, { offset: 0, limit: PAGE_LIMIT, filter: { group: 'staged' } }),
      this.#ft.statusGetPage(id, { offset: 0, limit: PAGE_LIMIT, filter: { group: 'changes' } }),
      this.#ft.statusGetPage(id, { offset: 0, limit: PAGE_LIMIT, filter: { group: 'all' } }),
    ]);

    // 待っている間に別のタブへ移られていたら、そちらの表示を上書きしない
    if (id !== this.activeId) return;

    if (summary.ok) this.summary = summary.value;
    if (staged.ok) this.staged = { entries: [...staged.value.entries], total: staged.value.filteredTotal };
    if (changes.ok) this.changes = { entries: [...changes.value.entries], total: changes.value.filteredTotal };
    if (all.ok) this.all = { entries: [...all.value.entries], total: all.value.filteredTotal };

    if (this.selected !== null && !this.#stillPresent(this.selected)) {
      this.selected = null;
      this.#invalidateDiff();
      this.#invalidateUnity();
      this.unityView = null;
    } else if (this.selected !== null) {
      /*
       * **見ているものだけを読み直す。** Unity モードで `loadDiff` を呼ぶと、
       * 画面に出さない diff のために `diff:get` が 1 回余計に走る
       * （「見えていないもののために git を起動しない」。docs/00-decisions.md やらないこと）。
       */
      if (this.viewMode === 'unity') await this.loadUnity(this.selected);
      else if (this.viewMode !== 'excel') await this.loadDiff(this.selected);
    }
    /*
     * Excel 差分モードは一覧と選んでいるファイルを取り直す（status の世代が進んだので、
     * main は HEAD 側を #49 で読み直す）。対応表の例外「更新（Excel 差分モード）: #2 → #3 → #49」。
     */
    if (this.viewMode === 'excel' && id === this.activeId) await this.excel.reload();
  }

  /**
   * 仮想リストのスクロールに応じて追加のページを取る。
   *
   * **同じタブ・同じグループで要求中なら新しい要求は捨てる。** スクロール中は描画範囲が
   * 毎フレーム変わるので、捨てないと offset の違う要求が重なって飛ぶ。捨てた範囲は、
   * 応答で entries が変わったときに仮想リストが改めて要求する。
   */
  async loadMore(group: StatusGroupDto, offset: number): Promise<void> {
    const id = this.activeId;
    if (id === null) return;
    if (group !== 'staged' && group !== 'changes' && group !== 'all') return;
    const before = this.#section(group);
    if (offset >= before.total || before.entries[offset] !== undefined) return;

    const key = `${id}:${group}`;
    if (this.#pagesInFlight.includes(key)) return;
    this.#pagesInFlight.push(key);
    const page = await this.#ft
      .statusGetPage(id, { offset, limit: PAGE_LIMIT, filter: { group } })
      .finally(() => this.#pagesInFlight.splice(this.#pagesInFlight.indexOf(key), 1));
    if (!page.ok || this.activeId !== id) return;

    // 待っている間に一覧が取り直されていることがあるので、応答時点の中身に重ねる
    const merged = [...this.#section(group).entries];
    page.value.entries.forEach((entry, i) => {
      merged[page.value.offset + i] = entry;
    });
    const next: Section = { entries: merged, total: page.value.filteredTotal };
    if (group === 'staged') this.staged = next;
    else if (group === 'changes') this.changes = next;
    else this.all = next;
  }

  /** グループに対応する一覧。 */
  #section(group: 'staged' | 'changes' | 'all'): Section {
    if (group === 'staged') return this.staged;
    return group === 'changes' ? this.changes : this.all;
  }

  /**
   * ファイル一覧で行を選ぶ。**既に差分ペインに出ているファイルなら取り直さない。**
   * 同じ内容で置き換えるとスクロール位置が先頭に戻り、ちらついて見えるため。
   *
   * 内容が変わりうるのは git を動かしたときだけで、そちらは reloadActive が読み直す。
   */
  async select(file: SelectedFile): Promise<void> {
    /*
     * Unity モードでは行の diff を出さないので、`diff:get` ではなく
     * Unity のビューを取りに行く（決定 32）。見ていないものを取らない、という点は
     * コミットログモードが履歴をモードに入るまで取らないのと同じ考え方。
     */
    if (this.viewMode === 'unity') {
      if (this.#showingUnityOf(file)) {
        this.selected = file;
        return;
      }
      this.selected = file;
      await this.loadUnity(file);
      return;
    }

    if (this.#showingDiffOf(file)) {
      this.selected = file;
      return;
    }
    this.selected = file;
    await this.loadDiff(file);
  }

  /**
   * そのファイルの差分を今まさに出している（あるいは読んでいる最中）か。
   *
   * **未マージのファイルは `diff` ではなく `conflict` に入る**（loadDiff が振り分ける）。
   * ここで `conflict` を見ないと、コンフリクト中のファイルだけ「出していない」と判定され、
   * 選び直すたびに取り直しが走って、消したはずのちらつきがそこだけ戻る。
   * 取得に失敗した場合はどちらも null なので、選び直しは再試行になる（意図どおり）。
   */
  #showingDiffOf(file: SelectedFile): boolean {
    const current = this.selected;
    if (current === null || current.path !== file.path || current.side !== file.side) {
      return false;
    }
    // 読み込み中なら、その要求は選択中のファイル（＝この file）のもの
    if (this.diffLoading) return true;
    return (
      this.diff?.path === file.path || this.conflict?.path === file.path || this.excelRowDiff?.path === file.path
    );
  }

  /**
   * 差分ペインに出ている中身が、選択中のファイル（とステージ側）のものか。
   *
   * 偽のとき差分ペインは中身を出さずに「読み込み中…」にする。他のモード（Unity など）で
   * 別のファイルを選んでから戻ると、`diff` には前のファイルの中身が残っている。それを
   * 1 フレームでも見せると、見出し（選択中のパス）と本文が食い違う。
   */
  get diffIsCurrent(): boolean {
    const file = this.selected;
    return file !== null && this.#diffShownKey === diffKeyOf(file);
  }

  /**
   * 差分ペインから呼ぶ。選択中のファイルの差分がまだ出ていなければ取りに行く（2026-10-02）。
   *
   * 他のモードでファイルを選んでも diff は取らない（見えていないもののために git を起動しない）。
   * そのぶん、差分ペインに戻った瞬間に**食い違っているときだけ** 1 回取る。同じファイルなら 0 回。
   * Unity の `ensureUnity` と対の作り。
   */
  async ensureDiff(): Promise<void> {
    const file = this.selected;
    if (file === null || this.activeId === null) return;
    const key = diffKeyOf(file);
    if (this.#diffShownKey === key) return;
    if (this.diffLoading && this.#diffRequestedKey === key) return;
    await this.loadDiff(file);
  }

  /**
   * 選択中のファイルの中身を取りに行く。
   *
   * **未マージのファイルだけは行き先が違う**（`diff:get` ではなく `conflict:get`）。
   * `git diff` は未マージに結合 diff しか出さず、マーカーの中身が読めないため。
   * どちらも世代番号は `#diffSeq` を共有する——同じ「選択に伴う読み取り」であり、
   * 別々に持つと片方の古い応答がもう片方を上書きしうる。
   */
  async loadDiff(file: SelectedFile): Promise<void> {
    const id = this.activeId;
    if (id === null) return;
    const seq = (this.#diffSeq += 1);
    const key = diffKeyOf(file);
    const unmerged = this.#isUnmerged(file);
    this.selectedUnmerged = unmerged;
    /*
     * **同じファイルの読み直しでは「読み込み中…」に差し替えない**（2026-10-01、利用者の指示）。
     * 差し替えると中身が縮んでスクロールが先頭へ戻る。hunk ステージや更新のたびに
     * 見ていた位置を失わないよう、古い中身を出したまま裏で取り直す。
     * 先頭へ戻すのは別のファイルを表示したときだけ（lib/scrollMemory.ts）。
     */
    this.#diffRequestedKey = key;
    if (this.#diffShownKey !== key) this.diffLoading = true;
    try {
      if (unmerged) {
        const result = await this.#ft.conflictGet(id, file.path);
        // 追い越された要求の応答は捨てる
        if (seq !== this.#diffSeq) return;
        this.#diffShownKey = key;
        if (result.ok) {
          this.diff = null;
          this.conflict = result.value;
          this.excelRowDiff = null;
          this.diffError = null;
          return;
        }
        this.#failDiff(result.error, id);
        return;
      }

      /*
       * Excel ファイル（決定 33）。`diff:get` は打たず、行単位の比較を取る
       * （HEAD ↔ 作業ツリー。ステージ済みの行を選んでも同じものを出す）。
       */
      if (isRowDiffPath(file.path)) {
        const rows = await this.#ft.excelGetRowDiff(id, file.path);
        if (seq !== this.#diffSeq) return;
        // 「Excel モードで開く」で止められた要求（main は最新の要求だけを生かす）は失敗ではない
        if (!rows.ok && rows.error.kind === 'cancelled') return;
        this.#diffShownKey = key;
        if (rows.ok) {
          this.diff = null;
          this.conflict = null;
          this.excelRowDiff = rows.value;
          this.diffError = null;
          return;
        }
        this.#failDiff(rows.error, id);
        return;
      }

      const result = await this.#ft.diffGet(id, file.path, file.side);
      if (seq !== this.#diffSeq) return;
      this.#diffShownKey = key;
      if (result.ok) {
        this.diff = result.value;
        this.conflict = null;
        this.excelRowDiff = null;
        this.diffError = null;
        return;
      }
      this.#failDiff(result.error, id);
    } finally {
      // 新しい要求が走っているなら、その読み込み表示を消さない
      if (seq === this.#diffSeq) this.diffLoading = false;
    }
  }

  /**
   * 取得の失敗。
   *
   * 失敗を diff = null に畳むと「差分はありません。」と同じ見え方になる。
   * エラー帯（error）には出さない——選択に伴う読み取りなので、操作を始めた覚えが
   * 無いところで帯が出る。履歴と diffError に残して、描画側が出し分ける。
   */
  #failDiff(error: FtErrorDto, id: string): void {
    this.diff = null;
    this.conflict = null;
    this.excelRowDiff = null;
    this.diffError = error;
    this.#logError(error, id);
  }

  /**
   * そのファイルが未マージか。一覧のエントリから見る。
   *
   * 未マージは「変更」側と Stash 保存モードの一覧にしか現れない（statusView の
   * `changes` / `all` グループ）ので、ステージ済み側の選択は見るまでもない。まだページを
   * 取っていない位置の行は `undefined` なので、その場合は通常の diff として扱う（取り直せば直る）。
   */
  #isUnmerged(file: SelectedFile): boolean {
    if (file.side === 'staged') return false;
    return this.#section(groupOf(file.side)).entries.some((e) => e?.path === file.path && e.kind === 'unmerged');
  }

  /** 飛んでいる diff 要求を無効にしてから差分を消す。 */
  #invalidateDiff(): void {
    this.#diffSeq += 1;
    this.#diffShownKey = null;
    this.#diffRequestedKey = null;
    this.diff = null;
    this.conflict = null;
    this.excelRowDiff = null;
    this.selectedUnmerged = false;
    this.diffError = null;
  }

  /**
   * コンフリクト 1 件を採用する（conflict:resolve）。git は動かない。
   *
   * 送るのは座標と採り方だけ。本文は main が読み直した側から作る
   * （hunk のステージと同じ。決定「やらないこと」のパッチ文字列の項）。
   * 書き戻してもインデックスは変わらないので status は動かないが、
   * `#operate` の取り直しで**マーカーが 1 つ減った表示**に更新される。
   */
  resolveConflict(section: ConflictSectionDto, choice: ConflictChoiceDto): Promise<void> {
    const path = this.selected?.path;
    if (path === undefined) return Promise.resolve();
    return this.#operate(() =>
      this.#ft.conflictResolve(this.#id(), {
        path,
        section: {
          index: section.index,
          startLine: section.startLine,
          endLine: section.endLine,
          ourCount: section.ourCount,
          theirCount: section.theirCount,
        },
        choice,
      }),
    );
  }

  /** 実行ログを main の保持分（最大 500 件）から取り直す。パネルを開いたときに呼ぶ。 */
  async reloadCommandLog(): Promise<void> {
    const result = await this.#ft.commandLogRecent(COMMAND_LOG_LIMIT);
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

  // ---------------------------------------------------------------- コミットログモード（決定 27）

  /** 今のモード。設定に永続化してあるので、再起動しても読んでいた続きから開く。 */
  get viewMode(): SettingsDto['viewMode'] {
    return this.settings?.viewMode ?? 'diff';
  }

  /**
   * 差分・Stash 保存・Unity は**作業ツリーを土台にする 3 モード**（決定 31 / 32）。
   * 替わるのは作業ツリーペイン下端の箱（Stash）と第 3 トラック（Unity）だけ。
   */
  get worktreeMode(): boolean {
    return this.viewMode === 'diff' || this.viewMode === 'stash' || this.viewMode === 'unity';
  }

  async setViewMode(mode: SettingsDto['viewMode']): Promise<void> {
    this.#leavingExcel(mode);
    await this.#writeSettings({ viewMode: mode });
    await this.#realignSelection();
  }

  /**
   * 選択を今のモードの一覧へ合わせる（純粋な変換。読み込みはしない）。
   *
   * Stash 保存モードの一覧は 1 パス 1 行（`combined`）、他のモードはステージ済み／変更の 2 つ。
   * 同じファイルを選んだまま行き来できるよう、パスはそのままに side だけを付け替える。
   * 2 つの一覧へ戻るときは、未ステージの変更がある（または未追跡・未マージの）ファイルなら
   * 変更の側、ステージ済みだけならステージ済みの側へ置く（`all` の行の状態で決める）。
   */
  #alignSide(file: SelectedFile): SelectedFile {
    if (this.viewMode === 'stash') {
      return file.side === 'combined' ? file : { path: file.path, side: 'combined' };
    }
    if (file.side !== 'combined') return file;
    const entry = this.all.entries.find((e) => e?.path === file.path);
    const stagedOnly =
      entry !== undefined && (entry.kind === 'ordinary' || entry.kind === 'renamed') && entry.worktree === '.';
    return { path: file.path, side: stagedOnly ? 'staged' : 'unstaged' };
  }

  /** モードを切り替えた直後に、選択の side を合わせて中身を読み直す（同じなら何もしない）。 */
  async #realignSelection(): Promise<void> {
    const current = this.selected;
    if (current === null) return;
    const aligned = this.#alignSide(current);
    if (aligned.side === current.side) return;
    this.selected = aligned;
    if (this.viewMode === 'diff' || this.viewMode === 'stash') await this.loadDiff(aligned);
  }

  // ---------------------------------------------------------------- Excel 差分モード（決定 33）

  /**
   * Excel 差分モードへ入る。**ブランチペインには触れない**（Unity モードと違い畳まない。
   * Excel 差分モードではブランチペインを不可視にして、その位置を Excel ファイル一覧に使う）。
   * 差分モードで Excel ファイルを選んでいたら、それを開いた状態で入る。
   */
  async enterExcelMode(): Promise<void> {
    const selected = this.selected;
    if (selected !== null && isOpenableExcelPath(selected.path)) this.excel.preselect(selected.path);
    await this.#writeSettings({ viewMode: 'excel' });
  }

  /**
   * Excel のコンフリクトを採用して作業ツリーへ書き戻す（決定 34）。index には触れない。
   *
   * 送るのは座標と側だけ（本文は main が読み直したものから作る）。作業ツリーがどちらの側とも違うときの
   * ファイル単位の採用は main が 'needs-confirmation' で断ってくるので、確認してから送り直す。
   * 書いた後は #operate の取り直し（reloadActive → excel.reload）で比較を作り直す。
   */
  resolveExcelConflict(resolution: ExcelResolveRequestDto['resolution']): Promise<void> {
    const view = this.excel.view;
    if (view === null || (view.conflict ?? null) === null) return Promise.resolve();
    const req: ExcelResolveRequestDto = { path: view.path, token: view.token, resolution };
    return this.#operate(
      (confirmed) => this.#ft.excelResolveConflict(this.#id(), req, confirmed),
      () => this.#operate(() => this.#ft.excelResolveConflict(this.#id(), req, true)),
    );
  }

  /** 差分ペインの「Excel モードで開く」。main のキャッシュに当たるので git は走らない。 */
  async openInExcelMode(path: string): Promise<void> {
    this.excel.preselect(path);
    await this.#writeSettings({ viewMode: 'excel' });
  }

  async setExcelFileListCollapsed(collapsed: boolean): Promise<void> {
    await this.#writeSettings({ excelFileListCollapsed: collapsed });
  }

  async setExcelFileListWidth(px: number): Promise<void> {
    const clamped = Math.min(1200, Math.max(120, Math.round(px)));
    await this.#writeSettings({ excelFileListWidth: clamped });
  }

  /** Excel 差分モードを離れるなら、重いもの（幾何・行）を手放す。main 側も同時に手放す。 */
  #leavingExcel(next: SettingsDto['viewMode']): void {
    if (this.viewMode === 'excel' && next !== 'excel') this.excel.release();
  }

  // ---------------------------------------------------------------- Unity Prefab 差分モード（決定 32）

  /** ヒエラルキー全体。プロパティの表は選んだノードのぶんだけ別に取る。 */
  unityView = $state<UnityViewDto | null>(null);
  /** 選択中のノードの表。 */
  unityNode = $state<UnityNodeDetailDto | null>(null);
  unitySelectedNode = $state<string | null>(null);
  /**
   * 展開中の GameObject（id の集合）。初期は「変更のある節までの経路」だけ。
   *
   * SvelteSet なので中身を書き換えるだけで画面が追従する（作り直さない）。
   */
  readonly unityExpanded = new SvelteSet<string>();
  /**
   * コンポーネントを見せている GameObject / PrefabInstance（id の集合。2026-10-02、利用者の指示）。
   * **初期は空＝コンポーネントはすべて畳む。** 名前をクリックしたものだけ開く。
   * 子の GameObject の開閉（unityExpanded）とは別に持つ。
   */
  readonly unityComponentsShown = new SvelteSet<string>();
  unityLoading = $state(false);
  unityNodeLoading = $state(false);
  unityError = $state<FtErrorDto | null>(null);
  /** guid の索引を作っている最中か（要件 11）。 */
  unityScriptsIndexing = $state(false);
  /**
   * 未マージの GameObject 単位の解消で、利用者が選んだ側（単位の id → ours / theirs。2026-10-10）。
   * **書き出した後の取り直しでも消さない**（同じファイルを見ている間は持ち続ける）。
   * 別のファイルへ移った・未マージでなくなったら捨てる。
   */
  readonly unityChoices = new SvelteMap<string, 'ours' | 'theirs'>();
  /**
   * 差分ペインの列幅（px。2026-10-10、利用者の指示で可変に）。3 列目（変更後／相手側）は残り全部。
   * アプリを開いている間だけ覚える（設定ファイルには書かない）。
   */
  unityKeyColumnWidth = $state(180);
  unityOldColumnWidth = $state(220);
  #unityChoicesPath: string | null = null;
  /** 索引で名前を引けるようになった guid の数。null なら未実施。 */
  unityScriptsResolved = $state<number | null>(null);

  /**
   * 世代番号。ビューとノードで**分ける**——独立した操作なので、
   * 片方の完了がもう片方を無効にしてはいけない。
   * ただしビューが進んだらノードも進める（`#invalidateUnity`）。
   *
   * 要件 12 の「読み込み中に他の操作をされたら読み込みを破棄する」はこれで満たす。
   * main 側の解析を途中で止める口は**作っていない**——実測で 50MB のシーンが 206ms、
   * 100MB でも 379ms なので、専用のキャンセル用チャネルを増やすほどの長さではない。
   */
  #unitySeq = 0;
  #unityNodeSeq = 0;

  /** Unity モードへ入る。**ブランチペインを畳むのは入るときだけ**（決定 32）。 */
  async enterUnityMode(): Promise<void> {
    this.#leavingExcel('unity');
    // 1 回の書き込みで両方を書く。2 回に分けると設定ファイルを 2 度書き、
    // sessionChanged も 2 度飛ぶ
    await this.#writeSettings({ viewMode: 'unity', branchPaneCollapsed: true });
    // Unity のビューは UnityPane が ensureUnity で取るので、ここでは side を合わせるだけ
    if (this.selected !== null) this.selected = this.#alignSide(this.selected);
  }

  /** Unity ペインの左右の分割幅の永続化。 */
  async setUnityHierarchyWidth(px: number): Promise<void> {
    const clamped = Math.min(1200, Math.max(160, Math.round(px)));
    await this.#writeSettings({ unityHierarchyWidth: clamped });
  }

  /**
   * 今出しているのがこのファイルの Unity ビューか。
   *
   * **先に「選択中のファイルと同じか」を見る。** 読み込み中かどうかを先に見ると、
   * 別のファイルを読んでいる最中の選択まで「もう出している」と答えてしまい、
   * 新しい選択が走らないまま**古い応答が最後に勝つ**（`#showingDiffOf` と同じ順序）。
   */
  #showingUnityOf(file: SelectedFile): boolean {
    const current = this.selected;
    if (current === null || current.path !== file.path || current.side !== file.side) {
      return false;
    }
    // 読み込み中なら、その要求は選択中のファイル（＝この file）のもの
    if (this.unityLoading) return true;
    const view = this.unityView;
    return view !== null && view.path === file.path && view.staged === (file.side === 'staged');
  }

  /**
   * Unity モードのペインから呼ぶ。選択中のファイルのビューがまだ無ければ取りに行く。
   *
   * **モードに入った瞬間に初めて走る。** 他のモードでいる限り
   * `#48` も diff も 1 度も実行しない（「見えていないもののために git を起動しない」）。
   */
  async ensureUnity(): Promise<void> {
    const file = this.selected;
    if (file === null || this.activeId === null) return;
    if (this.#showingUnityOf(file)) return;
    await this.loadUnity(file);
  }

  async loadUnity(file: SelectedFile): Promise<void> {
    const id = this.activeId;
    if (id === null) return;
    const seq = this.#invalidateUnity();
    this.unityLoading = true;
    try {
      // Unity モードの一覧はステージ済み／変更の 2 つなので combined は来ない（来ても作業ツリー側で読む）
      const result = await this.#ft.unityGetView(id, file.path, file.side === 'staged');
      // 追い越された要求の応答は捨てる（要件 12）
      if (seq !== this.#unitySeq) return;
      if (!result.ok) {
        this.unityView = null;
        this.unityError = result.error;
        return;
      }
      const previous = this.unityView;
      const previousNode = this.#unityKeptNode;
      this.unityView = result.value;
      this.unityError = null;
      this.#keepUnityChoices(result.value);
      /*
       * 同じ未マージファイルの取り直し（書き出しの後など）は、開閉と選択をそのまま残す。
       * 選んでいる途中で木が畳まれ直すと、どこまで選んだか見失う。
       */
      const sameConflict =
        previous !== null &&
        previous.path === result.value.path &&
        previous.conflict !== null &&
        result.value.conflict !== null;
      if (sameConflict && previousNode !== null && result.value.nodes.some((n) => n.id === previousNode)) {
        await this.selectUnityNode(previousNode);
        return;
      }
      this.#replaceUnityExpansion(initialUnityExpansion(result.value.nodes));
      // 最初に目がいくノード（最初の変更）を選んでおく。何も変わっていなければ先頭
      const first =
        result.value.nodes.find((n) => n.mark !== 'same') ?? result.value.nodes[0] ?? null;
      // 選んだのがコンポーネントなら、その持ち主のコンポーネントだけは開いておく
      // （表に出ている行がヒエラルキーのどこにも見えない、を避ける。他は畳んだまま）
      if (first !== null && first.kind === 'component' && first.parent >= 0) {
        const owner = result.value.nodes[first.parent];
        if (owner !== undefined) this.unityComponentsShown.add(owner.id);
      }
      if (first !== null) await this.selectUnityNode(first.id);
    } finally {
      if (seq === this.#unitySeq) this.unityLoading = false;
    }
  }

  /** ヒエラルキーでノードを選ぶ。表はここで初めて取りに行く。 */
  async selectUnityNode(nodeId: string): Promise<void> {
    const id = this.activeId;
    const view = this.unityView;
    if (id === null || view === null) return;

    this.unitySelectedNode = nodeId;
    const seq = (this.#unityNodeSeq += 1);
    this.unityNodeLoading = true;
    try {
      const result = await this.#ft.unityGetNode(id, view.path, view.staged, nodeId);
      if (seq !== this.#unityNodeSeq) return;
      this.unityNode = result.ok ? result.value : null;
      if (!result.ok) this.unityError = result.error;
    } finally {
      if (seq === this.#unityNodeSeq) this.unityNodeLoading = false;
    }
  }

  /**
   * ヒエラルキーの行をクリックしたとき。
   *
   * GameObject / PrefabInstance なら**コンポーネントを開く**。既に選んでいる行をもう一度押したら
   * 畳む（開きっぱなしで縦に伸び続けないように）。コンポーネントの行は選ぶだけ。
   */
  async clickUnityNode(nodeId: string, kind: UnityNodeDto['kind']): Promise<void> {
    if (kind !== 'component') {
      if (!this.unityComponentsShown.has(nodeId)) this.unityComponentsShown.add(nodeId);
      else if (this.unitySelectedNode === nodeId) this.unityComponentsShown.delete(nodeId);
    }
    await this.selectUnityNode(nodeId);
  }

  /** コンポーネントの折り畳み（立方体の右の twisty）を切り替える。選択は動かさない。 */
  toggleUnityComponents(nodeId: string): void {
    if (this.unityComponentsShown.has(nodeId)) this.unityComponentsShown.delete(nodeId);
    else this.unityComponentsShown.add(nodeId);
  }

  /** GameObject の折り畳みを切り替える。 */
  toggleUnityNode(nodeId: string): void {
    if (this.unityExpanded.has(nodeId)) this.unityExpanded.delete(nodeId);
    else this.unityExpanded.add(nodeId);
  }

  #replaceUnityExpansion(next: ReadonlySet<string>): void {
    this.unityComponentsShown.clear();
    this.unityExpanded.clear();
    for (const id of next) this.unityExpanded.add(id);
  }

  /**
   * 「1 パラメータだけステージ」／「コンポーネントをステージ」。
   *
   * 座標は main が計算して DTO に載せてくれているので、ここは**既存の
   * `stageHunks` / `unstageHunks` にそのまま流すだけ**。新しい口は増やさない
   * （パッチ本体を renderer から送らない決定はそのまま保たれる）。
   */
  async applyUnitySelection(selection: readonly HunkSelectionDto[] | null): Promise<void> {
    if (selection === null || selection.length === 0) return;
    const staged = this.unityView?.staged ?? false;
    /*
     * 取り直しはここでは呼ばない。`stageHunks` / `unstageHunks` の中の `#operate` が
     * `reloadActive` を通り、そこが Unity モードなら `loadUnity` を選ぶ。
     * ここでも呼ぶと #48 と diff がもう 1 往復ぶん無駄に走る。
     */
    await (staged ? this.unstageHunks(selection) : this.stageHunks(selection));
  }

  /**
   * guid からスクリプト名 / Prefab 名を引けるようにする（要件 11）。
   *
   * **利用者が押したときだけ走る。** 数千の `.meta` を読むので、
   * ファイルを選ぶたびに自動で走らせてよい処理ではない。
   * 済んだらビューを取り直して、名前の入った状態に差し替える。
   */
  async indexUnityScripts(): Promise<void> {
    const id = this.activeId;
    const file = this.selected;
    if (id === null || this.unityScriptsIndexing) return;

    this.unityScriptsIndexing = true;
    try {
      const result = await this.#ft.unityIndexScripts(id);
      if (!result.ok) {
        this.unityError = result.error;
        return;
      }
      this.unityScriptsResolved = result.value.resolved;
      if (file !== null) await this.loadUnity(file);
    } finally {
      this.unityScriptsIndexing = false;
    }
  }

  /** 取り直しの前に選んでいたノード（`#invalidateUnity` が選択を消す前に控える）。 */
  #unityKeptNode: string | null = null;

  /** 選択を、新しいビューの単位に合わせて残す／捨てる。 */
  #keepUnityChoices(view: UnityViewDto): void {
    const conflict = view.conflict;
    if (conflict === null || this.#unityChoicesPath !== view.path) {
      this.unityChoices.clear();
      this.#unityChoicesPath = conflict === null ? null : view.path;
      return;
    }
    for (const unit of [...this.unityChoices.keys()]) {
      if (!conflict.units.includes(unit)) this.unityChoices.delete(unit);
    }
  }

  /** ヒエラルキーの ours / theirs ボタン。同じ側をもう一度押したら選択を外す。 */
  chooseUnityUnit(unit: string, side: 'ours' | 'theirs'): void {
    if (this.unityChoices.get(unit) === side) this.unityChoices.delete(unit);
    else this.unityChoices.set(unit, side);
  }

  /**
   * 「書き出し」。選んだ側で組み立てた結果を作業ツリーへ書く（index には触れない）。
   *
   * 手で編集した作業ツリーを上書きするときは main が 'needs-confirmation' で断ってくるので、
   * 確認してから送り直す。書いた後は #operate の取り直し（reloadActive → loadUnity）でビューを作り直す。
   */
  writeUnityResolution(): Promise<void> {
    const view = this.unityView;
    const conflict = view?.conflict ?? null;
    if (view === null || conflict === null) return Promise.resolve();
    const req: UnityResolveRequestDto = {
      path: view.path,
      token: conflict.token,
      choices: [...this.unityChoices].map(([unit, side]) => ({ unit, side })),
    };
    return this.#operate(
      (confirmed) => this.#ft.unityResolveConflict(this.#id(), req, confirmed),
      () => this.#operate(() => this.#ft.unityResolveConflict(this.#id(), req, true)),
    );
  }

  /**
   * 「マージをキャンセル」（対応表 #51。Unity モード・Excel 差分モードで共有。決定 32・34）。main が
   * 'needs-confirmation'（abort-merge）で断ってくるので、確認してから送り直す。作業ツリーと index がマージ前に
   * 戻るので status と表示中のものを読み直す（失敗しても読み直す）。HEAD は動かないのでブランチ一覧・履歴は取り直さない。
   */
  abortMerge(): Promise<void> {
    const options = { reloadOnFailure: 'active' } as const;
    return this.#operate(
      (confirmed) => this.#ft.mergeAbort(this.#id(), confirmed),
      () => this.#operate(() => this.#ft.mergeAbort(this.#id(), true), undefined, undefined, options),
      undefined,
      options,
    );
  }

  /** ビューの世代を進め、ノード側も無効にする。 */
  #invalidateUnity(): number {
    this.#unityKeptNode = this.unitySelectedNode;
    this.#unityNodeSeq += 1;
    this.unityNode = null;
    this.unitySelectedNode = null;
    return (this.#unitySeq += 1);
  }

  /** Unity モードを離れたときに持ち物を手放す（100MB のシーンを掴み続けない）。 */
  releaseUnity(): void {
    this.unityChoices.clear();
    this.#unityChoicesPath = null;
    this.#invalidateUnity();
    this.unityView = null;
    this.unityError = null;
    this.unityLoading = false;
    this.unityNodeLoading = false;
    this.unityExpanded.clear();
    this.unityComponentsShown.clear();
  }

  /**
   * 履歴をまだ一度も取っていなければ取る。コミットログモードのペインから呼ぶ。
   *
   * **モードに入った瞬間に初めて #20 が走る。** 差分モードでいる限り履歴は取らない
   * （見えていないもののために git を起動しない。docs/00-decisions.md「やらないこと」）。
   */
  async ensureLog(): Promise<void> {
    if (this.activeId === null || this.logLoading || this.commits.length > 0) return;
    await this.loadLog();
  }

  /** 履歴の取り直し（1 ページ目から）。選択していたコミットは消える。 */
  async loadLog(): Promise<void> {
    const id = this.activeId;
    if (id === null) return;
    this.logLoading = true;
    try {
      const result = await this.#ft.logGetPage(id, 0);
      if (id !== this.activeId) return;
      if (!this.#check(result)) return;
      this.#clearLog();
      this.commits = [...result.value];
      this.logComplete = result.value.length < this.#logPageSize();
    } finally {
      this.logLoading = false;
    }
  }

  /**
   * スクロールが末尾に届いたときの追加読み込み。
   * skip は取得済みの件数そのもの（#20 の --skip）。
   */
  async loadMoreLog(): Promise<void> {
    const id = this.activeId;
    if (id === null || this.logLoading || this.logComplete) return;
    const skip = this.commits.length;
    this.logLoading = true;
    try {
      const result = await this.#ft.logGetPage(id, skip);
      // 追い越し（タブを替えた・1 ページ目から取り直した）の応答は捨てる
      if (id !== this.activeId || this.commits.length !== skip) return;
      if (!result.ok) {
        this.#setError(result.error, id);
        return;
      }
      this.commits = [...this.commits, ...result.value];
      if (result.value.length < this.#logPageSize()) this.logComplete = true;
    } finally {
      this.logLoading = false;
    }
  }

  #logPageSize(): number {
    return this.settings?.logPageSize ?? 200;
  }

  /** コミットを選ぶ。変更ファイル一覧（#21）を 1 回だけ取る。 */
  async selectCommit(oid: string): Promise<void> {
    const id = this.activeId;
    if (id === null || this.selectedCommit === oid) return;

    this.selectedCommit = oid;
    // 前のコミットのファイル選択と差分は意味を持たない。飛んでいる要求ごと捨てる
    this.selectedCommitPath = null;
    this.#commitDiffSeq += 1;
    this.commitDiff = null;

    const seq = (this.#commitFilesSeq += 1);
    this.commitFilesLoading = true;
    try {
      const result = await this.#ft.commitGetFiles(id, oid);
      if (seq !== this.#commitFilesSeq) return;
      this.commitFiles = result.ok ? [...result.value] : [];
      if (!result.ok) this.#setError(result.error, id);
    } finally {
      if (seq === this.#commitFilesSeq) this.commitFilesLoading = false;
    }
  }

  /** コミット詳細「変更」タブでファイルを選ぶ。そのファイルの diff（#36）を取る。 */
  async selectCommitPath(path: string): Promise<void> {
    const id = this.activeId;
    const oid = this.selectedCommit;
    if (id === null || oid === null) return;
    // 出している（読んでいる）ファイルを選び直しても取り直さない。差分モードの select と同じ理由
    // （同じ内容で置き換えるとスクロールが先頭に戻る）。失敗して空なら再試行になる
    if (path === this.selectedCommitPath && (this.commitDiffLoading || this.commitDiff?.path === path)) return;

    this.selectedCommitPath = path;
    const seq = (this.#commitDiffSeq += 1);
    this.commitDiffLoading = true;
    try {
      const result = await this.#ft.commitGetDiff(id, oid, path);
      if (seq !== this.#commitDiffSeq) return;
      this.commitDiff = result.ok ? result.value : null;
      if (!result.ok) this.#setError(result.error, id);
    } finally {
      if (seq === this.#commitDiffSeq) this.commitDiffLoading = false;
    }
  }

  // ---------------------------------------------------------------- stash（決定 31）

  /**
   * まだ一度も #28 を打っていなければ取る。Stash 解放モードのペインから呼ぶ。
   *
   * **モードに入った瞬間に初めて走る**（`ensureLog` と同じ）。他のモードでいる限り
   * stash の一覧は取らない（見えていないもののために git を起動しない）。
   */
  async ensureStashes(): Promise<void> {
    if (this.activeId === null || this.stashesLoading || this.stashesLoaded) return;
    await this.loadStashes();
  }

  /** 対応表 #28。一覧の取り直し。 */
  async loadStashes(): Promise<void> {
    const id = this.activeId;
    if (id === null) return;
    this.stashesLoading = true;
    try {
      const result = await this.#ft.stashList(id);
      // 待っている間に別のタブへ移られていたら、そちらの表示を上書きしない
      if (id !== this.activeId) return;
      if (!result.ok) {
        this.#setError(result.error, id);
        return;
      }
      this.#adoptStashes(result.value);
      this.stashesLoaded = true;
    } finally {
      /*
       * **無条件に下ろす**（loadLog と同じ）。「アクティブなタブが変わっていなければ」で
       * 絞ると、読み込み中にタブを移られたとき立ったまま残り、
       * ensureStashes が二度と取りに行かなくなる（取得済みでもないのに）。
       */
      this.stashesLoading = false;
    }
  }

  /**
   * 新しい一覧を取り込む。**選択していた stash が消えていたら選択も畳む。**
   *
   * pop / drop の後は番号がずれるだけでなく、選んでいた 1 件がそもそも無くなる。
   * 残しておくと、詳細ペインが「もう存在しない stash の中身」を出したままになる。
   */
  #adoptStashes(next: readonly StashEntryDto[]): void {
    this.stashes = [...next];
    if (this.selectedStash === null) return;
    if (next.some((s) => s.oid === this.selectedStash)) return;
    this.#clearStashSelection();
  }

  /** stash を選ぶ。その変更ファイル一覧（#45）を 1 回だけ取る。 */
  async selectStash(oid: string): Promise<void> {
    const id = this.activeId;
    if (id === null || this.selectedStash === oid) return;
    const entry = this.stashes.find((s) => s.oid === oid);
    if (entry === undefined) return;

    this.selectedStash = oid;
    // 前の stash のファイル選択と差分は意味を持たない。飛んでいる要求ごと捨てる
    this.selectedStashPath = null;
    this.#stashDiffSeq += 1;
    this.stashDiff = null;

    const seq = (this.#stashFilesSeq += 1);
    this.stashFilesLoading = true;
    try {
      const result = await this.#ft.stashGetFiles(id, { index: entry.index, oid: entry.oid });
      if (seq !== this.#stashFilesSeq) return;
      this.stashFiles = result.ok ? [...result.value] : [];
      if (!result.ok) this.#setError(result.error, id);
    } finally {
      if (seq === this.#stashFilesSeq) this.stashFilesLoading = false;
    }
  }

  /** stash 詳細でファイルを選ぶ。そのファイルの diff（#46）を取る。 */
  async selectStashPath(path: string): Promise<void> {
    const id = this.activeId;
    const entry = this.selectedStashEntry;
    if (id === null || entry === null) return;
    // selectCommitPath と同じ。出しているファイルの選び直しでは取り直さない
    if (path === this.selectedStashPath && (this.stashDiffLoading || this.stashDiff?.path === path)) return;

    this.selectedStashPath = path;
    const seq = (this.#stashDiffSeq += 1);
    this.stashDiffLoading = true;
    try {
      const result = await this.#ft.stashGetDiff(id, { index: entry.index, oid: entry.oid }, path);
      if (seq !== this.#stashDiffSeq) return;
      this.stashDiff = result.ok ? result.value : null;
      if (!result.ok) this.#setError(result.error, id);
    } finally {
      if (seq === this.#stashDiffSeq) this.stashDiffLoading = false;
    }
  }

  /**
   * 対応表 #27: 追跡済みの変更と未追跡ファイルをすべて stash に保存する（決定 31）。
   *
   * **失敗しても status と一覧を取り直す。** 失敗の理由を問わず、画面を実際の状態へ
   * 合わせてから利用者に読ませる（`--staged` だった頃は stash だけが積まれる失敗があった。
   * docs/02-git-command-map.md #27 の実測表 5 行目）。
   */
  async saveStash(): Promise<void> {
    const id = this.activeId;
    if (id === null || !this.canSaveStash) return;
    const message = this.stashMessage;

    await this.#run(() =>
      this.#updating(id, async () => {
        const result = await this.#ft.stashSave(id, message);
        if (!result.ok) {
          this.#setError(result.error, id);
          // 半端に成功している可能性があるので、失敗の側でも取り直す
          await this.#reflect(id, async () => {
            await this.reloadActive();
            if (this.activeId === id) await this.loadStashes();
          });
          return;
        }
        this.stashMessage = '';
        await this.#reflect(id, async () => {
          await this.reloadActive();
          if (this.activeId === id) this.#adoptStashes(result.value.stashes);
        });
      }),
    );
  }

  /**
   * 対応表 #29 / #30: stash をブランチへ展開する。確認不要。
   *
   * `drop` が真なら `pop`（展開して消す）、偽なら `apply`（展開して残す）。
   * **戻ってくる変更は未ステージ扱い**（`--index` を付けないため。決定 31）。
   */
  applyStash(stash: StashRefDto, drop: boolean): Promise<void> {
    return this.#stashOperate(() => this.#ft.stashApply(this.#id(), { stash, drop }));
  }

  /** 対応表 #31: stash を破棄。**不可逆なので確認が要る**（判定は main）。 */
  dropStash(stash: StashRefDto): Promise<void> {
    return this.#stashOperate(
      (confirmed) => this.#ft.stashDrop(this.#id(), stash, confirmed),
      () => this.#stashOperate(() => this.#ft.stashDrop(this.#id(), stash, true)),
    );
  }

  /**
   * stash を動かす操作の共通処理。`#operate` とほぼ同じ形だが、**応答に載っている
   * 一覧をそのまま取り込む**点が違う（載っているものを捨てて #28 を打ち直さない）。
   *
   * 失敗したときも取り直すのは `saveStash` と同じ理由——`pop` はコンフリクトで
   * exit 1 になりつつ**作業ツリーだけは書き換える**（stash は残す）ので、
   * 失敗を理由に画面を止めると、実際の状態と食い違ったままになる。
   */
  async #stashOperate(
    call: (confirmed?: boolean) => Promise<Result<{ statusSeq: number; stashes: readonly StashEntryDto[] }>>,
    retry?: () => Promise<void>,
  ): Promise<void> {
    const id = this.activeId;
    const body = async (): Promise<void> => {
      const result = await call();
      if (!result.ok) {
        const confirmation = result.error.confirmation;
        if (result.error.kind === 'needs-confirmation' && confirmation !== undefined && retry !== undefined) {
          this.pendingConfirmation = { confirmation, retry };
          return;
        }
        this.#setError(result.error, id);
        if (id === null) return;
        await this.#reflect(id, async () => {
          await this.reloadActive();
          if (this.activeId === id) await this.loadStashes();
        });
        return;
      }
      if (id === null) return;
      const stashes = result.value.stashes;
      await this.#reflect(id, async () => {
        await this.reloadActive();
        if (this.activeId === id) this.#adoptStashes(stashes);
      });
    };
    await this.#run(() => (id === null ? body() : this.#updating(id, body)));
  }

  /** stash 詳細ペインの高さの永続化。 */
  async setStashDetailHeight(px: number): Promise<void> {
    const clamped = Math.min(2000, Math.max(120, Math.round(px)));
    await this.#writeSettings({ stashDetailHeight: clamped });
  }

  /** stash 詳細ペインの左ファイルリスト幅の永続化。 */
  async setStashFileListWidth(px: number): Promise<void> {
    const clamped = Math.min(1200, Math.max(120, Math.round(px)));
    await this.#writeSettings({ stashFileListWidth: clamped });
  }

  /** コミット詳細ペインの高さの永続化。 */
  async setLogDetailHeight(px: number): Promise<void> {
    const clamped = Math.min(2000, Math.max(120, Math.round(px)));
    await this.#writeSettings({ logDetailHeight: clamped });
  }

  /** 「変更」タブの左ファイルリスト幅の永続化。 */
  async setCommitFileListWidth(px: number): Promise<void> {
    const clamped = Math.min(1200, Math.max(120, Math.round(px)));
    await this.#writeSettings({ commitFileListWidth: clamped });
  }

  async setTheme(theme: SettingsDto['theme']): Promise<void> {
    const applied = await this.#writeSettings({ theme });
    if (applied !== null) applyTheme(applied.theme);
  }

  /**
   * ファイル一覧(center)と差分(diff)の比率の永続化。
   * SettingsStore.update() は浅いマージなので、paneWidths は他フィールドも含めて送る
   * （centerRatio だけ送ると left/center が既定値に戻ってしまう）。
   */
  async setCenterRatio(ratio: number): Promise<void> {
    if (this.settings === null) return;
    const clamped = Math.min(0.9, Math.max(0.1, ratio));
    await this.#writeSettings({
      paneWidths: { ...this.settings.paneWidths, centerRatio: clamped },
    });
  }

  /**
   * ブランチペイン幅の永続化。
   * SettingsStore.update() は浅いマージなので、paneWidths は他フィールドも含めて送る
   * （left だけ送ると center/centerRatio が既定値に戻ってしまう）。
   */
  async setLeftWidth(px: number): Promise<void> {
    if (this.settings === null) return;
    const clamped = Math.min(1200, Math.max(120, Math.round(px)));
    await this.#writeSettings({
      paneWidths: { ...this.settings.paneWidths, left: clamped },
    });
  }

  /** ブランチペインの ローカル/リモート 分割高さの永続化。 */
  async setBranchLocalHeight(px: number): Promise<void> {
    if (this.settings === null) return;
    const clamped = Math.min(4000, Math.max(80, Math.round(px)));
    await this.#writeSettings({ branchLocalHeight: clamped });
  }

  /** ブランチペインの折り畳み状態の永続化。 */
  async setBranchPaneCollapsed(collapsed: boolean): Promise<void> {
    await this.#writeSettings({ branchPaneCollapsed: collapsed });
  }

  /**
   * ブランチペインの展開状態の永続化（リポジトリごと）。
   *
   * SettingsStore.update() は浅いマージなので、辞書は全体を送る。
   * 使用中のリポジトリのキーを先頭に置き、上限（30 件）を超えたときに
   * 今開いているリポジトリの状態が切り捨てられないようにする。
   */
  async setBranchExpanded(paths: readonly string[]): Promise<void> {
    const root = this.activeSession?.root ?? null;
    const settings = this.settings;
    if (root === null || settings === null) {
      /*
       * 黙って抜けると「押しても三角が動かない」だけが残り、何も手がかりが無い。
       * 起きるのは設定の読み込み前かタブが無いときだけなので、帯には出さず履歴に残す。
       */
      this.#logError({
        kind: 'internal',
        message: 'ブランチの展開状態を保存できませんでした（リポジトリまたは設定が未読込）。',
      });
      return;
    }

    /*
     * 辞書は全体を送る（SettingsStore.update() は浅いマージ）。
     * 使用中のリポジトリのキーを先頭に置き、上限（30 件）を超えたときに
     * 今開いているリポジトリの状態が切り捨てられないようにする。
     * plainExpanded / Array.from で $state のプロキシを剥がしてから組み立てる。
     */
    const rest = plainExpanded(settings.branchExpanded);
    delete rest[root];
    const next: Record<string, string[]> = paths.length === 0 ? rest : { [root]: Array.from(paths), ...rest };

    // 先に画面へ反映する。IPC の往復を待つと、main が重い git を抱えている間
    // クリックしても三角マークすら変わらず「無反応」に見える。
    const previous = settings.branchExpanded;
    this.settings = { ...settings, branchExpanded: next };

    /*
     * settingsUpdate が **reject** するとここから先に到達せず、下のロールバックが走らない。
     * 呼び出し元（BranchPane）は void 呼び出しなので unhandled rejection として黙殺され、
     * 画面だけが「展開されたまま」になって設定には何も保存されない
     * （実機の settings.json で branchExpanded だけが {} のまま残っていた原因）。
     */
    try {
      const result = await this.#ft.settingsUpdate({ branchExpanded: next });
      if (result.ok) {
        this.#mergeSettings({ branchExpanded: next }, result.value);
        return;
      }
      this.#restoreBranchExpanded(previous);
      this.#setError(result.error);
    } catch (err) {
      this.#restoreBranchExpanded(previous);
      this.#setError({ kind: 'internal', message: err instanceof Error ? err.message : '不明なエラー' });
    }
  }

  /** 保存できなかったときに、楽観更新した展開状態だけを元へ戻す。 */
  #restoreBranchExpanded(previous: Readonly<Record<string, readonly string[]>>): void {
    if (this.settings === null) return;
    this.settings = { ...this.settings, branchExpanded: previous };
  }

  /** 実行ログパネルの高さの永続化。 */
  async setCommandLogHeight(px: number): Promise<void> {
    if (this.settings === null) return;
    const clamped = Math.min(800, Math.max(120, Math.round(px)));
    await this.#writeSettings({ commandLogHeight: clamped });
  }

  /** WorkingTreePane の ステージ済み/変更 分割高さの永続化。 */
  async setStagedHeight(px: number): Promise<void> {
    if (this.settings === null) return;
    const clamped = Math.min(4000, Math.max(80, Math.round(px)));
    await this.#writeSettings({ stagedHeight: clamped });
  }

  /**
   * コミットログを「現在のブランチ履歴のみ」にするかの永続化（#20 の範囲）。
   * 範囲が変わると保持している履歴はまるごと無効なので、取り直す
   * （コミットログモードでなければ捨てるだけで git は 0 回。#invalidateLog）。
   */
  async setLogCurrentBranchOnly(only: boolean): Promise<void> {
    const applied = await this.#writeSettings({ logCurrentBranchOnly: only });
    if (applied === null) return;
    await this.#invalidateLog();
  }

  /** 「コミット&プッシュ」の確認ダイアログを出すかの永続化（アプリ全体で 1 つ）。 */
  async setConfirmCommitAndPush(confirm: boolean): Promise<void> {
    await this.#writeSettings({ confirmCommitAndPush: confirm });
  }

  /** リポジトリタブに現在情報を出すかの永続化（決定 24）。 */
  async setTabShowCurrentInfo(show: boolean): Promise<void> {
    await this.#writeSettings({ tabShowCurrentInfo: show });
  }

  async setRefocusUpdateMode(mode: SettingsDto['refocusUpdateMode']): Promise<void> {
    await this.#writeSettings({ refocusUpdateMode: mode });
  }

  /* ---------------------------------------------------------------- Git / ssh 通信の設定 */

  /**
   * git.exe のパスの永続化（決定 7）。null で自動探索に戻す。
   *
   * main は gitPath が変わると git を解決し直すので、**検出結果（environment）も取り直す**。
   * 取り直さないと「どの git を使っているか」の表示が古いまま残り、
   * 指定したのに効いていないように見える。
   * 失敗（絶対パスでない等）はエラー帯に出す——黙って捨てない。
   */
  async setGitPath(path: string | null): Promise<void> {
    const result = await this.#ft.settingsUpdate({ gitPath: path });
    if (!this.#check(result)) return;
    this.settings = result.value;
    await this.refreshEnvironment();
  }

  /**
   * **アクティブなタブのリポジトリ**で使う SSH 秘密鍵（決定 13 の追記）。
   * null で「使わない」。git は動かない（次にこのリポジトリで git を実行するときから効く）。
   */
  async setSshKeyPath(path: string | null): Promise<void> {
    const id = this.activeId;
    if (id === null) return;
    const result = await this.#ft.sshSetKey(id, path);
    if (this.#check(result)) this.settings = result.value;
  }

  /** アクティブなタブのリポジトリに登録されている鍵。未登録・タブ無しなら null。 */
  get sshKeyPath(): string | null {
    const root = this.sessions.find((s) => s.id === this.activeId)?.root;
    if (root === undefined) return null;
    return this.settings?.sshKeyPaths[root] ?? null;
  }

  /** git の検出結果を取り直す。git は動かない（main が持っている解決済みの情報を読むだけ）。 */
  async refreshEnvironment(): Promise<void> {
    const result = await this.#ft.appGetEnvironment();
    if (result.ok) this.environment = result.value;
  }

  /** git.exe を選んで保存する。キャンセルなら何もしない。 */
  async pickGitExecutable(): Promise<void> {
    const picked = await this.#ft.dialogPickFile('git-executable');
    if (!this.#check(picked) || picked.value === null) return;
    await this.setGitPath(picked.value);
  }

  /**
   * SSH 秘密鍵を選ぶだけ（**保存しない**）。キャンセル・失敗なら null。
   * クローンの入力欄のように「まだ保存先が決まっていない」場面で使う。
   */
  async pickSshKeyPath(): Promise<string | null> {
    const picked = await this.#ft.dialogPickFile('ssh-private-key');
    return this.#check(picked) ? picked.value : null;
  }

  /** SSH 秘密鍵を選び、アクティブなタブのリポジトリに登録する。キャンセルなら何もしない。 */
  async pickSshKey(): Promise<void> {
    const picked = await this.pickSshKeyPath();
    if (picked === null) return;
    await this.setSshKeyPath(picked);
  }

  /**
   * 対応表 #42（→ 必要なら #43）: アクティブなタブのコミット情報を読む。
   *
   * 設定ダイアログの Git タブを開いたとき・対象のタブが変わったときだけ呼ぶ。
   * タブが無ければ git を動かさずに状態を空にする。
   */
  async loadGitIdentity(): Promise<void> {
    const id = this.activeId;
    if (id === null) {
      this.gitIdentity = null;
      return;
    }
    this.gitIdentityLoading = true;
    try {
      const result = await this.#ft.gitConfigGetIdentity(id);
      // 読んでいる間にタブが変わったら、古い応答は捨てる
      if (this.activeId !== id) return;
      this.gitIdentity = this.#check(result) ? result.value : null;
    } finally {
      this.gitIdentityLoading = false;
    }
  }

  /**
   * 対応表 #44: コミット情報をこのリポジトリの .git/config に保存する。
   *
   * **変えたキーだけ**を送る（両方同じなら git を 1 本も動かさない）。
   * main は保存後に読み直さないので、手元の状態をローカル値として進める
   * （書いたキーがローカル値になるのは確実）。
   */
  async saveGitIdentity(name: string, email: string): Promise<boolean> {
    const id = this.activeId;
    if (id === null) return false;

    const current = this.gitIdentity;
    const changed = (key: 'name' | 'email', value: string): string | null => {
      const field = current?.[key];
      // 継承値と同じ文字でも、ローカルに固定する意味があるので「変更」と見なす
      return field?.scope === 'local' && field.value === value ? null : value;
    };
    const req = { name: changed('name', name), email: changed('email', email) };
    if (req.name === null && req.email === null) return true;

    const result = await this.#ft.gitConfigSetIdentity(id, req);
    if (!this.#check(result)) return false;

    this.gitIdentity = {
      name: req.name === null ? (current?.name ?? { value: null, scope: 'unset' }) : { value: req.name, scope: 'local' },
      email: req.email === null ? (current?.email ?? { value: null, scope: 'unset' }) : { value: req.email, scope: 'local' },
    };
    return true;
  }

  /* ---------------------------------------------------------------- 更新通知（決定 29） */

  /** 起動時の自動確認オンオフの永続化。 */
  async setCheckForUpdates(enabled: boolean): Promise<void> {
    await this.#writeSettings({ checkForUpdates: enabled });
  }

  /* ---------------------------------------------------------------- 設定の書き込み（共通） */

  /**
   * 設定を 1 件書いて、**送った patch のキーだけ**を自分の `settings` へ重ねる。
   *
   * `result.value` は main がその patch を適用した時点のスナップショットなので、
   * 丸ごと代入すると **それ以降に renderer 側で積んだローカルな変更が無条件に消える**。
   * 実際の症状は「ペイン幅をドラッグするたびにブランチペインのフォルダが畳まれる」——
   * `setLeftWidth` の応答が遅れている間に入れた `setBranchExpanded` の楽観更新を、
   * 後から届いた応答が巻き戻していた。
   *
   * 値は patch ではなく応答から取る（main がクランプ・正規化した結果を正とするため）。
   *
   * @returns 成功したら重ねた後の設定、失敗したら null。
   */
  async #writeSettings(patch: Partial<SettingsDto>): Promise<SettingsDto | null> {
    const result = await this.#ft.settingsUpdate(patch);
    if (!result.ok) {
      this.#setError(result.error);
      return null;
    }
    return this.#mergeSettings(patch, result.value);
  }

  /** 応答のうち patch に含まれるキーだけを現在の settings に重ねる。 */
  #mergeSettings(patch: Partial<SettingsDto>, applied: SettingsDto): SettingsDto {
    const merged: Record<string, unknown> = { ...(this.settings ?? applied) };
    for (const key of Object.keys(patch)) {
      merged[key] = (applied as unknown as Record<string, unknown>)[key];
    }
    const next = merged as unknown as SettingsDto;
    this.settings = next;
    return next;
  }

  /**
   * 「今すぐ確認」。24 時間の間引きも dismissed も無視して確認する（main 側の仕様）。
   * 結果は updateState に反映し、設定ダイアログの「更新」節が読む。
   */
  async checkForUpdatesNow(): Promise<void> {
    if (this.checkingUpdate) return;
    this.checkingUpdate = true;
    try {
      const result = await this.#ft.updateCheckNow();
      if (this.#check(result)) this.updateState = result.value;
    } finally {
      this.checkingUpdate = false;
    }
  }

  /** ダウンロードページを既定のブラウザで開く。URL は main が持つ検証済み tag から組み立てる。 */
  async openUpdateReleasePage(): Promise<void> {
    this.#check(await this.#ft.updateOpenReleasePage());
  }

  /** 「この版は通知しない」。通知中の版が消え、バッジも下がる。 */
  async dismissUpdate(): Promise<void> {
    if (!this.#check(await this.#ft.updateDismiss())) return;
    this.updateState = { outcome: 'up-to-date', version: null };
  }

  dismissFocusRefreshPrompt(): void {
    this.focusRefreshPrompt = null;
  }

  async acceptFocusRefreshPrompt(): Promise<void> {
    this.focusRefreshPrompt = null;
    await this.refresh('full');
  }

  // ---------------------------------------------------------------- 書き込み操作

  stage(target: OperationTargetDto): Promise<void> {
    const move = this.#selectionPastTarget(target, false);
    return this.#operate(() => this.#ft.stage(this.#id(), target), undefined, move);
  }

  unstage(target: OperationTargetDto): Promise<void> {
    const move = this.#selectionPastTarget(target, true);
    return this.#operate(() => this.#ft.unstage(this.#id(), target), undefined, move);
  }

  /**
   * ステージ／アンステージしたファイルは一覧から消えるので、その 1 行下
   * （無ければ 1 行上）へ選択を移す。連続して処理するときに手が止まらないようにする。
   *
   * 移動先を決められるのは一覧が変わる**前**だけなので、ここで決めておき、
   * 実際に動かすのは操作が成功してから（`#operate` の onSuccess）。先に動かすと
   * まだ古い内容のままの次のファイルを読みに行ってしまうし、失敗したときに
   * カーソルだけが進む。移動後の差分の読み込みは、続けて走る reloadActive が行う。
   *
   * 全件操作（すべてステージ／すべて戻す）は移動先が無いので選択を解除する。
   *
   * @param staged 操作元がステージ済み側か。
   * @returns 操作が成功したあとに呼ぶ、選択を移す関数。
   */
  #selectionPastTarget(target: OperationTargetDto, staged: boolean): () => void {
    const side: DiffSideDto = staged ? 'staged' : 'unstaged';
    if (this.selected === null || this.selected.side !== side) return KEEP_SELECTION;

    if (target.kind !== 'paths') {
      // 範囲指定はセクションごと空になりうる。素直に選択を解除する
      return () => {
        this.selected = null;
        this.#invalidateDiff();
      };
    }

    const section = staged ? this.staged : this.changes;
    const next = nextSelectionAfterRemoval(section.entries, target.paths);
    return () => {
      this.selected = next === null ? null : { path: next, side };
      if (next === null) this.#invalidateDiff();
    };
  }

  /**
   * ファイル一覧の行をダブルクリックしたときの、ステージ⇄アンステージの切替。
   *
   * ブラウザは同じ要素で click, click, dblclick の順に発火するため、dblclick が届く時点で
   * 既に2回の click（=onselect）が処理済みで、this.selected はこのファイルの現在の staged
   * 値を指している。移動先の決定は stage() / unstage() 側が行う。
   */
  async toggleStage(file: SelectedFile): Promise<void> {
    // Stash 保存モードの一覧（combined）はプレビューで、ステージの相手にならない（決定 31）
    if (file.side === 'combined') return;
    const target: OperationTargetDto = { kind: 'paths', paths: [file.path] };
    if (file.side === 'staged') await this.unstage(target);
    else await this.stage(target);
  }

  /**
   * hunk / 行単位のステージ（対応表 #33）。確認不要。
   * 同じファイルを見ながら残りを処理できるよう、選択は動かさない。
   */
  stageHunks(hunks: readonly HunkSelectionDto[]): Promise<void> {
    const path = this.selected?.path;
    if (path === undefined || hunks.length === 0) return Promise.resolve();
    return this.#operate(() => this.#ft.stageHunks(this.#id(), { path, hunks }));
  }

  /** hunk / 行単位のアンステージ（対応表 #34）。 */
  unstageHunks(hunks: readonly HunkSelectionDto[]): Promise<void> {
    const path = this.selected?.path;
    if (path === undefined || hunks.length === 0) return Promise.resolve();
    return this.#operate(() => this.#ft.unstageHunks(this.#id(), { path, hunks }));
  }

  discard(target: OperationTargetDto): Promise<void> {
    return this.#operate(
      (confirmed) => this.#ft.discard(this.#id(), target, confirmed),
      () => this.#operate(() => this.#ft.discard(this.#id(), target, true)),
    );
  }

  deleteUntracked(target: OperationTargetDto): Promise<void> {
    return this.#operate(
      (confirmed) => this.#ft.deleteUntracked(this.#id(), target, confirmed),
      () => this.#operate(() => this.#ft.deleteUntracked(this.#id(), target, true)),
    );
  }

  /**
   * コミット（対応表 #10 / #11）。
   *
   * 成功したときだけブランチ一覧も取り直す（例外「コミット後の反映: #10 → #2 → #3」）。
   * ahead が進むうえ、**HEAD の件名の出所が #3 しかない**ので、取り直さないと
   * リポジトリタブに 1 つ前の件名が残る。
   * 読むのは main のスナップショットなので、ここで git は増えない（#3 は main が済ませている）。
   */
  async commit(onSuccess?: () => void): Promise<void> {
    const message = this.commitMessage;
    const amend = this.amend;
    const clear = (): void => {
      this.commitMessage = '';
      this.amend = false;
      this.#amendPrefill = null;
      onSuccess?.();
    };
    // ブランチ一覧の取り直しは #operate が成功したときだけ行う（確認待ちで止まったら取り直さない）
    await this.#operate(
      (confirmed) => this.#ft.commit(this.#id(), { message, amend }, confirmed),
      () =>
        this.#operate(() => this.#ft.commit(this.#id(), { message, amend }, true), undefined, clear, {
          branches: true,
          log: true,
        }),
      clear,
      { branches: true, log: true },
    );
  }

  /**
   * ブランチのダブルクリックによる切替。確認不要（決定: ブランチ移動は無確認）。
   *
   * リモートブランチを渡すと main が #47 で取り出す（ローカル枝が 1 本増える）。
   * **そのときだけ** main がブランチ一覧も取り直すので（`branchesRefreshed`）、
   * こちらもブランチペインを読み直して新しいローカル枝を出す。
   * ローカル同士の切替（#12）では枝の顔ぶれが変わらないので読み直さない。
   */
  switchBranch(branchName: string): Promise<void> {
    // 一覧は main が取り直したときだけ。履歴は HEAD が動く以上どちらでも古くなる（#12 / #47）
    return this.#operate(() => this.#ft.branchSwitch(this.#id(), branchName), undefined, undefined, {
      branches: (result) => result.branchesRefreshed,
      log: true,
    });
  }

  openCreateBranch(): void {
    if (this.currentBranch === null) return;
    this.createBranchOpen = true;
  }

  closeCreateBranch(): void {
    this.createBranchOpen = false;
  }

  /**
   * ブランチの新規作成(起点から分岐して切替まで)。確認不要・push はしない。
   * 成功時だけ onSuccess を呼ぶ(呼び出し元はこれでダイアログを閉じるかどうかを判断する)。
   *
   * ローカル枝が 1 本増えるのでブランチ一覧も読み直す
   * （対応表の例外「ブランチ作成後の反映: #14 → #2 → #3」。#47 と同じ理由）。
   * **作ったブランチは #3 の結果にしか現れない**ので、読み直さないとブランチペインに出ないまま
   * 現在ブランチの印だけが消える。読むのは main のスナップショット（#3 は main が済ませている）
   * なので git は増えない。
   */
  createBranch(name: string, startPoint: string, onSuccess?: () => void): Promise<void> {
    return this.#operate(
      () => this.#ft.branchCreate(this.#id(), { name, startPoint }),
      undefined,
      onSuccess,
      { branches: true, log: true },
    );
  }

  /**
   * 現在のブランチへ branchName を取り込む。確認が必要（決定 16）。
   * 確認の判定は main が行うので、ここは needs-confirmation を受けて再送するだけ。
   *
   * 取り込むと HEAD が進んで ahead/behind が変わる（例外「マージ後の反映: #35 → #2 → #3」）。
   * main は #35 のあとに #3 を済ませているので、こちらも一覧と履歴を読み直す
   * （読まないと、打った #3 の結果が捨てられ、ブランチペインの数字が古いまま残る）。
   *
   * **競合で失敗したときも読み直す**（`reloadOnFailure`）。競合は「作業ツリーを変えたまま
   * 失敗する」ので、読み直さないと競合ファイルがどこにも出ない。ただし枝の先端は動いて
   * いないので、失敗時に読むのは status と差分だけ（main も #3 を打っていない）。
   */
  /**
   * 対応表 #16: ローカルブランチを削除する（リモートには触れない）。
   *
   * マージ済みなら確認なしで消える。未マージなら main が確認（delete-unmerged-branch）を返すので、
   * 承認したら `-D` で呼び直す。HEAD も作業ツリーも動かないが、一覧と履歴（ref が 1 本減る）は読み直す。
   */
  deleteBranch(branchName: string): Promise<void> {
    const options = { branches: true, log: true } as const;
    return this.#operate(
      (confirmed) => this.#ft.branchDelete(this.#id(), branchName, confirmed),
      () =>
        this.#operate(() => this.#ft.branchDelete(this.#id(), branchName, true), undefined, undefined, options),
      undefined,
      options,
    );
  }

  mergeBranch(branchName: string): Promise<void> {
    const options = { branches: true, log: true, reloadOnFailure: 'active' } as const;
    return this.#operate(
      (confirmed) => this.#ft.branchMerge(this.#id(), branchName, confirmed),
      () =>
        this.#operate(() => this.#ft.branchMerge(this.#id(), branchName, true), undefined, undefined, options),
      undefined,
      options,
    );
  }

  /**
   * OS 既定のアプリでファイルを開く。どのアプリで開くかは Windows の関連付けに任せる。
   *
   * リポジトリの状態は変わらないので、#operate ではなく軽い経路を使う
   * （成功のたびに一覧と差分を取り直すのは無駄。決定: アイドル時に git を起動しない）。
   *
   * 実行されうる拡張子（脆弱性診断 §5）は main が 'needs-confirmation' で拒否してくる
   * ので、#operate の破壊的操作と同じ形で受けて確認ダイアログを出す。判定自体は
   * ここでは行わない（決定 16 の例外も main 側で強制する）。
   */
  openFile(path: string): Promise<void> {
    return this.#run(async () => {
      const result = await this.#ft.shellOpenPath(this.#id(), path);
      if (result.ok) return;
      const confirmation = result.error.confirmation;
      if (result.error.kind === 'needs-confirmation' && confirmation !== undefined) {
        this.pendingConfirmation = {
          confirmation,
          retry: () =>
            this.#run(async () => {
              this.#check(await this.#ft.shellOpenPath(this.#id(), path, true));
            }),
          // キャンセルする代わりに、実行せずエクスプローラで確認したい利用者のための代替行動
          secondary: { label: 'フォルダで表示', onClick: () => void this.showInFolder(path) },
        };
        return;
      }
      // 直接代入にすると履歴にもパネルにも残らない（#setError だけが唯一の口）
      this.#setError(result.error);
    });
  }

  /** エクスプローラでそのファイルを選択した状態で開く。状態は変わらない。 */
  showInFolder(path: string): Promise<void> {
    return this.#run(async () => {
      this.#check(await this.#ft.shellShowInFolder(this.#id(), path));
    });
  }

  /**
   * リポジトリを外部ターミナルで開く（決定 26）。
   * どこを開くかは main が決めるので、渡すのはセッション id だけ。
   * git を動かさないので openFile と同じ軽い経路を通す。
   */
  openTerminal(): Promise<void> {
    return this.#run(async () => {
      this.#check(await this.#ft.shellOpenTerminal(this.#id()));
    });
  }

  /*
   * リモート操作（対応表 #22〜#25）。3 つとも確認は不要（決定 16）。
   *
   * git の実行と main 側の取り直しは #operate が済ませるが、#operate 末尾の
   * reloadActive はブランチ一覧を含まない。リモート操作は必ず ahead/behind を
   * 動かすので、**ここだけは一覧も取り直す**（読むのは main のスナップショットで git は動かない）。
   */

  async fetch(remote: string): Promise<void> {
    await this.#operate(() => this.#ft.remoteFetch(this.#id(), remote), undefined, undefined, {
      branches: true,
      log: true,
    });
  }

  async pull(): Promise<void> {
    // 競合して失敗したときも読み直す（作業ツリーが競合状態で残り、fetch の分だけ追跡枝は進んでいる）
    await this.#operate(() => this.#ft.remotePull(this.#id()), undefined, undefined, {
      branches: true,
      log: true,
      reloadOnFailure: 'same',
    });
  }

  /**
   * amend のチェックの切り替え。
   *
   * 入れたとき欄が空なら HEAD のメッセージ全文（#50）を流し込む。既に何か書いてあれば
   * 上書きしない（書きかけを消さない）。外したとき、流し込んだまま手を付けていなければ空に戻す。
   */
  async setAmend(on: boolean): Promise<void> {
    this.amend = on;
    if (!on) {
      if (this.#amendPrefill !== null && this.commitMessage === this.#amendPrefill) this.commitMessage = '';
      this.#amendPrefill = null;
      return;
    }
    const id = this.activeId;
    if (id === null || this.commitMessage.trim().length > 0) return;
    const result = await this.#ft.logHeadMessage(id);
    // 待っている間にタブ・チェック・欄が変わっていたら何もしない
    if (id !== this.activeId || !this.amend || this.commitMessage.trim().length > 0) return;
    if (!this.#check(result) || result.value === null) return;
    this.commitMessage = result.value;
    this.#amendPrefill = result.value;
  }

  /**
   * 右クリックメニューの「ファイル名をコピー」「フルパスをコピー」。
   * path はリポジトリルート相対（git の表記）。git は起動しない。
   */
  async copyPath(path: string, form: 'name' | 'full'): Promise<void> {
    const root = this.activeSession?.root ?? null;
    if (form === 'full' && root === null) return;
    const text = form === 'name' || root === null ? fileNameOf(path) : fullPathOf(root, path);
    if (!(await copyText(text))) {
      this.#setError({ kind: 'internal', message: 'クリップボードにコピーできませんでした。' });
    }
  }

  /** 「コミット&プッシュ」ボタン。設定により確認ダイアログを挟む。 */
  async requestCommitAndPush(): Promise<void> {
    if (!this.canCommitAndPush) return;
    if (this.settings?.confirmCommitAndPush ?? true) {
      this.commitPushConfirmOpen = true;
      return;
    }
    await this.commitAndPush();
  }

  /** 確認ダイアログの「実行」。dontShowAgain ならアプリ全体の設定を切ってから実行する。 */
  async acceptCommitAndPush(dontShowAgain: boolean): Promise<void> {
    this.commitPushConfirmOpen = false;
    if (dontShowAgain) await this.setConfirmCommitAndPush(false);
    await this.commitAndPush();
  }

  cancelCommitAndPush(): void {
    this.commitPushConfirmOpen = false;
  }

  /**
   * コミットしてからプッシュする（対応表の例外「コミット&プッシュ」）。
   *
   * 中身は既存の 2 操作を続けて呼ぶだけ（IPC も 2 回）。コミットが失敗したらプッシュしない。
   * 行き先が決まらなければプッシュダイアログを開いて選ばせる（コミットは済んでいる）。
   */
  async commitAndPush(): Promise<void> {
    if (!this.canCommitAndPush) return;
    const id = this.activeId;
    let committed = false;
    await this.commit(() => (committed = true));
    if (!committed || id !== this.activeId) return;

    // コミット後の反映でブランチ一覧（上流）は取り直し済み
    const target = commitPushTarget(this.currentBranch, this.branches, this.remotes);
    if (target === null) {
      this.openPushDialog();
      return;
    }
    await this.push(target.remote, target.branch, target.setUpstream);
  }

  openPushDialog(): void {
    if (this.activeId === null || this.remotes.length === 0) return;
    this.pushDialogOpen = true;
  }

  closePushDialog(): void {
    this.pushDialogOpen = false;
  }

  /**
   * setUpstream が真なら対応表 #25（上流を張りながらプッシュ）。
   * 成功時だけ onSuccess を呼ぶ（失敗したらダイアログを閉じず、条件を変えて再試行させる）。
   */
  async push(
    remote: string,
    branch: string,
    setUpstream: boolean,
    onSuccess?: () => void,
  ): Promise<void> {
    await this.#operate(
      () => this.#ft.remotePush(this.#id(), { remote, branch, setUpstream }),
      undefined,
      onSuccess,
      { branches: true, log: true },
    );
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
    if (pending !== null) await pending.retry();
  }

  // ---------------------------------------------------------------- 内部

  #id(): string {
    const id = this.activeId;
    if (id === null) throw new Error('アクティブなリポジトリがありません');
    return id;
  }

  /**
   * 書き込み操作の共通処理。
   * main が 'needs-confirmation' で拒否したら確認ダイアログを出し、承認後に再実行する。
   * 確認の判定は renderer では行わない（決定 16）。
   *
   * 対象のタブは**呼んだ時点の activeId で固定する**。操作中に別のタブへ移られても、
   * 読み込み帯と反映は操作を始めたタブに付く（#reflect）。確認待ちで止まったときは
   * ここで抜けるので、ダイアログを出している間は帯を出さない。
   *
   * 読み直す範囲は 2 つの軸で指定する。status と差分（reloadActive）は**必ず**読み直すので
   * 指定の対象ではない。どれも main が済ませたスナップショットを読むだけで、git は増えない。
   *
   * @param options.branches ブランチ一覧（#3）も読み直す（コミット・ブランチ・リモート操作）。
   *   main が取り直したかどうかで決まる操作（ブランチ切替）は、真偽値の代わりに
   *   結果を見る関数を渡す。
   * @param options.log 履歴（#20）も始末する。HEAD や ahead/behind が動く操作に付ける
   *   （#20 は `--all` なので、追跡枝が動くだけでも古くなる）。
   * @param options.reloadOnFailure **失敗したときも**読み直す操作に付ける。マージとプルは
   *   競合すると「作業ツリーを変えたまま失敗する」ので、読み直さないと競合ファイルが
   *   画面に出ない。範囲は失敗の時点でどこまで進んでいるかで選ぶ:
   *   - 'active' … status と差分だけ。枝の先端が動いていない操作（マージ）
   *   - 'same'   … 成功したときと同じ範囲（上の branches / log をそのまま使う）。
   *     プルは fetch の分だけ追跡枝が動くので、一覧も履歴も古くなる
   *
   *   'same' でも branches の**関数形は使わない**（結果が無いので判定できない）。
   *   失敗時に一覧まで読み直したい操作は、真偽値で指定するものに限られる。
   */
  async #operate<T>(
    call: (confirmed?: boolean) => Promise<Result<T>>,
    retry?: () => Promise<void>,
    onSuccess?: () => void,
    options: {
      readonly branches?: boolean | ((value: T) => boolean);
      readonly log?: boolean;
      readonly reloadOnFailure?: 'active' | 'same';
    } = {},
  ): Promise<void> {
    const id = this.activeId;
    /**
     * 操作の結果を画面へ読み直す。成功でも失敗でも通る唯一の口にして、
     * 「どこまで読むか」の判断を 2 か所に散らさない。
     */
    const reload = async (branches: boolean, log: boolean): Promise<void> => {
      if (id === null) return;
      await this.#reflect(id, async () => {
        await this.reloadActive();
        // 読んでいる間に別のタブへ移られたら、そのタブの一覧・履歴には手を出さない
        if (this.activeId !== id) return;
        if (branches) await this.reloadBranches();
        if (log) await this.#invalidateLog();
      });
    };
    const body = async (): Promise<void> => {
      const result = await call();
      if (!result.ok) {
        const needsConfirm =
          result.error.kind === 'needs-confirmation' &&
          result.error.confirmation !== undefined &&
          retry !== undefined;
        if (needsConfirm && result.error.confirmation !== undefined && retry !== undefined) {
          this.pendingConfirmation = { confirmation: result.error.confirmation, retry };
          return;
        }
        this.#setError(result.error, id);
        // 失敗しても状態が動いている操作（マージ・プルの競合）は、main が取り直した
        // スナップショットを読み直す。確認待ちで止まった場合は上で抜けるのでここには来ない。
        const failureScope = options.reloadOnFailure;
        if (failureScope === 'active') await reload(false, false);
        else if (failureScope === 'same') await reload(options.branches === true, options.log === true);
        return;
      }
      onSuccess?.();
      const branches =
        typeof options.branches === 'function' ? options.branches(result.value) : options.branches === true;
      await reload(branches, options.log === true);
    };
    // タブが無いときは call の中の #id() が投げ、#run がエラー帯に出す
    await this.#run(() => (id === null ? body() : this.#updating(id, body)));
  }

  /**
   * 書き込み操作で古くなった履歴を始末する
   * （対応表の例外「書き込み操作後の履歴（コミットログモードのときだけ）」）。
   *
   * - コミットログモード: その場で取り直す（#20 を 1 回）
   * - 差分モード: **保持分を捨てるだけで git は 0 回。** 見えていないもののために git を起動しない
   *   （決定「やらないこと」）。モードに入った瞬間の ensureLog() が取り直す
   */
  async #invalidateLog(): Promise<void> {
    if (this.viewMode === 'log') await this.loadLog();
    else this.#clearLog();
  }

  async #run(body: () => Promise<void>): Promise<void> {
    /*
     * 次の操作を始めた時点で前の失敗の帯を消す。履歴（errorLog）には残るので情報は失わない。
     * **タイマーで自動消去にはしない**——error を同期的に読む呼び出し元が多く、
     * 「いつの間にか消えている」ほうが扱いにくい。
     */
    this.error = null;
    /*
     * カウンタで数える。boolean だと並行する #run 同士が互いの busy を上書きし、
     * 先に終わったほうがまだ走っている操作の busy を解除してしまう。
     */
    this.#busyCount += 1;
    try {
      await body();
    } catch (err) {
      this.#setError({ kind: 'internal', message: err instanceof Error ? err.message : '不明なエラー' });
    } finally {
      this.#busyCount -= 1;
    }
  }

  /**
   * 表示を更新する操作を、読み込み帯の「意図」として包む（tabActivity.ts）。
   * 反映の終わりは DOM の更新まで（tick）とする。
   *
   * @param immediate 中身がまだ無いタブなら true（帯を遅延なしで出す）。
   */
  async #updating(id: string, body: () => Promise<void>, immediate = false): Promise<void> {
    this.#tabActivity.begin(id, immediate);
    try {
      await body();
      await tick();
    } finally {
      this.#tabActivity.end(id);
    }
  }

  /**
   * 操作の結果を、操作を始めたタブの表示へ反映する。
   *
   * 終わった時点で別のタブへ移っていたら読み直さず、**そのタブのキャッシュを捨てる**。
   * 残しておくと、戻ったときに操作前の表示が復元され、タブ切替では読み直しも
   * 走らないので古いまま居座る。捨てておけば、戻ったときにキャッシュの無いタブとして
   * main のスナップショットを読み直す（git は走らない）。
   * 反映の途中で移られた場合も同じ（reload* は移られたら書き込まずに抜ける）。
   */
  async #reflect(id: string, reload: () => Promise<void>): Promise<void> {
    if (this.activeId === id) await reload();
    if (this.activeId !== id) this.#cache.delete(id);
  }

  /**
   * 実行中通知が変わったタブについて、状態系の git が走っているかを読み込み帯へ伝える。
   * main が自発的に走らせる git（ウィンドウ復帰時の自動更新）は renderer に意図が無いので、
   * これでしか拾えない。
   */
  #syncGitActivity(sessionId: string): void {
    const running = this.runningCommands.some(
      (c) => c.sessionId === sessionId && !isViewOnlyCommand(c.args),
    );
    this.#tabActivity.setGit(sessionId, running);
  }

  /**
   * 失敗を履歴へ積む。**パネルは開かない。**
   *
   * 利用者が操作を始めた覚えの無い失敗（選択に伴う diff の読み取り、設定の保存）は
   * これを使う。勝手にパネルが出ると「何もしていないのに壊れた」と読まれるため。
   * 履歴は実行ログパネルのエラータブから追える（docs/01-architecture.md 5 章）。
   *
   * @param sessionId 省略時はアクティブなタブ。タブの外の失敗なら null を明示する。
   */
  #logError(error: FtErrorDto, sessionId: string | null = this.activeId): void {
    this.#errorSeq += 1;
    const entry: ErrorLogEntry =
      error.detail === undefined
        ? { id: this.#errorSeq, at: Date.now(), sessionId, message: error.message }
        : { id: this.#errorSeq, at: Date.now(), sessionId, message: error.message, detail: error.detail };
    // 新しい順。上限を超えた分は古いほうから落とす（リングバッファと同じ考え）
    this.#errorLog = [entry, ...this.#errorLog].slice(0, ERROR_LOG_LIMIT);
  }

  /**
   * 失敗を履歴へ積み、**その場で見せる**（実行ログパネルのエラータブを開く）。
   *
   * 利用者が始めた操作が失敗したときはこちら。`#logError` との違いはパネルを開くかどうかで、
   * 履歴への積み方は同じ。
   */
  #setError(error: FtErrorDto, sessionId: string | null = this.activeId): void {
    this.#logError(error, sessionId);
    this.error = error;
    this.#revealErrorLog(sessionId);
  }

  /**
   * 積んだばかりの失敗を利用者の目に入れる。
   *
   * 押したのに何も起きない（ように見える）のがいちばん困るので、**操作起点の失敗
   * （`#setError`）に限ってパネルを開く。** モーダルにはしない——決定 26 のとおり操作は止めない。
   *
   * **表示範囲も合わせる。** 積んだ失敗が今の範囲（既定はアクティブなタブの分だけ）で
   * 見えないなら「開いているすべてのリポジトリ」へ広げる。広げずに開くと、
   * ようこそ画面で非 git フォルダを選んだ場合のように **`sessionId` が null の失敗**が
   * 絞り込みで落ち、「タブを開いていません」とだけ書かれた空のパネルが出てしまう。
   */
  #revealErrorLog(sessionId: string | null): void {
    /*
     * 「今の範囲に出るか」は visibleErrorLog と同じ規則で見る。**条件を写している**ので、
     * 片方を直すときは必ず両方直すこと。`sessionId !== this.activeId` だけで判定すると、
     * タブが無いとき（どちらも null）に一致してしまい、広げるべき場面で広がらない。
     */
    const willShow =
      this.commandLogScope === 'all' || (this.activeId !== null && sessionId === this.activeId);
    if (!willShow) this.commandLogScope = 'all';
    this.commandLogView = 'errors';
    if (this.showCommandLog) return;
    this.showCommandLog = true;
    /*
     * 開くときは toggleCommandLog と同じく main の保持分を取り直す。
     * ここは同期の呼び出し元（`#run` の catch 等）から呼ばれるので待てない。
     * 取り直せなくても追記通知で増えた分は出るし、そもそも今見せたいのはエラータブなので、
     * ここで失敗しても**パネルを開くこと自体は止めない**（握り潰してよい唯一の理由）。
     */
    void this.reloadCommandLog().catch(() => undefined);
  }

  #check<T>(result: Result<T>): result is { ok: true; value: T } {
    if (result.ok) return true;
    this.#setError(result.error);
    return false;
  }

  /**
   * 選択中のファイルが、まだ一覧にあるか。
   *
   * **手元にあるのは読み込み済みのページだけ**（既定 200 件、スクロールで追加読み込み）なので、
   * 「見つからない = 消えた」と断定してよいのは全件が手元にあるときだけ。
   * 断定を急ぐと、201 件目以降を選んでいる利用者は更新のたびに選択が外れ、
   * 差分ペインが「差分はありません。」に戻ってしまう。
   *
   * 迷ったら**選択を保つ**側に倒す。誤って選択を消すより、一瞬古い差分を見せるほうが害が小さい
   * （どのみち直後の loadDiff で取り直す）。
   */
  #stillPresent(file: SelectedFile): boolean {
    const section = this.#section(groupOf(file.side));
    if (section.entries.some((e) => e?.path === file.path)) return true;
    // 追加読み込み（loadMore）は疎な配列を作るので、length ではなく実体の数を数える
    const loaded = section.entries.reduce<number>((n, e) => (e === undefined ? n : n + 1), 0);
    return loaded < section.total;
  }

  #saveCache(): void {
    if (this.activeId === null) return;
    this.#cache.set(this.activeId, {
      summary: this.summary,
      staged: this.staged,
      changes: this.changes,
      all: this.all,
      selected: this.selected,
      branches: this.branches,
      remotes: this.remotes,
      commits: this.commits,
      logComplete: this.logComplete,
      selectedCommit: this.selectedCommit,
      commitFiles: this.commitFiles,
      selectedCommitPath: this.selectedCommitPath,
      commitDiff: this.commitDiff,
      stashes: this.stashes,
      stashesLoaded: this.stashesLoaded,
      selectedStash: this.selectedStash,
      stashFiles: this.stashFiles,
      selectedStashPath: this.selectedStashPath,
      stashDiff: this.stashDiff,
      excelPath: this.excel.selectedPath,
    });
  }

  #clearActive(): void {
    this.summary = null;
    this.staged = emptySection();
    this.changes = emptySection();
    this.all = emptySection();
    this.branches = [];
    this.remotes = [];
    this.selected = null;
    this.#invalidateDiff();
    this.#clearLog();
    this.#clearStash();
    this.excel.reset();
    this.commitMessage = '';
    this.amend = false;
  }

  /** コミットログモードの表示物を捨てる。飛んでいる要求も無効にする。 */
  #clearLog(): void {
    this.commits = [];
    this.logComplete = false;
    this.selectedCommit = null;
    this.#commitFilesSeq += 1;
    this.commitFiles = [];
    this.selectedCommitPath = null;
    this.#commitDiffSeq += 1;
    this.commitDiff = null;
    this.commitDetailTab = 'info';
  }

  /** stash モードの表示物を捨てる。飛んでいる要求も無効にする。 */
  #clearStash(): void {
    this.stashes = [];
    this.stashesLoaded = false;
    this.#clearStashSelection();
    this.stashMessage = '';
  }

  /** 選択中の stash（と、その詳細）だけを畳む。一覧とメッセージ欄は残す。 */
  #clearStashSelection(): void {
    this.selectedStash = null;
    this.#stashFilesSeq += 1;
    this.stashFiles = [];
    this.selectedStashPath = null;
    this.#stashDiffSeq += 1;
    this.stashDiff = null;
  }
}

export const app = new AppState(ft);

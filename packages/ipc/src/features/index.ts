/**
 * main と renderer の間の契約（docs/08-refactor-plan.md 4.3）。
 *
 * **1 本の呼び出しは、ここに 1 回だけ書く。** 入力の形（main が実行時に検査する）と出力の型を並べる。
 * preload の橋（`buildBridge`）と main の窓口（`createDispatcher`）は、どちらもこの定義から導く。
 *
 * 書き方の約束:
 *   - 入力は 1 つのオブジェクト。位置引数にしない（順番と個数の取り違えが起きない）
 *   - 状態を変えないものは `query`、変えうるものは `command`
 *   - main が確認を求めうるものは `confirmable: true`。承認されたら同じ呼び出しを送り直すのではなく、
 *     断られたときに添えられた合言葉を `confirm(token)` に渡す（決定 16・決定 35 の ⑥）
 *   - パスの束を往復させない。パッチの本文を送らない（送るのは座標と指紋だけ。`00-decisions.md`「やらないこと」）
 */
import {
  array,
  boolean,
  buildBridge,
  command,
  event,
  int,
  nullable,
  number,
  object,
  oneOf,
  optional,
  query,
  string,
  unchecked,
  type BridgeOf,
  type BridgeTransport,
} from '@feathertree/base-contract';
import type {
  AppInfoDto,
  BranchCreateResultDto,
  BranchDeleteResultDto,
  BranchDto,
  BranchMergeResultDto,
  BranchSwitchResultDto,
  CloneOutcomeDto,
  CloneProgressEvent,
  CommandEndEvent,
  CommandLogEntryDto,
  CommandStartEvent,
  CommitFileChangeDto,
  CommitResultDto,
  CommitSummaryDto,
  ConflictFileDto,
  ConflictResolveResultDto,
  EnvironmentDto,
  ExcelCellDetailDto,
  ExcelFileListDto,
  ExcelResolveResultDto,
  ExcelRowDiffDto,
  ExcelRowPageDto,
  ExcelSheetLayoutDto,
  ExcelViewDto,
  FileDiffDto,
  MediaPreviewDto,
  FocusRefreshPromptEvent,
  FtErrorDto,
  GitIdentityDto,
  LayoutDto,
  OperationResultDto,
  RemoteResultDto,
  RepositorySettingsDto,
  SessionChangedEvent,
  SessionDto,
  SessionListDto,
  SessionStateDto,
  SettingsViewDto,
  StashEntryDto,
  StashResultDto,
  StatusPageDto,
  StatusSummaryDto,
  UnityAnimKeyDetailDto,
  UnityNodeDetailDto,
  UnityResolveResultDto,
  UnityScriptIndexDto,
  UnityViewHeadDto,
  UnityViewPageDto,
  UpdateAvailableEvent,
  UpdateStateDto,
} from '../contract.js';
import {
  conflictSide,
  diffSide,
  filePath,
  hunkSelection,
  oid,
  operationTarget,
  refName,
  repoPath,
  commitFile,
  session,
  stashRef,
  statusFilter,
} from './inputs.js';

/** アプリと環境。 */
const app = {
  getInfo: query({}).returns<AppInfoDto>(),
  /** git / ssh の検出結果。git は動かない（main が解決済みの情報を返す）。 */
  getEnvironment: query({}).returns<EnvironmentDto>(),
} as const;

/**
 * 好みと、リポジトリ別の値（docs/08-refactor-plan.md 4.9）。レイアウトは下の `layout`。
 */
const settings = {
  get: query({}).returns<SettingsViewDto>(),
  /**
   * 好みの一部を書き換える（項目単位）。中身の検査は main が項目の定義（domain）で行う
   * ——ここで形を決めると、項目を足すたびに 2 か所を直すことになる。知らない項目・型の合わない値は断る。
   */
  update: command({ patch: unchecked() }).returns<SettingsViewDto>(),
  /** 設定画面のファイル選択。選んだだけでは保存しない。キャンセルなら null。 */
  pickFile: query({ kind: oneOf('git-executable', 'ssh-private-key') }).returns<string | null>(),
  /** そのリポジトリの値（SSH 鍵・ブランチペインの展開）。 */
  repository: query({ session }).returns<RepositorySettingsDto>(),
  /** ブランチペインで展開中のフォルダを覚える。 */
  setBranchExpanded: command({ session, expanded: array(string({ max: 1024 }), { max: 2000 }) }).returns<RepositorySettingsDto>(),
  /** 対応表 #42（→ 必要なら #43）: そのリポジトリのコミット情報を読む。 */
  getIdentity: query({ session }).returns<GitIdentityDto>(),
  /** 対応表 #44: コミット情報をそのリポジトリの .git/config に保存する。null は「変えない」。 */
  setIdentity: command({
    session,
    name: nullable(string({ max: 4096 })),
    email: nullable(string({ max: 4096 })),
  }).returns<null>(),
  /** そのリポジトリで使う SSH 秘密鍵。null で登録を消す。git は動かない。 */
  setSshKey: command({ session, keyPath: nullable(filePath) }).returns<RepositorySettingsDto>(),
} as const;

/**
 * レイアウト（モード・畳みの状態・寸法）。renderer のもので、main は表の範囲に収めて保存するだけ。
 * 好みと分けてあるので、分割線のドラッグが好みの検証と保存を通らない。
 */
const layout = {
  get: query({}).returns<LayoutDto>(),
  update: command({ patch: unchecked() }).returns<LayoutDto>(),
} as const;

/** タブ（リポジトリのセッション）。 */
const sessionFeature = {
  /** 1 段目: フォルダ選択 → 対応表 #1 だけ。キャンセルなら null。 */
  pickAndCreate: command({}).returns<SessionDto | null>(),
  /** 2 段目: #2 → #3 → #4。読み込み済みなら git は走らない。 */
  load: command({ session }).returns<null>(),
  list: query({}).returns<SessionListDto>(),
  activate: command({ session }).returns<null>(),
  close: command({ session }).returns<null>(),
  /** 手動の更新。`full` はブランチ一覧（#3）も取り直す。 */
  refresh: command({ session, scope: oneOf('status', 'full') }).returns<SessionStateDto>(),
  reorder: command({ order: array(session, { max: 1000 }) }).returns<null>(),
} as const;

/** クローン（対応表 #37〜#41）。 */
const clone = {
  /** 保存先（親フォルダ）を選ぶ。キャンセルなら null。 */
  pickDirectory: query({}).returns<string | null>(),
  /**
   * クローンしてタブを立てる。git の失敗・中止は結果（`result: failed / partial`）で返る。
   * 断るのは入力の不備と二重の実行だけ。
   */
  run: command({
    url: string({ max: 8192 }),
    parentDir: filePath,
    name: string({ max: 255 }),
    mode: oneOf('normal', 'shallow', 'large'),
    sshKeyPath: optional(nullable(filePath)),
  }).returns<CloneOutcomeDto>(),
  cancel: command({}).returns<null>(),
} as const;

/** 変更一覧（main のスナップショットを切り出すだけで、git は走らない）。 */
const status = {
  getSummary: query({ session }).returns<StatusSummaryDto>(),
  getPage: query({
    session,
    offset: int({ min: 0 }),
    limit: int({ min: 0, max: 100_000 }),
    filter: optional(statusFilter),
  }).returns<StatusPageDto>(),
} as const;

/** 作業ツリーへの書き込み操作（対応表 #5〜#11、#33、#34）。 */
const worktree = {
  stage: command({ session, target: operationTarget }).returns<OperationResultDto>(),
  unstage: command({ session, target: operationTarget }).returns<OperationResultDto>(),
  stageHunks: command({ session, path: repoPath, hunks: array(hunkSelection, { max: 100_000 }) }).returns<OperationResultDto>(),
  unstageHunks: command({ session, path: repoPath, hunks: array(hunkSelection, { max: 100_000 }) }).returns<OperationResultDto>(),
  discard: command({ session, target: operationTarget }, { confirmable: true }).returns<OperationResultDto>(),
  deleteUntracked: command({ session, target: operationTarget }, { confirmable: true }).returns<OperationResultDto>(),
  commit: command({ session, message: string({ max: 1_000_000 }), amend: boolean() }, { confirmable: true }).returns<CommitResultDto>(),
} as const;

/** 選んだ 1 ファイルの中身（対応表 #18 / #19 / #52、未マージはマーカーの直接読み）。 */
const diff = {
  get: query({ session, path: repoPath, side: diffSide }).returns<FileDiffDto | null>(),
  /** 画像・音声の変更後（決定 37）。中身は載せず、読むための URL を返す。セッションごとに最新の要求だけが生きる。 */
  getMedia: query({ session, path: repoPath, side: diffSide }).returns<MediaPreviewDto>(),
  /** プレビューを手放す。走っている読み取り（LFS のダウンロードを含む）も止める。 */
  releaseMedia: command({ session }).returns<null>(),
  /** 未マージのファイルのマーカーを読む。git は動かない。作業ツリーに無ければ null。 */
  getConflict: query({ session, path: repoPath }).returns<ConflictFileDto | null>(),
  /** 衝突 1 件を採用して作業ツリーへ書き戻す。index には触れない。 */
  resolveConflict: command({
    session,
    path: repoPath,
    section: object({
      index: int({ min: 0 }),
      startLine: int({ min: 0 }),
      endLine: int({ min: 0 }),
      ourCount: int({ min: 0 }),
      theirCount: int({ min: 0 }),
    }),
    choice: oneOf('ours', 'theirs', 'ours-theirs', 'theirs-ours'),
  }).returns<ConflictResolveResultDto>(),
} as const;

/** Unity 差分（決定 32）。 */
const unity = {
  /**
   * 解析して概要を返す。続きは `getPage`。セッションごとに最新の要求だけが生きる（前の解析は止まる）。
   * `commit` があれば作業ツリーではなく、そのコミットと親を比べる（決定 38。`staged` は見ない）。getNode / getKey も同じ。
   */
  getView: query({ session, path: repoPath, staged: boolean(), commit: optional(commitFile) }).returns<UnityViewHeadDto>(),
  /** 小分けの 1 枚。ビューが手放されていれば `cancelled`（新しいビューの取得が続くので、失敗として見せない）。 */
  getPage: query({ session, view: string({ max: 64 }), page: int({ min: 0 }) }).returns<UnityViewPageDto>(),
  getNode: query({
    session,
    path: repoPath,
    staged: boolean(),
    commit: optional(commitFile),
    nodeId: string({ max: 1024 }),
  }).returns<UnityNodeDetailDto | null>(),
  /** `.anim` の選んだキー 1 つの表（決定 32 の 2026-11-26 追記）。git は動かない（ビューのキャッシュから作る）。 */
  getKey: query({
    session,
    path: repoPath,
    staged: boolean(),
    commit: optional(commitFile),
    curveId: string({ max: 8192 }),
    key: int({ min: 0 }),
  }).returns<UnityAnimKeyDetailDto | null>(),
  /** guid の索引を作る。数千の `.meta` を読むので、利用者が押したときだけ呼ぶ。git は動かない。 */
  indexScripts: command({ session }).returns<UnityScriptIndexDto>(),
  resolveConflict: command(
    {
      session,
      path: repoPath,
      token: string({ max: 1024 }),
      choices: array(object({ unit: string({ max: 1024 }), side: conflictSide }), { max: 1_000_000 }),
    },
    { confirmable: true },
  ).returns<UnityResolveResultDto>(),
  /**
   * 抱えている Prefab / シーンを手放す（全タブ）。Unity モードを離れたときに renderer が呼ぶ。
   * main は画面のモードを読まない（いつ手放すかは renderer が決める）。
   */
  release: command({}).returns<null>(),
} as const;

/** Excel 差分（決定 33・34）。 */
const excel = {
  listFiles: query({ session }).returns<ExcelFileListDto>(),
  /** `commit` があれば HEAD ↔ 作業ツリーではなく、そのコミットと親を比べる（決定 38）。 */
  getView: query({ session, path: repoPath, commit: optional(commitFile) }).returns<ExcelViewDto>(),
  getSheet: query({ session, token: string({ max: 1024 }), sheet: int({ min: 0 }) }).returns<ExcelSheetLayoutDto>(),
  /** 揃えた行 start から count 行。範囲は main が丸める。 */
  getRows: query({
    session,
    token: string({ max: 1024 }),
    sheet: int({ min: 0 }),
    start: number(),
    count: number(),
  }).returns<ExcelRowPageDto>(),
  getCell: query({
    session,
    token: string({ max: 1024 }),
    sheet: int({ min: 0 }),
    row: int({ min: 0 }),
    col: int({ min: 0 }),
  }).returns<ExcelCellDetailDto>(),
  getRowDiff: query({ session, path: repoPath }).returns<ExcelRowDiffDto>(),
  /**
   * 未マージの Excel / CSV の採用。`resolution` の中身（座標の範囲）は、表示中の比較と突き合わせないと
   * 決まらないので、main がトークンで比較を引いてから検査する。
   */
  resolveConflict: command(
    { session, path: repoPath, token: string({ max: 1024 }), resolution: unchecked() },
    { confirmable: true },
  ).returns<ExcelResolveResultDto>(),
  /** 抱えている比較を手放す（全タブ。組み立て中のものも止める）。Excel の比較を使う画面を離れたときに renderer が呼ぶ。 */
  release: command({}).returns<null>(),
} as const;

/** 履歴（対応表 #20 / #21 / #36 / #50）。 */
const log = {
  getPage: query({ session, skip: int({ min: 0 }) }).returns<readonly CommitSummaryDto[]>(),
  /** HEAD のメッセージ全文（amend の初期値）。コミットが無ければ null。 */
  headMessage: query({ session }).returns<string | null>(),
  commitFiles: query({ session, oid }).returns<readonly CommitFileChangeDto[]>(),
  commitDiff: query({ session, oid, path: repoPath }).returns<FileDiffDto | null>(),
} as const;

/** ブランチ（対応表 #3 / #12 / #14 / #16 / #35 / #47 / #51）。 */
const branch = {
  list: query({ session }).returns<readonly BranchDto[]>(),
  switch: command({ session, name: refName }).returns<BranchSwitchResultDto>(),
  create: command({ session, name: refName, startPoint: refName }).returns<BranchCreateResultDto>(),
  merge: command({ session, name: refName }, { confirmable: true }).returns<BranchMergeResultDto>(),
  /** マージ済みなら確認なしで消える。未マージなら確認を求める。 */
  delete: command({ session, name: refName }, { confirmable: true }).returns<BranchDeleteResultDto>(),
  abortMerge: command({ session }, { confirmable: true }).returns<BranchMergeResultDto>(),
} as const;

/** stash（決定 31。対応表 #27〜#31、#45、#46）。 */
const stash = {
  list: query({ session }).returns<readonly StashEntryDto[]>(),
  save: command({ session, message: string({ max: 65_536 }) }).returns<StashResultDto>(),
  /** `drop` が真なら pop（展開して消す）、偽なら apply（展開して残す）。 */
  apply: command({ session, stash: stashRef, drop: boolean() }).returns<StashResultDto>(),
  drop: command({ session, stash: stashRef }, { confirmable: true }).returns<StashResultDto>(),
  files: query({ session, stash: stashRef }).returns<readonly CommitFileChangeDto[]>(),
  diff: query({ session, stash: stashRef, path: repoPath }).returns<FileDiffDto | null>(),
} as const;

/** リモート（対応表 #4 / #22〜#25）。 */
const remote = {
  list: query({ session }).returns<readonly string[]>(),
  fetch: command({ session, remote: refName }).returns<RemoteResultDto>(),
  pull: command({ session }).returns<RemoteResultDto>(),
  push: command({ session, remote: refName, branch: refName, setUpstream: boolean() }).returns<RemoteResultDto>(),
} as const;

/** OS との橋渡し（git ではないもの）。 */
const shell = {
  /** OS 既定のアプリで開く。実行されうる拡張子のときだけ確認を求める。 */
  openPath: command({ session, path: repoPath }, { confirmable: true }).returns<null>(),
  showInFolder: command({ session, path: repoPath }).returns<null>(),
  /** リポジトリを外部ターミナルで開く。どこを開くかは main がセッションから決める。 */
  openTerminal: command({ session }).returns<null>(),
} as const;

/** 実行ログ。 */
const diagnostics = {
  commandLog: query({ limit: int({ min: 1, max: 10_000 }) }).returns<readonly CommandLogEntryDto[]>(),
} as const;

/** 更新通知（決定 29）。 */
const update = {
  getState: query({}).returns<UpdateStateDto>(),
  checkNow: command({}).returns<UpdateStateDto>(),
  openReleasePage: command({}).returns<null>(),
  dismiss: command({}).returns<null>(),
} as const;

export const contract = {
  features: {
    app,
    settings,
    layout,
    session: sessionFeature,
    clone,
    status,
    worktree,
    diff,
    unity,
    excel,
    log,
    branch,
    stash,
    remote,
    shell,
    diagnostics,
    update,
  },
  events: {
    /** セッションの断面の世代が進んだ（操作・更新 1 つにつき 1 回）。 */
    sessionChanged: event<SessionChangedEvent>(),
    cloneProgress: event<CloneProgressEvent>(),
    focusRefreshPrompt: event<FocusRefreshPromptEvent>(),
    commandStart: event<CommandStartEvent>(),
    commandEnd: event<CommandEndEvent>(),
    commandLogged: event<CommandLogEntryDto>(),
    updateAvailable: event<UpdateAvailableEvent>(),
  },
} as const;

export type Contract = typeof contract;

/** preload が renderer に公開する橋の形。契約から決まる。 */
export type Bridge = BridgeOf<Contract, FtErrorDto>;

/**
 * 契約から橋を組む。下回り（Electron なら ipcRenderer の invoke / on）だけを受け取る。
 * preload はこれを呼んで公開するだけで、呼び出しを足しても preload は触らなくてよい。
 */
export function createBridge(transport: BridgeTransport): Bridge {
  return buildBridge<Contract, FtErrorDto>(contract, transport);
}

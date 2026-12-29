import type { ViewerKind } from '../lib/viewerKind.js';
import type {
  BranchDto,
  Bridge,
  ConfirmationDto,
  DiffSideDto,
  FtErrorDto,
  HunkSelectionDto,
  LayoutDto,
  PreferencesDto,
  Result,
  RevisionsDto,
  SessionDto,
  StatusSummaryDto,
} from '@feathertree/ipc';

/*
 * 状態層の中の口（docs/08-refactor-plan.md 4.5）。**型だけを置く。**
 *
 * タブの入れ物（`RepoStore`）は機能ごとのストアを持ち、ストアは入れ物とアプリ全体の状態（`AppShell`）を使う。
 * ストアが入れ物の**クラスそのもの**を型にすると、ファイルが互いを読み合う（循環参照になり、依存の検査が落ちる）。
 * そこで、**ストアが自分の外から使うもの**をここに宣言し、ストアはこの口だけを見る。
 * `RepoStore` と `AppShell` はこの口を実装する（食い違えば型検査で落ちる）。
 *
 * ここに書いてあるものが、ストアどうし・ストアとシェルの間の結合の全部になる。
 * 足すときは、隣のストアの中身に手を伸ばす必要が本当にあるかを先に考える。
 */

/**
 * 選んだファイルと、**どの一覧の行として見ているか**。差分の取り方もこれで決まる。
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

/** 確認ダイアログが出している 1 件。 */
export interface PendingConfirmation {
  readonly confirmation: ConfirmationDto;
  /** 承認されたら続きを実行する処理（main が発行した合言葉で `confirm` を呼ぶ）。 */
  readonly accept: () => Promise<void>;
  /**
   * 承認以外の代替行動（例: 実行されうるファイルを開く確認での「フォルダで表示」）。
   * 無ければ ConfirmDialog はキャンセル／承認の 2 択のまま出す。
   */
  readonly secondary?: { readonly label: string; readonly onClick: () => void };
}

export interface OperateOptions<T> {
  /** 成功したときに呼ぶ（確認を経て成功したときも呼ぶ）。読み直しより前。 */
  readonly onSuccess?: (value: T) => void;
  /** 確認ダイアログに出す、承認以外の代替行動。 */
  readonly secondary?: { readonly label: string; readonly onClick: () => void };
}

/** ストアが、いまのモードについて知る必要のあること（登録表の 1 行のうちの一部）。 */
export interface ModePort {
  /** 作業ツリーの一覧の作り。選んだファイルの「どの一覧の行か」はここから決まる。 */
  readonly lists: 'two' | 'combined' | 'none';
  /** そのモードが出している中身を、必要なら取りに行く。 */
  sync(repo: RepoPort): Promise<void>;
}

/** タブの入れ物とストアが、アプリ全体の状態（`AppShell`）から使うもの。 */
export interface ShellPort {
  readonly api: Bridge;
  /** いま見せているタブ。 */
  readonly activeId: string | null;
  readonly preferences: PreferencesDto | null;
  readonly viewMode: LayoutDto['viewMode'];
  readonly mode: ModePort;
  /** コミットの「変更」タブで、プレーン表示を選んでいるか（決定 38）。アプリを閉じるまで覚える。 */
  readonly commitPlain: Record<ViewerKind, boolean>;
  /** 操作の最中（ボタンを押せなくする）。 */
  readonly busy: boolean;

  /* 失敗の見せ方と、読み込み帯 */
  run(body: () => Promise<void>): Promise<void>;
  updating(id: string, body: () => Promise<void>): Promise<void>;
  log(error: FtErrorDto, sessionId: string | null): void;
  report(error: FtErrorDto, sessionId: string | null): void;
  check<T>(result: Result<T>, sessionId: string | null): result is { ok: true; value: T };

  /* ダイアログ（下書きごとシェルが持つ） */
  pendingConfirmation: PendingConfirmation | null;
  commitPushConfirmOpen: boolean;
  readonly pushWithCommit: boolean;
  openPushDialog(): void;
  setConfirmCommitAndPush(confirm: boolean): Promise<void>;
  pickSshKeyPath(): Promise<string | null>;
}

/** 隣のストアが、作業ツリーのストアから使うもの。 */
export interface TreePort {
  readonly summary: StatusSummaryDto | null;
  readonly selected: SelectedFile | null;
  syncContent(): Promise<void>;
  releaseMedia(): void;
  stageHunks(hunks: readonly HunkSelectionDto[]): Promise<void>;
  unstageHunks(hunks: readonly HunkSelectionDto[]): Promise<void>;
}

/** 隣のストアが、ブランチとリモートのストアから使うもの（「コミット&プッシュ」の行き先）。 */
export interface RefsPort {
  readonly currentBranch: string | null;
  readonly branches: readonly BranchDto[];
  readonly remotes: readonly string[];
  push(remote: string, branch: string, setUpstream: boolean): Promise<boolean>;
}

/** 機能ごとのストアとモードの登録表が、タブの入れ物（`RepoStore`）から使うもの。 */
export interface RepoPort {
  readonly shell: ShellPort;
  /** このタブのセッション。null は「タブが無い」ときの空の状態。 */
  readonly session: SessionDto | null;
  readonly id: string | null;
  /** 橋を呼ぶときのセッション id。タブが無ければ投げる。 */
  readonly sessionId: string;
  /** このタブがいま見えているか。 */
  readonly active: boolean;
  /** main から聞いた、断面ごとの世代。 */
  readonly revs: RevisionsDto;
  /** 世代を取り込むだけ（読み直しは呼び出し側が続けて行う）。進んだ断面があれば true。 */
  adoptRevs(next: RevisionsDto): boolean;
  operate<T>(call: () => Promise<Result<T>>, options?: OperateOptions<T>): Promise<boolean>;

  readonly tree: TreePort;
  readonly refs: RefsPort;
  readonly log: { sync(): Promise<void>; release(): void };
  readonly stash: { sync(): Promise<void> };
  readonly unity: { sync(): Promise<void>; clear(): void; release(): void };
  readonly excel: { sync(): Promise<void>; release(): void };
}

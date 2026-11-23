/**
 * 設定の定義（docs/08-refactor-plan.md 4.9）。**項目を足す・変えるのはここ 1 か所。**
 *
 * 「設定」には性質の違うものが 5 種類ある。以前は 1 つの平たい入れ物に同居していて、
 * 寸法のドラッグが好みと同じ検証と保存を通り、main が画面のモードを読んで振る舞いを変えていた（同 2 章 G）。
 *
 * | 区分 | 持ち主 | ファイル |
 * |------|--------|---------|
 * | 好み（`PREFERENCES`）           | main が検証する。利用者が設定画面で変える        | settings.json |
 * | レイアウト（`LAYOUT`）          | renderer のもの。main は表の範囲に収めて保存するだけ | layout.json   |
 * | ワークスペース（`WORKSPACE`）   | main（開いているタブ・最近開いたリポジトリ）     | settings.json |
 * | リポジトリ別（`REPOSITORY`）    | main（鍵は正規化したルート。`repoKey`）          | settings.json |
 * | 内部の記録（`INTERNAL`）        | main（更新通知の時刻など。利用者は直接変えない） | settings.json |
 *
 * 型・既定値・正規化・更新の検査は、すべてこの定義から導く。main と renderer の両方が同じ定義を使うので、
 * 上下限や既定値の写しを持たない。
 */
import { bool, defaultsOf, int, nullableCount, nullableRatio, nullableText, oneOf, textList, type ValuesOf } from './fields.js';

/* ------------------------------------------------------------------ 好み */

export const THEMES = ['classic-dark', 'classic-light', 'phoenix-dark', 'phoenix-light'] as const;
export type ThemeName = (typeof THEMES)[number];

/** ウィンドウ復帰時の更新方式（決定 14 の唯一の自動入口の挙動）。 */
export const REFOCUS_UPDATE_MODES = ['auto', 'modal', 'none'] as const;
export type RefocusUpdateMode = (typeof REFOCUS_UPDATE_MODES)[number];

/** 絶対パスの上限。Windows の MAX_PATH は 260 だが、長パス有効時はもっと長くなりうる。 */
export const MAX_PATH_LENGTH = 4096;

export const PREFERENCES = {
  /**
   * 設定画面で明示指定した git のパス。null なら自動探索。
   * 「絶対パスであること」は OS の規則に依るので、保存の直前に main が見る（ここでは見ない）。
   */
  gitPath: nullableText(MAX_PATH_LENGTH),
  theme: oneOf(THEMES, 'phoenix-light'),
  /** status の rename 検出を切る。巨大リポで所要時間に効く。 */
  noRenames: bool(false),
  diffContextLines: int(3, 0, 20),
  diffMaxLines: int(20000, 100, 200000),
  logPageSize: int(200, 20, 2000),
  /**
   * コミットログモードで HEAD から辿れるコミットだけを出すか（対応表 #20 の範囲）。
   * 既定はオフ（`--all`。決定 20 のグラフ表示）。リポジトリによらずアプリ全体で 1 つ。
   */
  logCurrentBranchOnly: bool(false),
  /**
   * 「コミット&プッシュ」の前に確認ダイアログを出すか。ダイアログの「再表示しない」で
   * オフになり、オプション > 環境タブで戻せる。
   */
  confirmCommitAndPush: bool(true),
  /** リポジトリタブに現在情報（ブランチ名と HEAD の件名）を出すか（決定 24）。 */
  tabShowCurrentInfo: bool(true),
  refocusUpdateMode: oneOf(REFOCUS_UPDATE_MODES, 'auto'),
  /** 起動時の自動確認（本体ウィンドウ表示後、24 時間に 1 回。決定 29）。オフなら手動確認のみ。 */
  checkForUpdates: bool(true),
} as const;

export type Preferences = ValuesOf<typeof PREFERENCES>;
export const DEFAULT_PREFERENCES: Preferences = defaultsOf(PREFERENCES);

/* ------------------------------------------------------------------ レイアウト */

/**
 * ペイン領域のモード（決定 27 / 31 / 32 / 33）。
 *
 *  - 'diff'       差分モード。左右 2 分割（作業ツリー / 差分）
 *  - 'stash'      Stash 保存モード。差分モードと同じ 2 ペインで、下端の箱だけが替わる
 *  - 'log'        コミットログモード。上下 2 分割（履歴 / コミット詳細）
 *  - 'stash-list' Stash 解放モード。上下 2 分割（stash 一覧 / stash 詳細）
 *  - 'unity'      Unity Prefab 差分モード。差分モードと同じ土台で、右が Unity ペインに替わる
 *  - 'excel'      Excel 差分モード。ブランチペインの位置に Excel ファイル一覧、残り全部にグリッド
 */
export const VIEW_MODES = ['diff', 'log', 'stash', 'stash-list', 'unity', 'excel'] as const;
export type ViewMode = (typeof VIEW_MODES)[number];

/** 寸法 1 つ。分割線の部品はこの表を読んで、ドラッグ中の値を範囲に収める。 */
export interface SizeSpec {
  readonly default: number;
  readonly min: number;
  readonly max: number;
  /** 分割線が動く向き。`x` は左右に動く（幅）、`y` は上下に動く（高さ）。 */
  readonly axis: 'x' | 'y';
}

const size = (defaultValue: number, min: number, max: number, axis: 'x' | 'y'): SizeSpec => ({
  default: defaultValue,
  min,
  max,
  axis,
});

/**
 * 寸法の表（px）。**キー・既定値・最小・最大・向きは、ここだけに書く。**
 *
 * 同じ形の分割でも、キーを共有しない（片方で決めた寸法がもう片方に伝染すると、モードを行き来するたびに
 * 直すことになる。決定 31・32・33）。
 */
export const LAYOUT_SIZES = {
  /** ブランチペインの幅。 */
  branchPaneWidth: size(260, 120, 1200, 'x'),
  /**
   * 作業ツリーペインの幅。**比率（`centerRatio`）が未設定のときの種**で、実測の幅から 1 度だけ比率へ変換する。
   * 変換の後は使わない。
   */
  centerWidth: size(420, 200, 2000, 'x'),
  /** ブランチペインの「ローカル」セクションの高さ。残りは「リモート」。 */
  branchLocalHeight: size(180, 80, 4000, 'y'),
  /** 作業ツリーペインの「ステージ済み」セクションの高さ。残りは「変更」。 */
  stagedHeight: size(180, 80, 4000, 'y'),
  /** 「実行ログ」パネルの高さ。 */
  commandLogHeight: size(220, 120, 800, 'y'),
  /** コミットログモードの下部（コミット詳細）の高さ。残りはコミットリスト。 */
  logDetailHeight: size(260, 120, 2000, 'y'),
  /** コミット詳細「変更」タブの、左のファイルリストの幅。 */
  commitFileListWidth: size(260, 120, 1200, 'x'),
  /** Stash 解放モードの下部（stash 詳細）の高さ。 */
  stashDetailHeight: size(260, 120, 2000, 'y'),
  /** stash 詳細の、左のファイルリストの幅。 */
  stashFileListWidth: size(260, 120, 1200, 'x'),
  /** Unity ペインの、左の Prefab ヒエラルキーの幅。階層の深さぶん横に伸びるので、ファイル一覧より広く取る。 */
  unityHierarchyWidth: size(320, 160, 1200, 'x'),
  /** Excel 差分モードの、左の Excel ファイル一覧の幅。 */
  excelFileListWidth: size(260, 120, 1200, 'x'),
} as const satisfies Record<string, SizeSpec>;

export type LayoutSizeKey = keyof typeof LAYOUT_SIZES;
export const LAYOUT_SIZE_KEYS = Object.keys(LAYOUT_SIZES) as LayoutSizeKey[];

/** 寸法を表の範囲に収める（整数に丸める）。数でなければ既定値。 */
export function clampSize(key: LayoutSizeKey, value: unknown): number {
  const spec = LAYOUT_SIZES[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) return spec.default;
  return Math.min(spec.max, Math.max(spec.min, Math.round(value)));
}

const sizeFields = Object.fromEntries(
  LAYOUT_SIZE_KEYS.map((key) => [key, int(LAYOUT_SIZES[key].default, LAYOUT_SIZES[key].min, LAYOUT_SIZES[key].max)]),
) as { readonly [K in LayoutSizeKey]: ReturnType<typeof int> };

export const LAYOUT = {
  /** どのモードを出しているか。 */
  viewMode: oneOf(VIEW_MODES, 'diff'),
  /** ブランチペインを畳んでいるか。 */
  branchPaneCollapsed: bool(false),
  /** Excel ファイル一覧を畳んでいるか（ブランチペインとは別に持つ。決定 33）。 */
  excelFileListCollapsed: bool(false),
  /** 作業ツリーペインが「作業ツリー + 差分」の中で占める比率。null は未設定（`centerWidth` から 1 度だけ求める）。 */
  centerRatio: nullableRatio(0.1, 0.9),
  ...sizeFields,
} as const;

export type Layout = ValuesOf<typeof LAYOUT>;
export const DEFAULT_LAYOUT: Layout = defaultsOf(LAYOUT);

/* ------------------------------------------------------------------ ワークスペース */

/** 起動時に復元するタブの上限。 */
export const MAX_OPEN_REPOSITORIES = 20;
/** 最近開いたリポジトリの上限。 */
export const MAX_RECENT_REPOSITORIES = 30;

export const WORKSPACE = {
  /** 起動時に復元するタブ（並び順どおり）。 */
  openRepositories: textList(MAX_OPEN_REPOSITORIES, MAX_PATH_LENGTH),
  /** 最近開いたリポジトリ（新しい順）。 */
  recentRepositories: textList(MAX_RECENT_REPOSITORIES, MAX_PATH_LENGTH),
} as const;

export type Workspace = ValuesOf<typeof WORKSPACE>;
export const DEFAULT_WORKSPACE: Workspace = defaultsOf(WORKSPACE);

/* ------------------------------------------------------------------ リポジトリ別 */

/** 値を覚えておくリポジトリの上限。際限なく増える辞書なので頭打ちにする。 */
export const MAX_REPOSITORY_ENTRIES = 100;
/** 1 つのリポジトリで覚えておく、展開中のフォルダの上限。 */
export const MAX_BRANCH_EXPANDED = 2000;

export const REPOSITORY = {
  /**
   * そのリポジトリで使う SSH 秘密鍵（決定 13 の追記）。**このアプリが spawn する git にだけ**
   * `GIT_SSH_COMMAND` として渡す。鍵の中身もパスフレーズも保持しない（保持するのはパスだけ）。
   * 「絶対パスであること」は main が見る（OS の規則に依るため）。
   */
  sshKeyPath: nullableText(MAX_PATH_LENGTH),
  /**
   * ブランチペインで展開中のフォルダ。値は 'local:feature/ui' のように 'local:' / 'remote:' を前置きしたフルパス。
   * 既定は全折りたたみなので、開いている側を保存する。
   */
  branchExpanded: textList(MAX_BRANCH_EXPANDED, 1024),
} as const;

export type RepositorySettings = ValuesOf<typeof REPOSITORY>;
export const DEFAULT_REPOSITORY_SETTINGS: RepositorySettings = defaultsOf(REPOSITORY);

/**
 * リポジトリ別の値の鍵。ルートのパスを、区切りと大文字小文字の違いを吸収した形にする。
 *
 * 以前は生のルートを鍵にしていたので、`C:\repo` と `c:/repo/` が別物として扱われ、
 * 開き方によって鍵や展開の状態が引けなかった。タブの二重開きの判定（セッション管理）も同じ規則を使う。
 */
export function repoKey(root: string): string {
  return root
    .split(String.fromCharCode(92))
    .join('/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

/* ------------------------------------------------------------------ 内部の記録 */

export const INTERNAL = {
  /** 最後に更新の確認を試みた時刻（epoch ms）。未確認は null。結果に関わらず試みたら保存する（決定 29）。 */
  lastUpdateCheckAt: nullableCount(),
  /** 「この版は通知しない」で選んだバージョン（'x.y.z'）。手動確認では無視する。 */
  dismissedUpdateVersion: nullableText(64),
} as const;

export type InternalRecord = ValuesOf<typeof INTERNAL>;
export const DEFAULT_INTERNAL: InternalRecord = defaultsOf(INTERNAL);

/**
 * main と renderer の間でやり取りするデータの型（DTO）。型だけを置き、実装は一切書かない。
 *
 * **呼び出しと通知の定義は `features/index.ts`（契約の単一定義）にある。** チャネル名は契約から導くので、
 * ここには無い（docs/08-refactor-plan.md 4.3）。橋の形（`Bridge`）も契約から導く。
 *
 * docs/01-architecture.md 6 章の原則:
 *   1. すべて invoke / handle のリクエスト応答。投げっぱなしは進捗通知だけ
 *   2. 例外を throw せず Result で返す
 *   3. 一覧の応答には世代番号 seq を載せ、古い応答を捨てられるようにする
 *   4. パスの束を IPC で往復させない（操作は「範囲指定」で送る）
 *
 * DTO はここで独立に定義する。git 層の型を import しないことで、
 * 内部実装の変更がワイヤ形式に漏れないようにする（renderer は ipc だけを見る）。
 */

import type {
  BaseErrorDto,
  BaseErrorKind,
  Result as BaseResult,
} from '@feathertree/base-contract';
import type {
  AppErrorKind,
  ConflictSide,
  InternalRecord,
  Layout,
  Preferences,
  RepositorySettings,
  Revisions,
  SliceName,
  Workspace,
} from '@feathertree/domain';

// ---------------------------------------------------------------- 結果とエラー

/**
 * FeatherTree 固有のエラー種別。
 * 汎用の種別（cancelled / invalid-path / needs-confirmation / internal 等）は
 * 土台の BaseErrorKind を合併して使う。
 */
export type FtErrorKind = BaseErrorKind | AppErrorKind;

export type FtErrorDto = BaseErrorDto<FtErrorKind>;

export type Result<T> = BaseResult<T, FtErrorDto>;


// ---------------------------------------------------------------- アプリと環境

export interface AppInfoDto {
  readonly appVersion: string;
  readonly electronVersion: string;
  readonly chromeVersion: string;
  readonly nodeVersion: string;
  readonly userDataDir: string;
  readonly isPackaged: boolean;
}

export interface EnvironmentDto {
  /** git が見つからなければ null。導入案内を出す。 */
  readonly gitPath: string | null;
  readonly gitSource: 'configured' | 'path' | 'registry' | null;
  readonly gitVersion: string | null;
  /**
   * GIT_SSH_COMMAND に埋める ssh の絶対パス（決定 13 の追記）。未検出なら null。
   * null のときは鍵を登録しても何も注入されない（bare 名は渡さないため）。
   */
  readonly sshPath: string | null;
  /** 古い git などの警告。無ければ null。 */
  readonly warning: string | null;
}

/**
 * ファイル選択ダイアログの用途。
 *
 * renderer は「何を選ばせたいか」だけを送り、フィルタも初期フォルダも main が決める
 * （clonePickDirectory が openDirectory を main 側で固定しているのと同じ思想）。
 */
export type PickFileKindDto = 'git-executable' | 'ssh-private-key';

/* ------------------------------------------------ コミット情報（対応表 #42〜#44） */

/**
 * その値がどこから来ているか。
 * 'inherited' は「このリポジトリには無く、全体設定（global / system）の値が使われている」。
 * 設定画面はこのときだけ警告を出す。
 */
export type GitIdentityScopeDto = 'local' | 'inherited' | 'unset';

export interface GitIdentityFieldDto {
  readonly value: string | null;
  readonly scope: GitIdentityScopeDto;
}

export interface GitIdentityDto {
  readonly name: GitIdentityFieldDto;
  readonly email: GitIdentityFieldDto;
}

/**
 * 保存する値。**null は「このキーは変更しない」**（消す指示ではない）。
 * 空文字は main が拒否する——ローカルの設定を消すと全体設定の値に黙って戻るため、
 * 削除はアプリからは行わない（決定 13 の追記）。
 */
export interface GitIdentityRequest {
  readonly name: string | null;
  readonly email: string | null;
}

/**
 * 設定（docs/08-refactor-plan.md 4.9）。項目の定義（型・既定値・上下限）は domain の `settings/definitions.ts` に
 * 1 つだけあり、main も renderer もそれを使う。ここは名前を付け直すだけ。
 */
export type PreferencesDto = Preferences;
/** レイアウト（モード・畳みの状態・寸法）。renderer のもので、main は保存するだけ。 */
export type LayoutDto = Layout;
export type WorkspaceDto = Workspace;
export type InternalRecordDto = InternalRecord;
/** リポジトリ別の値（SSH 鍵・ブランチペインの展開）。タブごとに取る。 */
export type RepositorySettingsDto = RepositorySettings;

/** `settings.get` / `settings.update` が返すもの。リポジトリ別の値とレイアウトは別の呼び出しで取る。 */
export interface SettingsViewDto {
  readonly preferences: PreferencesDto;
  readonly workspace: WorkspaceDto;
  readonly internal: InternalRecordDto;
}

// ---------------------------------------------------------------- セッション

export interface SessionDto {
  readonly id: string;
  readonly root: string;
  readonly displayName: string;
}

export interface HeadInfoDto {
  readonly oid: string | null;
  readonly branch: string | null;
  readonly detached: boolean;
  readonly upstream: string | null;
  readonly ahead: number;
  readonly behind: number;
}

export interface SessionListDto {
  readonly sessions: readonly SessionDto[];
  readonly activeId: string | null;
}

export type RefreshScope = 'status' | 'full';

// ---------------------------------------------------------------- status

export type StatusCodeDto = '.' | 'M' | 'T' | 'A' | 'D' | 'R' | 'C' | 'U' | '?' | '!';
export type EntryKindDto = 'ordinary' | 'renamed' | 'unmerged' | 'untracked' | 'ignored';
/** 'all' は変更のあるパスすべてを 1 回ずつ（Stash 保存モードの一覧。core の StatusGroup の注記）。 */
export type StatusGroupDto = 'staged' | 'unstaged' | 'untracked' | 'unmerged' | 'changes' | 'all';

/**
 * 作業ツリーの diff を取る 2 点。unstaged = index → 作業ツリー（#18）、staged = HEAD → index（#19）、
 * combined = HEAD → 作業ツリー（#52。ステージの有無を問わない 1 本。Stash 保存モードのプレビュー）。
 */
export type DiffSideDto = 'unstaged' | 'staged' | 'combined';

export interface FileEntryDto {
  readonly kind: EntryKindDto;
  readonly path: string;
  readonly origPath?: string;
  readonly staged: StatusCodeDto;
  readonly worktree: StatusCodeDto;
  readonly score?: number;
}

export interface StatusCountsDto {
  readonly staged: number;
  readonly unstaged: number;
  readonly untracked: number;
  readonly unmerged: number;
  readonly total: number;
}

/**
 * セッションの断面ごとの世代（docs/08-refactor-plan.md 4.4。名前と意味は domain の `slices.ts`）。
 *
 * 状態を変えうる呼び出しの結果には必ず載る。renderer は前に見た世代と比べて、進んだ断面だけを読み直す。
 * 同じものが通知（`sessionChanged`）でも届くので、main が自発的に取り直したとき（ウィンドウ復帰）も同じ道で伝わる。
 */
export type RevisionsDto = Revisions;
export type SliceNameDto = SliceName;

export interface SessionStateDto {
  readonly id: string;
  readonly revs: RevisionsDto;
  readonly head: HeadInfoDto | null;
  readonly counts: StatusCountsDto;
}

export interface StatusFilterDto {
  readonly group?: StatusGroupDto;
  readonly query?: string;
}

export interface StatusPageRequest {
  readonly offset: number;
  readonly limit: number;
  readonly filter?: StatusFilterDto;
}

export interface StatusPageDto {
  readonly seq: number;
  readonly offset: number;
  readonly entries: readonly FileEntryDto[];
  readonly filteredTotal: number;
}

export interface StatusSummaryDto {
  readonly seq: number;
  readonly counts: StatusCountsDto;
  readonly head: HeadInfoDto | null;
  readonly hasSnapshot: boolean;
  /**
   * main がいま持っている、断面ごとの世代。renderer は起動直後やタブを見せたときにここから世代を知る
   * （通知は「進んだこと」しか伝えないので、購読の前に進んだ分はここで追いつく）。
   */
  readonly revs: RevisionsDto;
}

/**
 * 操作対象の指定。
 * 10 万件のパス配列を renderer から送り返させないため、
 * 'all' / 'filtered' は main 側のスナップショットから解決する。
 */
export type OperationTargetDto =
  | { readonly kind: 'all' }
  | { readonly kind: 'filtered'; readonly filter: StatusFilterDto }
  | { readonly kind: 'paths'; readonly paths: readonly string[] };

export interface OperationResultDto {
  /** 実際に対象となった件数。 */
  readonly affected: number;
  readonly revs: RevisionsDto;
}

export interface CommitRequest {
  readonly message: string;
  readonly amend: boolean;
}

export interface CommitResultDto {
  readonly oid: string | null;
  readonly revs: RevisionsDto;
}

// ---------------------------------------------------------------- diff / log / branch

export type DiffLineKindDto = 'context' | 'added' | 'removed' | 'no-newline';

export interface DiffLineDto {
  readonly kind: DiffLineKindDto;
  readonly text: string;
  readonly oldLineNo: number | null;
  readonly newLineNo: number | null;
}

export interface DiffHunkDto {
  readonly header: string;
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  readonly lines: readonly DiffLineDto[];
}

/**
 * 画像・音声のプレビュー（決定 37）。変更後の中身だけ。
 *  - `absent`          … 変更後が無い（削除）
 *  - `lfs-pointer`     … LFS の実体が手元に無い
 *  - `lfs-failed`      … LFS の実体を取り出せなかった（`detail` に git の言い分）
 *  - `unrecognized`    … 中身が対応している形式ではない
 *  - `too-many-pixels` … 画素数が多すぎて展開できない
 *  - `locked`          … 他のアプリが読ませてくれない
 */
export type MediaStateDto =
  | 'ok'
  | 'absent'
  | 'lfs-pointer'
  | 'lfs-failed'
  | 'unrecognized'
  | 'too-many-pixels'
  | 'locked';

export interface MediaPreviewDto {
  readonly path: string;
  readonly kind: 'image' | 'audio';
  readonly state: MediaStateDto;
  /** 中身を読む URL（`ft-media:`）。`ok` のときだけ。中身が同じなら、取り直しても替わらない。 */
  readonly url: string | null;
  readonly bytes: number | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly detail: string | null;
}

export interface FileDiffDto {
  readonly path: string;
  readonly oldPath: string | null;
  readonly binary: boolean;
  readonly hunks: readonly DiffHunkDto[];
  readonly truncated: boolean;
  /**
   * hunk / 行単位の操作ができるか（対応表 #33 / #34）。
   *
   * false になるのは、バイナリ / 行数打ち切り / 未追跡 / ファイル全体の追加・削除 /
   * リネーム / 未マージ / hunk なし。判定は main 側の 1 箇所で行い、
   * ボタンの出し分けと apply 前のガードで同じ結果を使う。
   */
  readonly hunkStageable: boolean;
}

/* ------------------------------------------------ コンフリクト（マーカーの表示と採用） */

/**
 * 1 行の役割。
 *  - marker: `<<<<<<<` / `|||||||` / `=======` / `>>>>>>>` の行そのもの
 *  - base: diff3 スタイルの共通祖先（設定していなければ現れない）
 */
export type ConflictLineKindDto = 'context' | 'marker' | 'ours' | 'base' | 'theirs';

export interface ConflictLineDto {
  readonly kind: ConflictLineKindDto;
  readonly text: string;
  /** 作業ツリーのファイル内の行番号（1 始まり）。 */
  readonly lineNo: number;
}

/** 画面に出す 1 衝突分。diff の hunk に相当し、操作のボタンもここに付く。 */
export interface ConflictSectionDto {
  readonly index: number;
  readonly startLine: number;
  readonly endLine: number;
  /** `<<<<<<< HEAD` の `HEAD`。ラベルが無ければ空文字。 */
  readonly ourLabel: string;
  readonly theirLabel: string;
  readonly baseLabel: string | null;
  readonly ourCount: number;
  readonly theirCount: number;
  readonly lines: readonly ConflictLineDto[];
  readonly truncated: boolean;
}

export interface ConflictFileDto {
  readonly path: string;
  readonly binary: boolean;
  /**
   * マーカーの対応が取れていない（入れ子・閉じていない）。
   * 読めたところまでは `sections` に入るが、**採用のボタンは出さない**（外部ツールに委ねる）。
   */
  readonly malformed: boolean;
  readonly sections: readonly ConflictSectionDto[];
  readonly truncated: boolean;
}

/**
 * 1 ブロックの採り方。`ours-theirs` / `theirs-ours` は**両方を残す**（違いは順序だけ）。
 * これより込み入った解決（片側の一部だけを採る等）はアプリでは行わない。
 */
export type ConflictChoiceDto = 'ours' | 'theirs' | 'ours-theirs' | 'theirs-ours';

/** どの衝突か。行番号と各側の行数は「表示していたものと同じか」の指紋。 */
export interface ConflictSelectionDto {
  readonly index: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly ourCount: number;
  readonly theirCount: number;
}

export interface ConflictResolveRequest {
  readonly path: string;
  readonly section: ConflictSelectionDto;
  readonly choice: ConflictChoiceDto;
}

export interface ConflictResolveResultDto {
  /** そのファイルに残っている衝突の数。0 ならステージして解決済みにできる。 */
  readonly remaining: number;
}

/** hunk / 行の指定。header と lineCount は「表示していたものと同じか」の指紋。 */
export interface HunkSelectionDto {
  /** FileDiffDto.hunks のインデックス。 */
  readonly index: number;
  readonly header: string;
  readonly lineCount: number;
  /** hunk.lines のインデックス。null なら hunk 全体。 */
  readonly lines: readonly number[] | null;
}

export interface HunkStageRequest {
  readonly path: string;
  readonly hunks: readonly HunkSelectionDto[];
}

/* ------------------------------------------------ Unity 差分（決定 32） */

/**
 * そのファイルを展開できたか。
 *  - `yaml`       … テキストの Unity YAML（Prefab / シーン）。ヒエラルキーと表を出す
 *  - `anim`       … テキストの `.anim`。ドープシートを出す（`anim`。決定 32 の 2026-11-26 追記）。
 *                   未マージなら `anim` が null・`refusal` が `conflict` で、案内だけを出す
 *  - `binary`     … バイナリシリアライズ / LFS のポインタ。「展開できません」
 *  - `not-prefab` … `.prefab` / `.unity` / `.anim` ではない。案内だけを出す
 */
export type UnityFormatDto = 'yaml' | 'anim' | 'binary' | 'not-prefab';

/** ヒエラルキーの印（要件 7）。 */
export type UnityNodeMarkDto = 'same' | 'changed' | 'added' | 'removed' | 'moved';

export type UnityNodeKindDto = 'gameObject' | 'component' | 'prefabInstance';

/**
 * ヒエラルキーの 1 ノード。**平坦な配列＋親の添字**で持つ。
 *
 * 入れ子の JSON にしないのは、構造化クローンが深さに弱く、
 * renderer の仮想リストも平坦な配列を欲しがるため（決定 32）。
 */
export interface UnityNodeDto {
  /** fileID（anchor）。ノードの同一性はこれで見る。 */
  readonly id: string;
  /** 親の添字。ルートは -1。 */
  readonly parent: number;
  readonly depth: number;
  readonly kind: UnityNodeKindDto;
  readonly classId: number;
  readonly name: string;
  /**
   * stripped（ネスト Prefab / Variant の元 Prefab から継承した代理）か。
   * ヒエラルキーでは持ち込んだ PrefabInstance の下に並び、画面では「継承」の印を付ける。
   */
  readonly inherited: boolean;
  /**
   * 行内に「スクリプト名を検索」を出すか（2026-10-03）。`m_Script` の guid を持つ MonoBehaviour なら
   * 名前の解決の有無によらず真。継承（stripped）・スクリプトの参照が欠けたものだけ偽。
   */
  readonly scriptSearchable: boolean;
  readonly mark: UnityNodeMarkDto;
  /**
   * 子孫のどこかに `same` 以外が居るか。
   * 「変更のある節までの経路だけ自動展開」（要件 7）を renderer が 1 回のなめで組める。
   */
  readonly hasChangedDescendant: boolean;
}

export interface UnityViewDto {
  readonly path: string;
  readonly staged: boolean;
  readonly format: UnityFormatDto;
  /** ヒエラルキー全体。プロパティの表は**選んだときに** `unityGetNode` で取る。 */
  readonly nodes: readonly UnityNodeDto[];
  /**
   * ステージ操作ができるか。false の理由は `refusal`。
   *
   * **できないときも表示は出す**（読む機能は行の対応と関係が無い）。
   * 判定を main 側の 1 か所で行うのは `FileDiffDto.hunkStageable` と同じ理由で、
   * 「UI では押せるのに main が拒否する」ずれを作らないため。
   */
  readonly stageable: boolean;
  /**
   * ステージできない理由。`binary` / `truncated` / `synthesized` / `whole-file` /
   * `rename` / `combined` / `no-hunk` / `empty-selection` / `no-such-hunk` に加えて、
   * `alignment`（改行変換 / LFS で全文と diff が食い違う）と `no-diff`、`conflict`（未マージ）。
   */
  readonly refusal: string | null;
  readonly changedNodeCount: number;
  /**
   * 未マージ（コンフリクト中）のときだけ非 null。このときの旧側は自分側（`:2:`）、
   * 新側は相手側（`:3:`）で、ステージはできない。
   */
  readonly conflict: UnityConflictDto | null;
  /** `.anim` のドープシートの材料（`format === 'anim'` で読めたときだけ非 null）。 */
  readonly anim: UnityAnimDto | null;
}

/**
 * `unity.getView` が返す概要。大きくなりうる並び（ヒエラルキー・未マージの内訳・カーブ）は載せず、
 * `unity.getPage` で小分けに取る（1 回で送ると main と画面が止まる。決定 36）。
 * 画面は、全部そろってから `UnityViewDto` に組み直して使う（renderer の `lib/unityPages.ts`）。
 */
export interface UnityViewHeadDto extends Omit<UnityViewDto, 'nodes' | 'conflict' | 'anim'> {
  /** `unity.getPage` に添える番号。ビューを作り直すと替わる。 */
  readonly view: string;
  readonly pages: number;
  readonly conflict: Omit<UnityConflictDto, 'entries'> | null;
  readonly anim: { readonly summary: UnityAnimSummaryDto } | null;
}

/** 小分けの 1 枚。0 枚目から順に継ぎ足せば全体になる。 */
export interface UnityViewPageDto {
  readonly nodes: readonly UnityNodeDto[];
  readonly entries: readonly UnityConflictEntryDto[];
  readonly curves: readonly UnityAnimCurveDto[];
}

/* ---------------------------------------- .anim のドープシート（決定 32 の 2026-11-26 追記） */

/** カーブの種別。`event` は `m_Events`、`pptr` はスプライトなどの参照のキー。 */
export type UnityAnimCurveKindDto = 'event' | 'position' | 'rotation' | 'euler' | 'scale' | 'float' | 'pptr';

export type UnityAnimMarkDto = 'same' | 'changed' | 'added' | 'removed';

/** 見出しに出す値の新旧。片側に無ければ null。 */
export interface UnityAnimValuePairDto {
  readonly before: string | null;
  readonly after: string | null;
}

export interface UnityAnimSummaryDto {
  /** 長さ（秒）。 */
  readonly length: UnityAnimValuePairDto;
  readonly sampleRate: UnityAnimValuePairDto;
  /** ループ（`1` / `0`）。 */
  readonly loop: UnityAnimValuePairDto;
}

/**
 * ドープシートの 1 行（カーブ 1 本）。**キーは時刻と印だけ**を送り、中身は選んだときに `unity.getKey` で取る
 * （ベイクしたモーションは数十万キーになるので、全キーの中身を 1 回で送ると画面が止まる）。
 */
export interface UnityAnimCurveDto {
  /** ファイルの中で一意な鍵。`unity.getKey` に渡す。 */
  readonly id: string;
  readonly kind: UnityAnimCurveKindDto;
  /** 対象のパス（`Root/Body`）。ルートは空文字。イベントも空文字。 */
  readonly path: string;
  /** `m_FloatCurves` / `m_PPtrCurves` の attribute。位置・回転・拡縮では空。 */
  readonly attribute: string;
  readonly mark: UnityAnimMarkDto;
  /** キーの時刻（秒）。数値として読めないキーは null。並びは時刻順。 */
  readonly times: readonly (number | null)[];
  /** キーの印。1 文字 1 キーで `times` と同じ並び（`s` 同じ / `c` 変更 / `a` 追加 / `r` 削除）。 */
  readonly marks: string;
}

export interface UnityAnimDto {
  readonly summary: UnityAnimSummaryDto;
  readonly curves: readonly UnityAnimCurveDto[];
}

/** 選んだキー 1 つの表（`unity.getKey`）。 */
export interface UnityAnimKeyDetailDto {
  readonly curveId: string;
  /** カーブの中のキーの添字（`times` の添字）。 */
  readonly key: number;
  /** 書かれているとおりの時刻。 */
  readonly time: string;
  /** 「変数 / 変更前 / 変更後」。行ごとのステージはしないので、各行の `selection` は null。 */
  readonly rows: readonly UnityRowDto[];
  /**
   * 「1 キーだけステージ」で送る座標。null ならボタンを出さない。
   * 同じパス・同じ時刻のエディタ用カーブ（`m_EditorCurves`）のキーの行も含む。
   */
  readonly selection: readonly HunkSelectionDto[] | null;
  /** 一緒に入るエディタ用カーブのキーのうち、変わっているものの数。押す前に見せる。 */
  readonly alsoStages: number;
}

export interface UnityConflictDto {
  /** 削除との衝突では片方の段が欠ける（その側ではファイルが削除されている）。 */
  readonly ours: 'present' | 'absent';
  readonly theirs: 'present' | 'absent';
  /** 作業ツリーに `<<<<<<<` が残っているか。 */
  readonly worktreeHasMarkers: boolean;
  /**
   * GameObject 単位で解消できるか。片側で削除された・バイナリなら false
   * （そのときは units / entries は空）。
   */
  readonly resolvable: boolean;
  /** 書き出しの要求に添える合言葉。作業ツリーか status が動いたら変わる。 */
  readonly token: string;
  /** 自分側か相手側を採用する必要のある単位（GameObject / PrefabInstance などの id）。 */
  readonly units: readonly string[];
  /** 自分側と相手側で違うノードだけ。どの単位に属し、自動でどちらに決まったか。 */
  readonly entries: readonly UnityConflictEntryDto[];
}

export interface UnityConflictEntryDto {
  readonly id: string;
  /** 属する単位。`units` に入っていれば、採用側は利用者の選択で決まる。 */
  readonly unit: string;
  /** 片側だけが変えたので自動で決まった側。衝突（両側が変えた）なら null。 */
  readonly auto: 'ours' | 'theirs' | null;
}

export type UnityConflictSideDto = ConflictSide;

/** GameObject 単位の解消の書き出し（画面の「適用」）。本文は送らない（main が index の段から組み立てる）。 */
export interface UnityResolveRequestDto {
  readonly path: string;
  readonly token: string;
  readonly choices: readonly { readonly unit: string; readonly side: UnityConflictSideDto }[];
}

export interface UnityResolveResultDto {
  readonly revs: RevisionsDto;
}

export type UnityRowStateDto = 'same' | 'changed' | 'added' | 'removed';

/** プロパティ表の 1 行（要件 8）。 */
export interface UnityRowDto {
  /** 「変数」列。`m_LocalPosition.x` のような道筋。 */
  readonly key: string;
  readonly before: string | null;
  readonly after: string | null;
  readonly state: UnityRowStateDto;
  /**
   * 「1 パラメータだけステージ」で送る座標。**null ならボタンを出さない。**
   *
   * 座標の計算を main 側で済ませておくことで、renderer は既存の
   * `stageHunks` / `unstageHunks` にそのまま流すだけで済む。
   * パッチ本体は依然として renderer を通らない（決定「やらないこと」）。
   */
  readonly selection: readonly HunkSelectionDto[] | null;
  /**
   * その 1 行を押すと**一緒に入ってしまう**他の変更行の数。
   *
   * git が扱えるのは行までなので、`{x: 2.5, y: 3, z: 1}` の x と y が両方
   * 変わっていたら片方だけは入れられない。押す前に分かるようボタンの説明に添える。
   */
  readonly alsoStages: number;
}

/** guid の索引を作った結果（要件 11）。 */
export interface UnityScriptIndexDto {
  /** 名前を引けるようになった guid の数。 */
  readonly resolved: number;
}

export interface UnityNodeDetailDto {
  readonly nodeId: string;
  readonly rows: readonly UnityRowDto[];
  /** 「コンポーネントをステージ」で送る座標。null ならボタンを出さない。 */
  readonly selection: readonly HunkSelectionDto[] | null;
}

// ---------------------------------------------------------------- Excel 差分（決定 33）

/*
 * 比較は常に HEAD ↔ 作業ツリー（ステージ済み／未ステージを区別しない）。
 *
 * 数値の並びは**型付き配列ではなく number[] で送る。** contextBridge を型付き配列が通るかを
 * 実機で確かめていないので、確実に通る形にしてある（上限の範囲では複写の重さは問題にならない）。
 */

/** 側ごとの状態。ok 以外は画面で案内に写す。 */
export type ExcelSideStateDto =
  | 'ok'
  | 'absent'
  | 'lfs-pointer'
  | 'lfs-failed'
  /** HEAD 側を取り出せない（タイムアウトなど LFS 以外の失敗）。detail に原文。 */
  | 'unavailable'
  | 'encrypted-or-legacy'
  | 'not-spreadsheet'
  | 'not-zip'
  | 'broken'
  | 'too-large'
  | 'locked'
  | 'empty';

export interface ExcelFileEntryDto extends FileEntryDto {
  /** 中身を開けるか（`.xls` / `.xlsb` は false で、案内だけを出す）。 */
  readonly openable: boolean;
}

export interface ExcelFileListDto {
  readonly entries: readonly ExcelFileEntryDto[];
  readonly truncated: boolean;
}

export interface ExcelSideDto {
  readonly state: ExcelSideStateDto;
  readonly bytes: number;
  /** git の stderr など、案内に添える原文。 */
  readonly detail: string | null;
}

export type ExcelSheetMarkDto = 'same' | 'changed' | 'added' | 'removed';
export type ExcelSheetProblemDto = 'too-large' | 'broken' | 'missing-part' | 'unsupported';

export interface ExcelSheetSummaryDto {
  /** シートの鍵（比較の中での添字）。 */
  readonly index: number;
  readonly oldName: string | null;
  readonly newName: string | null;
  readonly mark: ExcelSheetMarkDto;
  readonly renamed: boolean;
  readonly kind: 'worksheet' | 'chartsheet' | 'other';
  /** どちらかの側で非表示のシート。 */
  readonly hidden: boolean;
  readonly oldProblem: ExcelSheetProblemDto | null;
  readonly newProblem: ExcelSheetProblemDto | null;
  readonly changedRows: number;
  readonly addedRows: number;
  readonly removedRows: number;
  readonly changedCells: number;
  /** 行の対応付けが予算を超え、位置で対にした区間がある。 */
  readonly positional: boolean;
  /** 列の上限より右を読んでいない。 */
  readonly columnsTruncated: boolean;
  /** 未マージでセル単位に採れるとき（決定 34）だけ: このシートの決めるべき所と、相手側を採れない所。 */
  readonly conflict?: ExcelSheetConflictDto | null;
}

/**
 * 相手側を採れない理由（docs/07-xlsx-cell-merge.md 3.2）。
 * sheet-structure = 片側にしか無いシート / array-formula = 配列数式 / table-header = テーブルの見出し /
 * unsafe-part = 行のずらし方が分からない部品（ピボット等）を持つシートの行の挿入・削除
 */
export type ExcelBlockReasonDto = 'sheet-structure' | 'array-formula' | 'table-header' | 'unsafe-part';

export interface ExcelSheetConflictDto {
  /** 両側にある行で値が違うセル（揃えた行, 列 の組の平らな並び）。 */
  readonly cells: readonly number[];
  /** 片側にしか無い揃えた行（行全体で決める）。 */
  readonly rows: readonly number[];
  /** 相手側を採れない所。col が -1 なら行全体。 */
  readonly blocked: readonly { readonly row: number; readonly col: number; readonly reason: ExcelBlockReasonDto }[];
  /**
   * 両方を採用（相手側の行の挿入になる）を採れないシートなら、その理由（docs/07 7.2）。省略・null は採れる。
   * 形は @feathertree/domain の ConflictTargets と同じ（renderer はそのまま渡す）。
   */
  readonly bothBlocked?: ExcelBlockReasonDto | null;
}

export interface ExcelViewDto {
  /** 以降の getSheet / getRows / getCell に添える。キャッシュが作り直されていれば diff-stale になる。 */
  readonly token: string;
  readonly path: string;
  /** 変更前（HEAD か親コミット）を読んだパス（リネームなら元のパス）。 */
  readonly headPath: string;
  /** 未マージのときは old = 自分側（ours）、new = 相手側（theirs）。決定 34。 */
  readonly old: ExcelSideDto;
  readonly new: ExcelSideDto;
  readonly sheets: readonly ExcelSheetSummaryDto[];
  /** マクロが変わったか。どちらにもマクロが無ければ null。 */
  readonly vbaChanged: boolean | null;
  /** 未マージのときだけ。無ければ通常の HEAD ↔ 作業ツリーの比較。 */
  readonly conflict?: ExcelConflictDto | null;
}

/**
 * 未マージのファイルの比較の様子（決定 34）。
 *
 *  - source `markers` … CSV の作業ツリーのマーカーを解いて両側を作った。違いは衝突した所だけ
 *  - source `stages`  … index の段（:2: / :3:）を読んだ。ブックならセル・行・列単位でも採れる（docs/07）
 */
export interface ExcelConflictDto {
  readonly source: 'markers' | 'stages';
  readonly cellResolvable: boolean;
  /**
   * 比較の出どころの指紋（markers は作業ツリー、stages は作業ツリーと両側の段）。
   * パス・source とこれが同じ間だけ、renderer は選んだ採り方を持ち越す。
   */
  readonly fingerprint: string;
}

export type ExcelConflictSideDto = ConflictSide;

/** 両方を採用するときの並び（git の ours → theirs / theirs → ours）。docs/07 7.2。 */
export type ExcelBothOrderDto = 'ours-theirs' | 'theirs-ours';

/**
 * セル・行・列単位の採り方。sheet はシートの添字（ExcelSheetSummaryDto.index）、行・列は揃えた座標。
 * 優先順位はセル > 行 > 列 > 残りすべて（rest はブック全体）。
 */
export interface ExcelCellChoicesDto {
  readonly cells: readonly { readonly sheet: number; readonly row: number; readonly col: number; readonly side: ExcelConflictSideDto }[];
  /** 行の指定（片側にしか無い行を入れるか、両側にある行のどちらを採るか）。両方の採用は hunks で。 */
  readonly rows: readonly { readonly sheet: number; readonly row: number; readonly side: ExcelConflictSideDto }[];
  readonly cols: readonly { readonly sheet: number; readonly col: number; readonly side: ExcelConflictSideDto }[];
  readonly rest: ExcelConflictSideDto | null;
  /**
   * 利用者が打った値（docs/07 7.1）。両側にある行の値の違うセルにだけ効き、セルの指定より強い。
   * 数値として読めれば数値、それ以外は文字列（先頭の ' は外す）。数式は扱わない。
   */
  readonly edits?: readonly { readonly sheet: number; readonly row: number; readonly col: number; readonly value: string }[];
  /**
   * 続いた行の範囲 [row, end) で両方を採用する（docs/07 7.2）。範囲はブロック（違いのある行が続く区間）の中に切り詰める。
   */
  readonly hunks?: readonly { readonly sheet: number; readonly row: number; readonly end: number; readonly order: ExcelBothOrderDto }[];
}

/**
 * 採用の要求（決定 34）。送るのは座標と側だけで、本文は main が読み直したものから作る。
 * token は表示中の比較のもの（古ければ diff-stale）。
 */
export interface ExcelResolveRequestDto {
  readonly path: string;
  readonly token: string;
  readonly resolution:
    | { readonly kind: 'file'; readonly side: ExcelConflictSideDto }
    | { readonly kind: 'cells'; readonly choices: ExcelCellChoicesDto };
}

export interface ExcelResolveResultDto {
  readonly revs: RevisionsDto;
}

/** 罫線 1 辺（決定 33 の M2）。style は SpreadsheetML の線の種類（thin / medium / dashed …）。 */
export interface ExcelBorderDto {
  readonly style: string;
  /** #rrggbb。既定（自動）なら null。 */
  readonly color: string | null;
}

/**
 * セルの書式（決定 33 の M2）。`cellXfs` の 1 件を解決したもの。
 * **色は必ず #rrggbb か null**（excel 層で形を検証済み。renderer でも CSS に流す前にもう一度確かめる）。
 * フォント名は送らない（CSS に流す値を増やさない）。
 */
export interface ExcelCellStyleDto {
  readonly bold: boolean;
  readonly italic: boolean;
  readonly underline: boolean;
  readonly strike: boolean;
  readonly color: string | null;
  readonly sizePt: number | null;
  readonly fill: string | null;
  readonly borderTop: ExcelBorderDto | null;
  readonly borderRight: ExcelBorderDto | null;
  readonly borderBottom: ExcelBorderDto | null;
  readonly borderLeft: ExcelBorderDto | null;
  readonly horizontal: string | null;
  readonly vertical: string | null;
  readonly wrap: boolean;
  readonly indent: number;
}

/** 揃えた行の状態。0 = 同じ / 1 = 変更 / 2 = 追加 / 3 = 削除。 */
export type ExcelRowStateDto = 0 | 1 | 2 | 3;

/**
 * シート 1 枚の幾何のうち、側ごとに違うもの（決定 33）。グリッドは「どちらの側か」を 1 つ受け取って
 * `layout[side]` を読む（側ごとの値を `oldX` / `newX` の組で持たない）。
 */
export interface ExcelSheetSideLayoutDto {
  /** 揃えた行ごとの、その側のシートの行番号（0 始まり。無い側は -1）。 */
  readonly row: readonly number[];
  /** 結合セル（揃えた座標）。r1, c1, r2, c2 の 4 つ組の並び。 */
  readonly merges: readonly number[];
  /** 書式の表（cellXfs の添字で引く。M2）。書式の部品が無いブックは空。 */
  readonly styles: readonly ExcelCellStyleDto[];
  /** 既定のフォントの大きさ（pt）。 */
  readonly defaultFontPt: number;
  /** 揃えた行ごとの、その側の行の書式（無ければ -1）。セルの無い位置に効く。 */
  readonly rowStyle: readonly number[];
  /** 列ごとの、その側の列の書式（無ければ -1）。行の書式もセルも無い位置に効く。 */
  readonly colStyle: readonly number[];
}

/**
 * シート 1 枚の幾何（決定 33）。**行の高さ・列の幅は新旧で同一**なので、左右のグリッドはこれ 1 つで描く。
 * 行の添字はすべて「揃えた行」の添字。
 *
 * 非表示の印（rowHidden / colHidden）は側ごとに分けずビットで持つ。隠すか・印を付けるかは
 * 「両側で非表示か」「どちらかで非表示か」と両側を合わせて決めるため（renderer の lib/excelGrid.ts）。
 */
export interface ExcelSheetLayoutDto {
  readonly token: string;
  readonly sheet: number;
  readonly rowCount: number;
  readonly rowState: readonly number[];
  readonly rowHeight: readonly number[];
  /** bit0 = 旧側で非表示、bit1 = 新側で非表示。 */
  readonly rowHidden: readonly number[];
  readonly colCount: number;
  readonly colWidth: readonly number[];
  readonly colHidden: readonly number[];
  /** 状態が同じでない揃えた行（前後の変更への移動用）。 */
  readonly changedRows: readonly number[];
  readonly frozen: { readonly rows: number; readonly cols: number } | null;
  /** 未マージのときは old = 自分側（ours）、new = 相手側（theirs）。決定 34。 */
  readonly old: ExcelSheetSideLayoutDto;
  readonly new: ExcelSheetSideLayoutDto;
}

export interface ExcelRowSideDto {
  /** その側のシートの行番号（0 始まり）。 */
  readonly row: number;
  readonly cols: readonly number[];
  readonly text: readonly string[];
  /** 値の大分類（0 空 / 1 数値 / 2 文字 / 3 真偽 / 4 エラー / 5 日時）。数値は右寄せにする。 */
  readonly kind: readonly number[];
  readonly style: readonly number[];
}

export interface ExcelRowDto {
  readonly old: ExcelRowSideDto | null;
  readonly new: ExcelRowSideDto | null;
  readonly changedCols: readonly number[];
}

export interface ExcelRowPageDto {
  readonly token: string;
  readonly sheet: number;
  readonly start: number;
  readonly rows: readonly ExcelRowDto[];
}

export interface ExcelCellSideDto {
  readonly address: string;
  /** 丸めない値（数値は 15 桁のまま）。 */
  readonly raw: string;
  readonly display: string;
  readonly kind: number;
  /** 数式（先頭の = なし）。 */
  readonly formula: string | null;
}

export interface ExcelCellDetailDto {
  readonly row: number;
  readonly col: number;
  readonly old: ExcelCellSideDto | null;
  readonly new: ExcelCellSideDto | null;
  readonly changed: boolean;
}

export type ExcelRowDiffKindDto = 'same' | 'changed' | 'added' | 'removed';

export interface ExcelRowDiffRowDto {
  readonly kind: ExcelRowDiffKindDto;
  readonly oldRow: number;
  readonly newRow: number;
  readonly old: readonly string[] | null;
  readonly new: readonly string[] | null;
  /** 値が違う列（hunk の columns の添字）。 */
  readonly changed: readonly number[];
}

export interface ExcelRowDiffHunkDto {
  /** 0 始まりの列番号。 */
  readonly columns: readonly number[];
  readonly rows: readonly ExcelRowDiffRowDto[];
}

export interface ExcelRowDiffSheetDto {
  readonly index: number;
  readonly oldName: string | null;
  readonly newName: string | null;
  readonly mark: ExcelSheetMarkDto;
  readonly renamed: boolean;
  readonly positional: boolean;
  readonly hunks: readonly ExcelRowDiffHunkDto[];
}

/** 差分モードの行単位比較（決定 33 の C 案）。読むだけで、ステージの口は持たない。 */
export interface ExcelRowDiffDto {
  readonly token: string;
  readonly path: string;
  readonly old: ExcelSideDto;
  readonly new: ExcelSideDto;
  readonly sheets: readonly ExcelRowDiffSheetDto[];
  /** 行の上限で打ち切った。 */
  readonly truncated: boolean;
  readonly vbaChanged: boolean | null;
}

export interface CommitSummaryDto {
  readonly oid: string;
  readonly shortOid: string;
  /** 親の oid。先頭が第一親。2 つ以上ならマージコミット。グラフのレーン計算に使う。 */
  readonly parents: readonly string[];
  readonly authorName: string;
  readonly authorEmail: string;
  readonly authoredAt: string;
  readonly committerName: string;
  readonly committerEmail: string;
  readonly committedAt: string;
  readonly subject: string;
  /** 件名を除いた本文。一覧取得（#20）でまとめて取る（コミットを選ぶたびに git を増やさないため）。 */
  readonly body: string;
}

/** コミットの中で変わったファイル 1 件（対応表 #21）。 */
export interface CommitFileChangeDto {
  /** git の生の状態文字（'M' / 'A' / 'D' / 'R100' など）。 */
  readonly status: string;
  readonly path: string;
  /** R / C のときの元パス。それ以外は null。 */
  readonly origPath: string | null;
}

/* ------------------------------------------------ stash（決定 31 / 対応表 #27〜#31、#45、#46） */

/**
 * stash スタックの 1 件。
 *
 * **識別子を 2 つ持つ**のは git の都合そのもの: `pop` / `drop` は `stash@{n}` しか
 * 受け付けず（生の oid は `is not a stash reference`）、その n は pop / drop のたびに
 * ずれる。読み取り（#45 / #46）は oid で行うので番号のずれに巻き込まれない。
 */
export interface StashEntryDto {
  /** `stash@{n}` の n。新しいものが 0。 */
  readonly index: number;
  /** `stash@{n}` そのもの。表示にも使う。 */
  readonly ref: string;
  readonly oid: string;
  readonly shortOid: string;
  /** ISO 8601。 */
  readonly authoredAt: string;
  /** reflog の件名（`On main: 退避のメモ`）。 */
  readonly message: string;
}

/**
 * どの stash か。**oid は「一覧に出していたものと同じか」の指紋**。
 *
 * hunk 適用の `HunkSelectionDto` と同じ思想だが、こちらは外すと**不可逆**
 * （別の stash を drop する）なので、main は打つ直前に #28 を取り直して照合する。
 */
export interface StashRefDto {
  readonly index: number;
  readonly oid: string;
}

/**
 * stash を動かす操作の結果。**取り直した一覧をそのまま載せる**
 * （どの操作でも一覧は必ず変わりうるので、載せないと必ず 2 回目の IPC が要る）。
 */
export interface StashResultDto {
  readonly revs: RevisionsDto;
  readonly stashes: readonly StashEntryDto[];
}

export interface StashApplyRequest {
  readonly stash: StashRefDto;
  /** 真なら `stash pop`（展開して消す）、偽なら `stash apply`（展開して残す）。 */
  readonly drop: boolean;
}

export interface BranchDto {
  readonly refName: string;
  readonly shortName: string;
  readonly isRemote: boolean;
  readonly isHead: boolean;
  readonly oid: string;
  readonly upstream: string | null;
  readonly ahead: number;
  readonly behind: number;
  readonly gone: boolean;
  readonly committedAt: string;
  readonly subject: string;
}

/**
 * ブランチの切替の結果。リモートにだけあるブランチへ切り替えたとき（ローカルの追跡ブランチが新しくできる）は、
 * ブランチ一覧（対応表 #3）も取り直すので `revs.branches` が進む。renderer は世代を見て読み直す。
 */
export interface BranchSwitchResultDto {
  readonly revs: RevisionsDto;
}

export interface BranchCreateRequest {
  readonly name: string;
  readonly startPoint: string;
}

export interface BranchCreateResultDto {
  readonly revs: RevisionsDto;
}

export interface BranchMergeResultDto {
  readonly revs: RevisionsDto;
}

export interface BranchDeleteResultDto {
  readonly revs: RevisionsDto;
}

/** リモート操作（対応表 #22〜#25）の結果。マージと同じく世代だけを返す。 */
export interface RemoteResultDto {
  readonly revs: RevisionsDto;
}

export interface PushRequest {
  readonly remote: string;
  readonly branch: string;
  /** 真なら --set-upstream（対応表 #25）。上流がまだ無いブランチに使う。 */
  readonly setUpstream: boolean;
}

/**
 * クローンの方法（決定 9）。
 * shallow は `--depth 1`、large は shallow → LFS 一括取得 → refspec 設定 → unshallow の自動実行（対応表 #37〜#41）。
 */
export type CloneMode = 'normal' | 'shallow' | 'large';

/**
 * クローン（対応表 #37）の入力。
 * main は parentDir が存在するディレクトリであること、name が 1 階層のフォルダ名であること、
 * url が `-` で始まらないことを検証してから git に渡す。
 */
export interface CloneRequest {
  readonly url: string;
  /** 保存先の親フォルダ（絶対パス）。 */
  readonly parentDir: string;
  /** 作成するフォルダ名。区切り文字を含まない。 */
  readonly name: string;
  readonly mode: CloneMode;
  /**
   * このクローンに使う SSH 秘密鍵の絶対パス（決定 9 の追記）。null なら使わない
   * （ssh-agent / ~/.ssh/config に任せる）。鍵はリポジトリごとに持つ（決定 13）が、
   * クローンの時点ではまだリポジトリが無いのでここで受け取り、
   * 成功したらそのリポジトリの設定として保存する。
   */
  readonly sshKeyPath?: string | null;
}

export type CloneStageState = 'pending' | 'running' | 'done' | 'skipped' | 'failed' | 'cancelled';

/**
 * クローンの進捗の 1 段階（1 行）。段階表は始まる前にすべて並ぶ。
 * 行の解析は main（core）で済ませてあり、renderer は git の出力形式を知らない。
 */
export interface CloneStageDto {
  readonly id: string;
  /** 日本語の段階名。 */
  readonly label: string;
  /** git の原文名（Receiving objects 等）。 */
  readonly source: string;
  /** 見出しのまとまり。 */
  readonly group: 'clone' | 'lfs' | 'config' | 'unshallow';
  readonly step: string;
  readonly state: CloneStageState;
  /** 0〜100。件数だけの段階や未開始は null。 */
  readonly percent: number | null;
  readonly current: number | null;
  readonly total: number | null;
  /** 転送量と速度（`1.20 MiB | 2.00 MiB/s`）。 */
  readonly detail: string | null;
  /** epoch ms。 */
  readonly startedAt: number | null;
  readonly endedAt: number | null;
}

/** 失敗時のヒントや警告（docs/02-git-command-map.md「クローン失敗時のヒント」）。 */
export interface CloneHintDto {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  /** 利用者がターミナルで打つコマンド。アプリは実行しない。 */
  readonly commands: readonly string[];
}

/**
 * クローンの結果。git の失敗・中止も IPC のエラーにせず、これで返す（ダイアログにヒントを出すため）。
 *  - succeeded: 全手順が済んだ（警告のヒントはありうる）
 *  - partial: クローンはできたが、途中の手順が失敗・中止した（session は立っている）
 *  - failed: クローンできなかった（session は null）
 */
export interface CloneOutcomeDto {
  readonly result: 'succeeded' | 'partial' | 'failed';
  readonly cancelled: boolean;
  readonly session: SessionDto | null;
  /** クローン先のフォルダ。 */
  readonly target: string;
  readonly stages: readonly CloneStageDto[];
  readonly hints: readonly CloneHintDto[];
  /** クローンしたフォルダで後から打つコマンド（シャローの推奨・大規模の残り手順）。 */
  readonly followUps: readonly string[];
  /** コピー用の生ログ。 */
  readonly log: string;
}

// ---------------------------------------------------------------- 診断と通知

export interface CommandLogEntryDto {
  readonly seq: number;
  readonly at: string;
  readonly cwd: string;
  /** 実際に渡した引数そのもの（前置オプションを含む。URL の資格情報だけは伏せてある）。 */
  readonly args: readonly string[];
  /** 短い見出し（`['stash', 'push']` など）。git ではない作業の記録には無い（args が見出しを兼ねる）。 */
  readonly label?: readonly string[];
  readonly exitCode: number;
  /**
   * 終了コードは 0 でないが、失敗ではない（設定の「一致なし」、その版に無い blob など）。
   * 真のものは失敗として見せない。
   */
  readonly benign?: boolean;
  readonly elapsedMs: number;
  readonly stderr?: string;
  /** どのタブの実行か。タブに属さない実行（セッションが立つ前のクローン）は null。 */
  readonly sessionId: string | null;
}

/**
 * セッションの断面の世代が進んだ（操作・更新 1 つにつき 1 回）。
 * renderer の呼び出しの結果としても同じ世代が返るので、2 度受け取っても同じ世代なら何もしなくてよい。
 */
export interface SessionChangedEvent {
  readonly sessionId: string;
  readonly revs: RevisionsDto;
  /** この通知で世代が進んだ断面。 */
  readonly changed: readonly SliceNameDto[];
}

/** クローンの進捗。段階表のスナップショットを丸ごと送る（main で 200ms に間引く）。 */
export interface CloneProgressEvent {
  readonly opId: string;
  readonly stages: readonly CloneStageDto[];
}

/**
 * git の実行が始まった／終わった（決定 26）。コマンドバーに出す。
 * コマンドログ（CommandLogEntryDto）は終わったものしか持たないので、こちらが実行中を担う。
 */
export interface CommandStartEvent {
  readonly sessionId: string;
  /** 開始と終了を突き合わせる識別子。 */
  readonly opId: string;
  /** コマンドログと同じ短い見出し（実際の引数ではない）。 */
  readonly args: readonly string[];
  /** git の実行なら読み取りか書き込みか。git ではない作業（作業ツリーの直接読み書き）では無い。 */
  readonly kind?: 'read' | 'write';
  /**
   * タブの読み込み帯の扱い。`view` は選択やスクロールに伴う読み取り（帯を出さない）、`state` はそれ以外。
   * git の実行なら記述子のもの、git ではない作業（作業ツリーの直接読み書き）なら読むだけかどうかで決まる。
   */
  readonly activity?: 'view' | 'state';
}

export interface CommandEndEvent {
  readonly opId: string;
}

/** ウィンドウ復帰時、refocusUpdateMode が 'modal' のときに送る「更新しますか」通知。 */
export interface FocusRefreshPromptEvent {
  readonly sessionId: string;
}

// ---------------------------------------------------------------- 更新通知（決定 29）

/**
 * 確認の結果。
 *  - unknown: まだ 1 度も確認していない（起動直後、自動確認がまだ届いていない等）
 *  - up-to-date: 確認できて、新版は無かった（dismissed で隠した場合も含む）
 *  - new-version: 新版がある（version に 'x.y.z'）
 *  - failed: 確認できなかった（非 200・JSON 不正・タイムアウト・オフライン等）
 */
export type UpdateOutcomeDto = 'unknown' | 'up-to-date' | 'new-version' | 'failed';

export interface UpdateStateDto {
  readonly outcome: UpdateOutcomeDto;
  /** outcome が 'new-version' のときだけ値を持つ。 */
  readonly version: string | null;
}

/** 起動時の自動確認で新版が見つかったときの通知。renderer 準備前に届いた分は updateGetState で取り直す。 */
export interface UpdateAvailableEvent {
  readonly version: string;
}

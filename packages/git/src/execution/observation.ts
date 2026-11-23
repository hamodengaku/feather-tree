/**
 * git の実行を外から見るための型（docs/08-refactor-plan.md 4.8）。
 *
 * **観測点は spawn の 1 か所だけ**（spawnGit.ts）。そこから、実際に渡した引数・開始と終了・
 * 終了コードを通知する。以前は呼び出し側が手書きの見出しを添えて記録していたので、
 * 記録と実際の引数が食い違い、記録に載らない実行（コミット後の rev-parse など）があった。
 */

/** 読み取りは index のロックを取らない前置（`--no-optional-locks`）を付ける。 */
export type GitCommandKind = 'read' | 'write';

/**
 * タブの読み込み帯の扱い。
 *   - `view`  … 選択やスクロールに伴う読み取り（diff・履歴・blob）。タブに出ている状態は変わらない
 *   - `state` … それ以外（状態の取り直し・書き込み・通信）。「このタブの表示はまもなく変わる」
 */
export type GitActivity = 'view' | 'state';

/** 実行 1 回ぶんに付いて回る、記述子由来の情報。 */
export interface GitCommandMeta {
  /** 対応表の番号（複数の行を持つ記述子では先頭の行）。 */
  readonly id: number;
  readonly kind: GitCommandKind;
  readonly activity: GitActivity;
  /** 実行中の表示と実行ログの見出しに使う短い名前（`['stash', 'push']` など）。 */
  readonly label: readonly string[];
}

/** プロセスがどう終わったか。 */
export type GitRunOutcome =
  /** 終了コードを返して終わった（0 とは限らない）。 */
  | 'exited'
  /** 利用者の中止（AbortSignal）。 */
  | 'cancelled'
  /** タイムアウトで打ち切った。 */
  | 'timeout'
  /** 起動できなかった（git が無い・作業フォルダが無い）。 */
  | 'spawn-failed';

interface GitRunBase {
  /** 開始と終了を突き合わせる番号。プロセスの中で一意。 */
  readonly runId: number;
  /** 記述子から来た情報。記述子を通さない実行（テストが直接組んだもの）では null。 */
  readonly meta: GitCommandMeta | null;
  readonly cwd: string;
  /** git に渡した引数そのもの（前置オプションを含む）。 */
  readonly args: readonly string[];
}

export type GitRunEvent =
  | (GitRunBase & { readonly type: 'start' })
  | (GitRunBase & {
      readonly type: 'end';
      readonly outcome: GitRunOutcome;
      /** 終了コード。`exited` 以外では -1。 */
      readonly exitCode: number;
      /**
       * 終了コードは 0 でないが、失敗ではない（記述子の `benign`。「一致なし」「その版に無い」など）。
       * 記録する側は、これを失敗として見せない。
       */
      readonly benign: boolean;
      readonly elapsedMs: number;
      readonly stderr: string;
      /**
       * 失敗したときの stdout の先頭（テキストのときだけ）。成功した実行・失敗ではない実行では空。
       * 失敗の理由が stdout にしか出ないコマンド（`merge` / `pull` の競合）のためのもの。
       */
      readonly stdout: string;
    });

/** 観測の口。**投げても git の実行には影響しない**（spawnGit が握りつぶす）。 */
export type GitObserver = (event: GitRunEvent) => void;

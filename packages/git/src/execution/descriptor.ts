import type { GitContext } from '../commands/context.js';
import { READ_PREFIX, WRITE_PREFIX } from './gitEnvironment.js';
import type { GitActivity, GitCommandKind } from './observation.js';
import {
  DIFF_TIMEOUT_MS,
  REF_LIST_TIMEOUT_MS,
  REV_PARSE_TIMEOUT_MS,
  STATUS_TIMEOUT_MS,
  type GitCommand,
} from './spawnGit.js';

/**
 * git コマンドの記述子（docs/08-refactor-plan.md 4.8）。
 *
 * **このアプリが打つ git は、すべてここの記述子から組み立てる。** 記述子は
 *   - 対応表の行（番号・利用者の操作・コマンドの表記・確認の要否）
 *   - 読み取りか書き込みか（前置オプションが決まる）
 *   - タイムアウトの区分
 *   - 引数の組み立て
 * を 1 か所に持つ。`docs/02-git-command-map.md` の対応表はここから生成するので、
 * 「表に無い git 呼び出し」は書けない（記述子を足せば、表にも行が増える）。
 *
 * 以前は、前置オプション・タイムアウト・エラーの見出しを呼び出しごとに手で選んでおり、
 * 表とコードは人が見比べて揃えていた。
 */

/**
 * タイムアウトの区分。値は spawnGit.ts の定数。
 *   - `quick`  … リポジトリを読まない一瞬の処理（#1 / #32）
 *   - `status` … #2
 *   - `refs`   … ref や reflog の数で決まるもの（#3 / #4 / #28）
 *   - `diff`   … 1 件ぶんの diff・履歴・blob
 *   - `none`   … 書き込みと通信。人が待つと決めた操作なので時間では切らない
 */
export type TimeoutClass = 'quick' | 'status' | 'refs' | 'diff' | 'none';

const TIMEOUT_MS: Readonly<Record<TimeoutClass, number | undefined>> = {
  quick: REV_PARSE_TIMEOUT_MS,
  status: STATUS_TIMEOUT_MS,
  refs: REF_LIST_TIMEOUT_MS,
  diff: DIFF_TIMEOUT_MS,
  none: undefined,
};

/** 対応表の 1 行。 */
export interface GitMapRow {
  /** 対応表の番号。 */
  readonly id: number;
  /** 利用者の操作。 */
  readonly title: string;
  /** 実行するコマンドの表記（前置オプションを除く）。 */
  readonly command: string;
  /** 確認の欄。確認が要らなければ省く。 */
  readonly confirm?: string;
}

export interface GitCommandSpec<P extends readonly unknown[]> {
  /** 対応表の行。1 つの記述子が複数の行を受け持つことがある（#5 の `add` と `add -u` など）。 */
  readonly rows: readonly [GitMapRow, ...GitMapRow[]];
  readonly kind: GitCommandKind;
  /** 既定は `state`。 */
  readonly activity?: GitActivity;
  readonly timeout: TimeoutClass;
  /** 前置オプションを差し替える（`--version` のように前置を付けられないもの）。既定は kind で決まる。 */
  readonly prefix?: readonly string[];
  /** サブコマンド以降の引数。 */
  readonly args: (...params: P) => readonly string[];
  /** 短い名前。既定は引数の先頭の 1 語。 */
  readonly label?: (...params: P) => readonly string[];
  /**
   * 終了コードが 0 でなくても**失敗ではない**もの（設定の「一致なし」、blob の「その版に無い」、
   * コミットが無いリポジトリの履歴のように、答えの一部であるもの）。
   *
   * 観測の口は実際の終了コードをそのまま記録するので、これが無いと、新規ファイルを選ぶたびに
   * 実行ログへ「失敗」が並ぶ。**呼び出し側が「失敗にしない」と判断する条件と同じ関数を渡すこと**
   * （ここだけ甘いと、本当の失敗が失敗に見えなくなる）。
   */
  readonly benign?: (exit: { readonly code: number; readonly stderr: string }, ...params: P) => boolean;
}

/** コマンド 1 回ぶんの上乗せ。記述子でも文脈でも決まらないものだけ。 */
export interface InvocationOptions {
  /**
   * コマンド固有の環境変数（`GIT_LFS_SKIP_SMUDGE` 等）。**文脈の env より後に合成する**ので、
   * 同じキーならこちらが勝つ。共通の固定値（`buildGitEnv` が最後に被せる）には勝てない。
   */
  readonly env?: Readonly<Record<string, string>>;
}

/** invoke が文脈から読む欄。 */
export type InvocationContext = Pick<GitContext, 'gitPath' | 'cwd' | 'env' | 'observe'>;

export interface GitCommandDescriptor<P extends readonly unknown[]> {
  readonly rows: readonly GitMapRow[];
  readonly kind: GitCommandKind;
  readonly activity: GitActivity;
  readonly timeout: TimeoutClass;
  /**
   * 文脈と引数から、実行できる形を組み立てる。**GitCommand を作る唯一の口。**
   * 文脈は使う欄だけを受ける（一時フォルダを持たない #32 のバージョン確認からも呼べるように）。
   */
  invoke(ctx: InvocationContext, params: P, options?: InvocationOptions): GitCommand;
}

/* eslint-disable-next-line @typescript-eslint/no-explicit-any -- 一覧は個々の引数の型を問わない */
const REGISTRY: GitCommandDescriptor<any>[] = [];

/** 記述子を定義する。定義したものは一覧（`listGitCommands`）に載る。 */
export function gitCommand<P extends readonly unknown[]>(spec: GitCommandSpec<P>): GitCommandDescriptor<P> {
  const activity = spec.activity ?? 'state';
  const prefix = spec.prefix ?? (spec.kind === 'read' ? READ_PREFIX : WRITE_PREFIX);
  const timeoutMs = TIMEOUT_MS[spec.timeout];
  const id = spec.rows[0].id;

  const descriptor: GitCommandDescriptor<P> = {
    rows: spec.rows,
    kind: spec.kind,
    activity,
    timeout: spec.timeout,
    invoke(ctx, params, options = {}) {
      const tail = spec.args(...params);
      const label = spec.label === undefined ? tail.slice(0, 1) : spec.label(...params);
      const env = { ...ctx.env, ...options.env };
      return {
        gitPath: ctx.gitPath,
        cwd: ctx.cwd,
        args: [...prefix, ...tail],
        // 空の env は渡さない（「このコマンドにだけ足す」意味を保つ）
        ...(Object.keys(env).length === 0 ? {} : { env }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        meta: { id, kind: spec.kind, activity, label },
        ...(ctx.observe === undefined ? {} : { observe: ctx.observe }),
        ...(spec.benign === undefined
          ? {}
          : { benignExit: (code: number, stderr: string) => spec.benign?.({ code, stderr }, ...params) === true }),
      };
    },
  };
  REGISTRY.push(descriptor);
  return descriptor;
}

/** 見出しに出す短縮ハッシュ。40 文字を並べても読めない（実行ログ・実行中の表示）。 */
export function shortOid(oid: string): string {
  return oid.slice(0, 7);
}

/** 定義済みの記述子の行を、番号順に並べる（対応表の生成と、重複の検査に使う）。 */
export function listGitMapRows(): (GitMapRow & { readonly kind: GitCommandKind; readonly timeout: TimeoutClass })[] {
  const rows = REGISTRY.flatMap((d) => d.rows.map((row) => ({ ...row, kind: d.kind, timeout: d.timeout })));
  return rows.sort((a, b) => a.id - b.id);
}

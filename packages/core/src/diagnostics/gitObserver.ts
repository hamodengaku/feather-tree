import type { CommandLog } from '@feathertree/base-core';
import type { GitObserver, GitRunEvent } from '@feathertree/git';
import { redactUrl } from '../policy/redactUrl.js';

/*
 * git の実行を実行ログへ記録する観測の口（docs/08-refactor-plan.md 4.8）。
 *
 * 観測点は git 層の spawn の 1 か所だけ（spawnGit.ts）。ここはその通知を受けて
 *   - 開始の通知（コマンドバーの「実行中」）
 *   - 終了の記録（実行ログ）と終了の通知
 * を行う。セッションの文脈（RepositorySession.context）とクローン（cloneRunner.ts）が同じものを使う。
 *
 * 以前は呼び出し側が `track()` に手書きの見出しを渡して記録していたので、記録と実際の引数が
 * 食い違い、記録に載らない実行（コミット後の rev-parse など）があった。
 */

/** 終了の 1 件（実行ログに載せた形）。 */
export interface ObservedEnd {
  readonly runId: number;
  readonly cwd: string;
  /** 伏せた後の実際の引数。 */
  readonly args: readonly string[];
  /** 伏せた後の見出し。 */
  readonly label: readonly string[];
  readonly exitCode: number;
  readonly elapsedMs: number;
  /** 伏せて前後の空白を落とした stderr（空なら空文字）。 */
  readonly stderr: string;
  readonly outcome: Extract<GitRunEvent, { type: 'end' }>['outcome'];
}

export interface GitObserverOptions {
  readonly commandLog: CommandLog;
  /** 実行ログのまとまり（タブのセッション id）。無ければどのまとまりにも属さない（クローン）。 */
  readonly scope?: string;
  /**
   * 成功しても stderr を実行ログに残す。クローンは進捗と警告を後から読めるよう残してきた
   * （セッションの実行は失敗のときだけ残す）。
   */
  readonly stderrOnSuccess?: boolean;
  /** 利用者の中止のとき、stderr の代わりに残す文（クローンは「（利用者が中止）」）。 */
  readonly cancelledNote?: string;
  readonly onStart?: (event: Extract<GitRunEvent, { type: 'start' }>, label: readonly string[]) => void;
  /** 実行ログへ記録した後に呼ぶ。 */
  readonly onEnd?: (end: ObservedEnd) => void;
}

/**
 * 実行ログに残す、失敗の理由の文面（伏せた後）。
 *
 * 普通は stderr。**stderr が空のときは stdout の先頭を使う**——`merge` / `pull` の競合は
 * `CONFLICT (content): ...` を stdout にしか書かないので、stderr だけを見ると理由の無い失敗になる。
 * プロセスが終了コードを返さずに終わったとき（起動できない・時間切れ）は、そのことを 1 行で残す。
 */
function reasonOf(event: Extract<GitRunEvent, { type: 'end' }>): string {
  const stderr = redactUrl(event.stderr.trim());
  if (stderr.length > 0) return stderr;
  const stdout = redactUrl(event.stdout.trim());
  if (stdout.length > 0) return stdout;
  if (event.outcome === 'spawn-failed') return '（git を起動できませんでした）';
  if (event.outcome === 'timeout') return '（応答が無いため打ち切りました）';
  return '';
}

/**
 * 観測の口を作る。
 *
 * **URL の資格情報はここで伏せる**（引数・見出し・stderr のすべて）。利用者が資格情報入りの URL
 * （`https://user:TOKEN@host/...`）を remote に設定していれば、clone の引数にも fetch / push の stderr にも
 * 平文で現れる（診断 §11）。redactUrl は冪等なので、すでに伏せた文字列を渡しても壊れない。
 * 実際に git へ渡す引数はこの関数を経由しないので影響しない。
 */
export function createGitObserver(options: GitObserverOptions): GitObserver {
  return (event) => {
    const label = (event.meta?.label ?? event.args).map(redactUrl);
    if (event.type === 'start') {
      options.onStart?.(event, label);
      return;
    }

    const args = event.args.map(redactUrl);
    // 0 でない終了コードでも、答えの一部であるもの（「一致なし」「その版に無い」）は失敗として見せない
    const failed = event.outcome !== 'exited' || (event.exitCode !== 0 && !event.benign);
    const stderr =
      event.outcome === 'cancelled' && options.cancelledNote !== undefined
        ? options.cancelledNote
        : reasonOf(event);
    const keepStderr = stderr.length > 0 && (failed || options.stderrOnSuccess === true);

    options.commandLog.add({
      cwd: event.cwd,
      args,
      ...(event.meta === null ? {} : { label }),
      exitCode: event.exitCode,
      ...(event.benign ? { benign: true } : {}),
      elapsedMs: event.elapsedMs,
      ...(keepStderr ? { stderr } : {}),
      ...(options.scope === undefined ? {} : { scope: options.scope }),
    });
    options.onEnd?.({
      runId: event.runId,
      cwd: event.cwd,
      args,
      label,
      exitCode: event.exitCode,
      elapsedMs: event.elapsedMs,
      stderr,
      outcome: event.outcome,
    });
  };
}

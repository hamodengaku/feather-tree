import { GitCommandError } from './errors.js';
import { runGitText, type GitCommand, type GitExit } from './spawnGit.js';

/**
 * 失敗した実行から GitCommandError を作る。見出しは**記述子の見出し**（実行ログ・実行中の表示と同じ）。
 *
 * 以前は呼び出しごとに手書きの見出しを渡していたので、エラーと実行ログで見出しが食い違うことがあった。
 * `stdout` は失敗の理由が stdout に出るコマンド（merge / pull の競合）だけが渡す（GitCommandError の注記）。
 */
export function commandError(cmd: GitCommand, exit: GitExit, stdout = ''): GitCommandError {
  return new GitCommandError(cmd.meta?.label ?? cmd.args, exit.code, exit.stderr, stdout);
}

/**
 * 実行して、終了コードが 0 でなければ投げる。出力を読まない書き込み系の大半はこれで済む。
 * `withStdout` は失敗の理由が stdout に出るコマンド用（エラーに stdout を載せる）。
 */
export async function runGitChecked(
  cmd: GitCommand,
  signal: AbortSignal | undefined,
  options: { readonly withStdout?: boolean } = {},
): Promise<{ exit: GitExit; stdout: string }> {
  const result = await runGitText(cmd, signal);
  if (result.exit.code !== 0) {
    throw commandError(cmd, result.exit, options.withStdout === true ? result.stdout : '');
  }
  return result;
}

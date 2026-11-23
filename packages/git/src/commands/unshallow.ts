import { commandError, runGitChecked } from '../execution/checked.js';
import { gitCommand } from '../execution/descriptor.js';
import { runGitWithProgress, type GitExit } from '../execution/spawnGit.js';
import type { GitContext } from './context.js';

/*
 * シャロークローンを完全なリポジトリに戻す（対応表 #40 / #41）。今の使い手は大規模クローンだけ。
 * ctx.cwd はリポジトリルート。順番は必ず #40 → #41。
 */

/** `--depth` が暗黙に付けた `--single-branch` を外す値。 */
export const FETCH_ALL_BRANCHES_REFSPEC = '+refs/heads/*:refs/remotes/origin/*';

const SET_FETCH_ALL = gitCommand({
  rows: [
    {
      id: 40,
      title: '全ブランチ取得に戻す（大規模クローン）',
      command: '`config remote.origin.fetch +refs/heads/*:refs/remotes/origin/*`',
    },
  ],
  kind: 'write',
  timeout: 'none',
  args: () => ['config', 'remote.origin.fetch', FETCH_ALL_BRANCHES_REFSPEC],
  label: () => ['config', 'remote.origin.fetch', FETCH_ALL_BRANCHES_REFSPEC],
});

const FETCH_UNSHALLOW = gitCommand({
  rows: [{ id: 41, title: '履歴の全取得（大規模クローン）', command: '`fetch --progress --unshallow origin`' }],
  kind: 'write',
  timeout: 'none',
  args: () => ['fetch', '--progress', '--unshallow', 'origin'],
  label: () => ['fetch', '--unshallow', 'origin'],
});

/**
 * 対応表 #40: `config remote.origin.fetch +refs/heads/*:refs/remotes/origin/*`。
 * これを先にしないと、#41 は既定ブランチ 1 本分の履歴しか取らない。
 */
export async function setFetchAllBranches(ctx: GitContext): Promise<GitExit> {
  const { exit } = await runGitChecked(SET_FETCH_ALL.invoke(ctx, []), ctx.signal);
  return exit;
}

/**
 * 対応表 #41: `fetch --progress --unshallow origin`。
 * 完全なリポジトリに対して打つと git が失敗する。呼び出し側が `.git/shallow` の有無で飛ばす。
 */
export async function fetchUnshallow(ctx: GitContext, onProgress: (line: string) => void): Promise<GitExit> {
  const cmd = FETCH_UNSHALLOW.invoke(ctx, []);
  const exit = await runGitWithProgress(cmd, onProgress, ctx.signal);
  if (exit.code !== 0) throw commandError(cmd, exit);
  return exit;
}

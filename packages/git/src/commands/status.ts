import { commandError } from '../execution/checked.js';
import { gitCommand } from '../execution/descriptor.js';
import { runGitStream } from '../execution/spawnGit.js';
import { StatusParser } from '../parsing/statusPorcelainV2.js';
import type { StatusSnapshot } from '../model/types.js';
import type { GitContext } from './context.js';

export interface StatusOptions {
  /**
   * rename 検出を切る。巨大リポでは status の所要時間に直接効く。
   * 既定値は Phase 10 の実測で決める（docs/02-git-command-map.md rename 検出）。
   */
  readonly noRenames?: boolean;
  /**
   * 既定は 'all'（未追跡を 1 件ずつ列挙する。docs/02-git-command-map.md
   * 「未追跡は 1 件ずつ列挙する」）。アプリはこの既定値だけを使う。'normal' はテスト用に残してある。
   */
  readonly untrackedFiles?: 'no' | 'normal' | 'all';
}

/**
 * 対応表 #2。巨大リポジトリ（決定 10）でも誤爆しない余裕を取った上で、
 * 何かに引っ掛かって返らなくなったときは必ず打ち切る（区分 `status`）。
 */
const STATUS = gitCommand({
  rows: [
    {
      id: 2,
      title: '変更一覧の取得',
      command: '`status --porcelain=v2 -z --branch --untracked-files=all [--no-renames]`',
    },
  ],
  kind: 'read',
  timeout: 'status',
  args: (options: StatusOptions) => [
    'status',
    '--porcelain=v2',
    '-z',
    '--branch',
    `--untracked-files=${options.untrackedFiles ?? 'all'}`,
    ...(options.noRenames === true ? ['--no-renames'] : []),
  ],
});

/**
 * 対応表 #2: 変更一覧の取得。
 *
 * `--branch` を付けることで HEAD 情報と ahead/behind も同時に取れる。
 * このために別コマンドを打たない。
 */
export async function getStatus(ctx: GitContext, options: StatusOptions = {}): Promise<StatusSnapshot> {
  const cmd = STATUS.invoke(ctx, [options]);
  const { exit, result } = await runGitStream(cmd, new StatusParser(), ctx.signal);
  if (exit.code !== 0) throw commandError(cmd, exit);
  return result;
}

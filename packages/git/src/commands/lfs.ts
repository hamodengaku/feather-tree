import { commandError } from '../execution/checked.js';
import { gitCommand } from '../execution/descriptor.js';
import { runGitText, runGitWithProgress, type GitExit } from '../execution/spawnGit.js';
import type { GitContext } from './context.js';

/*
 * Git LFS（対応表 #38 / #39）。今の使い手はクローンだけ。
 *
 * git-lfs は git のサブコマンドとして呼ぶ（`git lfs ...`）。単体の git-lfs.exe を探しに行かない。
 * git が見つけられる git-lfs だけが、チェックアウト時のフィルタとしても働くため。
 */

export interface LfsVersion {
  /** `git-lfs/3.3.0 (...)`。git-lfs が無ければ null。 */
  readonly version: string | null;
  readonly exit: GitExit;
}

const LFS_VERSION = gitCommand({
  rows: [{ id: 38, title: 'Git LFS の有無の確認（クローン時）', command: '`lfs version`' }],
  // 前置オプションは以前のまま（書き込み系のもの）にしてある。読み取りの前置（`--no-optional-locks`）は
  // リポジトリの index を読むコマンドのためのもので、リポジトリを読まない版の確認には意味が無い
  kind: 'write',
  timeout: 'none',
  args: () => ['lfs', 'version'],
  label: () => ['lfs', 'version'],
  // git-lfs が無い（`'lfs' is not a git command`）のは「無い」という答えであって失敗ではない
  benign: () => true,
});

const LFS_PULL = gitCommand({
  rows: [
    {
      id: 39,
      title: 'LFS ファイルの一括取得（大規模クローン）',
      command: '`lfs pull`（環境 `GIT_LFS_FORCE_PROGRESS=1`）',
    },
  ],
  kind: 'write',
  timeout: 'none',
  args: () => ['lfs', 'pull'],
  label: () => ['lfs', 'pull'],
});

/**
 * 対応表 #38: `lfs version`。
 * 終了コードが 0 以外（`'lfs' is not a git command`）なら version は null。例外にはしない。
 * git 自体が無いときの GitNotFoundError はそのまま投げる。
 */
export async function getLfsVersion(ctx: GitContext): Promise<LfsVersion> {
  const { exit, stdout } = await runGitText(LFS_VERSION.invoke(ctx, []), ctx.signal);
  const line = stdout.trim().split(/\r?\n/)[0] ?? '';
  return { version: exit.code === 0 && line.length > 0 ? line : null, exit };
}

/**
 * 対応表 #39: `lfs pull`。ctx.cwd はリポジトリルート。
 *
 * git-lfs は stdout が端末でないと進捗を出さないので `GIT_LFS_FORCE_PROGRESS=1` を付ける。
 * 進捗（Downloading LFS objects: 45% (12/30), 1.2 GB | 5.0 MB/s）は stderr に出る。
 */
export async function lfsPull(ctx: GitContext, onProgress: (line: string) => void): Promise<GitExit> {
  const cmd = LFS_PULL.invoke(ctx, [], { env: { GIT_LFS_FORCE_PROGRESS: '1' } });
  const exit = await runGitWithProgress(cmd, onProgress, ctx.signal);
  if (exit.code !== 0) throw commandError(cmd, exit);
  return exit;
}

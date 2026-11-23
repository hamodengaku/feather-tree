import { runGitChecked } from '../execution/checked.js';
import { gitCommand } from '../execution/descriptor.js';
import { withMessageFile, withPathspecFile } from '../execution/pathspecFile.js';
import type { GitContext } from './context.js';

/** Windows のコマンドライン長制限を避けるため、clean に渡すパスを分割する単位。 */
const CLEAN_CHUNK = 200;

/*
 * ここの記述子はすべて書き込み系（index か作業ツリーを書き換える）。タイムアウトは付けない（区分 `none`）。
 * パスは一時ファイル経由で渡す（`--pathspec-from-file`。clean だけは非対応なので引数で渡す）。
 */

const ADD = gitCommand({
  rows: [
    {
      id: 5,
      title: 'ステージへ追加',
      command: '`add --pathspec-from-file=<tmp> --pathspec-file-nul` / `add -u --pathspec-from-file=<tmp> --pathspec-file-nul`',
    },
  ],
  kind: 'write',
  timeout: 'none',
  args: (file: string, trackedOnly: boolean) => [
    'add',
    ...(trackedOnly ? ['-u'] : []),
    `--pathspec-from-file=${file}`,
    '--pathspec-file-nul',
  ],
  label: (_file: string, trackedOnly: boolean) => ['add', ...(trackedOnly ? ['-u'] : [])],
});

const RESTORE_STAGED = gitCommand({
  rows: [{ id: 6, title: 'ステージから戻す', command: '`restore --staged --pathspec-from-file=<tmp> --pathspec-file-nul`' }],
  kind: 'write',
  timeout: 'none',
  args: (file: string) => ['restore', '--staged', `--pathspec-from-file=${file}`, '--pathspec-file-nul'],
  label: () => ['restore', '--staged'],
});

const RESTORE_WORKTREE = gitCommand({
  rows: [
    {
      id: 7,
      title: '変更を破棄（追跡済み）',
      command: '`restore --worktree --pathspec-from-file=<tmp> --pathspec-file-nul`',
      confirm: '要',
    },
  ],
  kind: 'write',
  timeout: 'none',
  args: (file: string) => ['restore', '--worktree', `--pathspec-from-file=${file}`, '--pathspec-file-nul'],
  label: () => ['restore', '--worktree'],
});

const CLEAN = gitCommand({
  rows: [{ id: 9, title: '未追跡ファイルを削除', command: '`clean -f -d -- <paths>`', confirm: '要' }],
  kind: 'write',
  timeout: 'none',
  args: (paths: readonly string[]) => ['clean', '-f', '-d', '--', ...paths],
  label: () => ['clean', '-f', '-d'],
});

const COMMIT = gitCommand({
  rows: [
    { id: 10, title: 'コミット', command: '`commit --file=<tmp>`' },
    { id: 11, title: 'コミット修正', command: '`commit --amend --file=<tmp>`', confirm: '要（push 済みなら）' },
  ],
  kind: 'write',
  timeout: 'none',
  args: (file: string, amend: boolean) => ['commit', `--file=${file}`, ...(amend ? ['--amend'] : [])],
  label: (_file: string, amend: boolean) => (amend ? ['commit', '--amend'] : ['commit']),
});

/**
 * 対応表 #5: ステージへ追加。
 *
 * `trackedOnly` は `add -u`。**追跡済みのパスは必ずこちらで渡す。**
 * 素の `add <path>` は、追跡済みでも `.gitignore` にかかるパス（後から ignore に足した
 * フォルダの中のファイル等）を明示されると「paths are ignored」で**全体を失敗させる**
 * （2026-09-30 実測。`git add .` では起きないため、ターミナルでは通るのにアプリでは失敗する）。
 * `-u` は索引にあるものだけを対象にするので ignore の検査をしない。未追跡は索引に無いので
 * `-u` では入らない——呼び出し側で分けて渡す。
 */
export async function stagePaths(
  ctx: GitContext,
  paths: readonly string[],
  options: { readonly trackedOnly?: boolean } = {},
): Promise<void> {
  if (paths.length === 0) return;
  const trackedOnly = options.trackedOnly === true;
  await withPathspecFile(ctx.tempDir, paths, async (file) => {
    await runGitChecked(ADD.invoke(ctx, [file, trackedOnly]), ctx.signal);
  });
}

/** 対応表 #6: ステージから戻す。 */
export async function unstagePaths(ctx: GitContext, paths: readonly string[]): Promise<void> {
  if (paths.length === 0) return;
  await withPathspecFile(ctx.tempDir, paths, async (file) => {
    await runGitChecked(RESTORE_STAGED.invoke(ctx, [file]), ctx.signal);
  });
}

/**
 * 対応表 #7: 作業ツリーの変更を破棄（不可逆・確認必須）。
 *
 * ステージ済みも含めて破棄する #8（`restore --staged --worktree`）は 2026-09-19 に廃止した
 * （core の operations.ts の discard の注記）。記述子も置かない。
 */
export async function discardWorktree(ctx: GitContext, paths: readonly string[]): Promise<void> {
  if (paths.length === 0) return;
  await withPathspecFile(ctx.tempDir, paths, async (file) => {
    await runGitChecked(RESTORE_WORKTREE.invoke(ctx, [file]), ctx.signal);
  });
}

/**
 * 対応表 #9: 未追跡ファイルを削除（不可逆・確認必須）。
 *
 * `git clean` は --pathspec-from-file に対応していないため、パスを引数で渡す。
 * コマンドライン長制限に当たらないよう分割して実行する（この 1 操作だけの例外）。
 *
 * **`git clean` はパス無しで打つとリポジトリ全体の未追跡ファイル・フォルダを無条件に全削除する**
 * （`restore --pathspec-from-file` 等と違い、空パスspecを git 自身が拒否する安全弁が無い。
 * 破壊的バグ診断で実証済み）。呼び出し元（先頭の空配列チェック / main の guardTarget）が
 * 現状は正しく効いているが、それは「今の実装がたまたま正しい」だけで、`CLEAN_CHUNK` の
 * ループ条件を変えるなどのリファクタリングで空チャンクが生成されうる形になった場合、
 * ここが最後の砦として効くようにする。多重防御であり、通常経路では発火しない。
 */
export async function removeUntracked(ctx: GitContext, paths: readonly string[]): Promise<void> {
  if (paths.length === 0) return;

  for (let i = 0; i < paths.length; i += CLEAN_CHUNK) {
    const chunk = paths.slice(i, i + CLEAN_CHUNK);
    if (chunk.length === 0) {
      throw new Error('removeUntracked: empty pathspec for clean（未追跡削除の全削除事故を防ぐ防御）');
    }
    await runGitChecked(CLEAN.invoke(ctx, [chunk]), ctx.signal);
  }
}

/**
 * 対応表 #10 / #11: コミット。
 *
 * メッセージは一時ファイル経由で渡す（改行・日本語を安全に扱うため）。
 * フックは無効化しない。フックは「本物の git の挙動」の一部
 * （docs/00-decisions.md やらないこと）。
 *
 * **作ったコミットの oid は返さない。** 以前はこの後に `rev-parse HEAD` を打っていたが、
 * 対応表では #10 は 1 プロセスで、呼び出し側（core）はどのみち直後に #2 を取り直す。
 * oid はその status の `branch.oid` から読む。
 */
export async function commit(
  ctx: GitContext,
  message: string,
  options: { readonly amend?: boolean } = {},
): Promise<void> {
  const amend = options.amend === true;
  await withMessageFile(ctx.tempDir, message, async (file) => {
    await runGitChecked(COMMIT.invoke(ctx, [file, amend]), ctx.signal);
  });
}

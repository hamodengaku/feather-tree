import { runGitChecked } from '../execution/checked.js';
import { gitCommand } from '../execution/descriptor.js';
import { withPatchFile } from '../execution/pathspecFile.js';
import { buildHunkPatch, type HunkPick, type PatchDirection } from '../parsing/patch.js';
import type { FileDiff } from '../model/types.js';
import type { GitContext } from './context.js';

export interface ApplyHunksOptions {
  /**
   * この diff を取得したときの文脈行数。0 のときだけ `--unidiff-zero` を付ける。
   *
   * 常時付けると「文脈ゼロのハンクを不正な位置に当てる」安全弁を無意味に外すことになる。
   */
  readonly contextLines?: number;
}

const APPLY = gitCommand({
  rows: [
    { id: 33, title: 'hunk / 行をステージ', command: '`apply --cached [--unidiff-zero] <tmp.patch>`' },
    { id: 34, title: 'hunk / 行をアンステージ', command: '`apply --cached --reverse [--unidiff-zero] <tmp.patch>`' },
  ],
  kind: 'write',
  timeout: 'none',
  args: (file: string, direction: PatchDirection, contextLines: number | undefined) => [
    'apply',
    '--cached',
    ...(direction === 'unstage' ? ['--reverse'] : []),
    ...(contextLines === 0 ? ['--unidiff-zero'] : []),
    file,
  ],
  label: () => ['apply', '--cached'],
});

/**
 * 対応表 #33 / #34: 選択された hunk / 行だけを index に適用する。
 *
 * `--cached` なので作業ツリーには触れない（＝不可逆でないため確認不要。決定 16）。
 * `--3way` / `--recount` / `--whitespace` は使わない。ヘッダの再計算は
 * parsing/patch.ts が行い、その正しさを実 git との往復テストで検証する。
 *
 * @returns パッチに載った変更行の数。
 */
export async function applyHunks(
  ctx: GitContext,
  diff: FileDiff,
  picks: readonly HunkPick[],
  direction: PatchDirection,
  options: ApplyHunksOptions = {},
): Promise<number> {
  const { patch, changedLines, encoding } = buildHunkPatch(diff, picks, direction);

  await withPatchFile(ctx.tempDir, patch, encoding, async (file) => {
    await runGitChecked(APPLY.invoke(ctx, [file, direction, options.contextLines]), ctx.signal);
  });

  return changedLines;
}

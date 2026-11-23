/**
 * 変更ファイル 1 件（コミット・stash の中で変わったファイル）の表示の関数。
 * コミット詳細の「コミット情報」タブの一覧と、components/ChangeSetPane.svelte の一覧が使う。
 */
import type { CommitFileChangeDto } from '@feathertree/ipc';

export type ChangeStatusClass = 'added' | 'removed' | 'moved' | 'modified';

/** 状態文字の 1 文字目で色を分ける。R100 のようなスコア付きも先頭だけ見ればよい。 */
export function changeStatusClass(status: string): ChangeStatusClass {
  const head = status.charAt(0).toUpperCase();
  if (head === 'A') return 'added';
  if (head === 'D') return 'removed';
  if (head === 'R' || head === 'C') return 'moved';
  return 'modified';
}

/** 一覧に出す名前。リネーム・コピーは元のパスも添える。 */
export function changeLabel(file: CommitFileChangeDto): string {
  return file.origPath === null ? file.path : `${file.origPath} → ${file.path}`;
}

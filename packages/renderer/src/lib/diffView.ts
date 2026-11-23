/**
 * 差分の行描画（components/DiffView.svelte）が使う表示の関数。
 * 部品から切り出してあるのは、`tsc` とテストから見えるようにするため。
 */
import type { DiffHunkDto, DiffLineDto } from '@feathertree/ipc';

/**
 * hunk ヘッダの表示文字列。
 *
 * git の生ヘッダ末尾には関数コンテキスト（囲んでいる宣言の名前）が付くが、
 * 画面では行番号だけでよいので構造体から組み立て直す。
 * hunk.header そのものは適用直前の照合（古さの指紋）に使うので触らない。
 */
export function hunkHeaderText(hunk: DiffHunkDto): string {
  return `@@ -${String(hunk.oldStart)},${String(hunk.oldLines)} +${String(hunk.newStart)},${String(hunk.newLines)} @@`;
}

/** その行を単独で操作できるか（文脈行と末尾改行マーカーは対象外）。 */
export function isChangeLine(line: DiffLineDto): boolean {
  return line.kind === 'added' || line.kind === 'removed';
}

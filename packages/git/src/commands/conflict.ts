import { readWorktreeFile } from '../execution/worktreeFile.js';
import { looksBinary } from '../parsing/diff.js';
import { buildConflictFile, scanConflictMarkers, type ConflictViewOptions } from '../parsing/conflict.js';
import type { ConflictFile } from '../model/types.js';
import type { GitContext } from './context.js';

/**
 * 未マージファイルの表示（対応表の対象外 — **git を 1 度も起動しない**）。
 *
 * `git diff` は未マージのファイルに対して結合 diff（`diff --cc`）を出す。あれは
 * 「両親のどちらとも違う行」を示すもので、**マーカーの中身は読めない**（対応表 #18 の注記）。
 * 利用者が見たいのは作業ツリーに書かれたマーカーそのものなので、未追跡ファイルの diff
 * （`getUntrackedFileDiff`）と同じ考え方でファイルを直接読む。
 *
 * 採用（書き戻し）はここに無い。読み直し・照合・書き込み・自分の書き出しの記録は、テキスト・CSV・ブック・Unity で
 * 共通の骨格（core の `session/conflict/`）が持ち、テキストの組み立ては `parsing/conflict.ts` の
 * `resolveConflictBlock`（バイト列の継ぎ合わせ）を使う。
 *
 * 中止の扱い・読み書きの作法は execution/worktreeFile.ts に寄せてある（timeoutMs が無い理由もそちら）。
 */

/** 画面に出す形まで組み立てる（純関数）。バイナリなら採用の対象にしない。 */
export function conflictFileOf(path: string, bytes: Uint8Array, options: ConflictViewOptions = {}): ConflictFile {
  if (looksBinary(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))) {
    return { path, binary: true, malformed: false, sections: [], truncated: false };
  }
  return buildConflictFile(path, scanConflictMarkers(bytes), options);
}

/** 画面に出す形まで組み立てて返す。ファイルが無ければ null（削除との衝突）。 */
export async function readConflictFile(
  ctx: GitContext,
  path: string,
  options: ConflictViewOptions = {},
): Promise<ConflictFile | null> {
  const read = await readWorktreeFile(ctx, path);
  // フォルダ（EISDIR）も「無い」に寄せる（マーカーを読めるファイルが無い）
  if (read.kind !== 'ok') return null;
  return conflictFileOf(path, read.bytes, options);
}

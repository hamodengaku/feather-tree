/*
 * 未マージの解消の**共通の門**（docs/08-refactor-plan.md 4.7）。テキスト・CSV・ブック・Unity の書き戻しは、
 * どれもここを通った印（`ConflictTarget`）が無いと書き込みの骨格（writer.ts）に入れない。
 *
 *   1. パスの文字列がリポジトリ配下（`..` や絶対パスで外へ出ない）
 *   2. **実体パス**もリポジトリ配下（ワークツリー内のジャンクション越しに外のファイルを指させない。
 *      Windows では無権限で作れる）
 *   3. status のスナップショットで未マージと報告されている
 *
 * 3 が要。これが無いと、renderer の不具合や細工で**リポジトリ内の任意のファイル**を書き換えられてしまう
 * （git 経由の操作と違い、git 自身の検証が働かない直接書き込みなので、他の操作より厳しく見る。決定 30）。
 * 画面がマーカー表示に切り替わる条件と、書き込みを許す条件を同じスナップショットから取るので、両者がずれない。
 *
 * 以前は main の `conflictTarget` が持っていた（中身は同じ）。core に置き、印を型で要求することで、
 * 形式を足したときに門を通し忘れることが無いようにした。
 */

import { join } from 'node:path';
import { assertInsideRoot, assertRealPathInsideRoot } from '@feathertree/base-core';
import type { StatusSnapshot } from '@feathertree/git';
import { NotUnmergedError } from '../sessionErrors.js';

declare const gated: unique symbol;

/** 門を通ったパス。`assertConflictTarget` だけが作る。 */
export interface ConflictTarget {
  readonly path: string;
  readonly [gated]: true;
}

export interface ConflictGateSource {
  readonly root: string;
  readonly snapshot: StatusSnapshot | null;
}

/** status のスナップショットで未マージか（表示の読み取りの門にも使う。読むだけなので実体パスは見ない）。 */
export function requireUnmerged(source: ConflictGateSource, path: string): void {
  const entry = source.snapshot?.entries.find((e) => e.path === path);
  if (entry?.kind !== 'unmerged') throw new NotUnmergedError();
}

/** 書き込みの門。通れば印を返す。 */
export async function assertConflictTarget(source: ConflictGateSource, path: string): Promise<ConflictTarget> {
  assertInsideRoot(source.root, path);
  await assertRealPathInsideRoot(source.root, join(source.root, path));
  requireUnmerged(source, path);
  return { path } as ConflictTarget;
}

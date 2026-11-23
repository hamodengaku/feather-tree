/*
 * 上書きの確認と、自分の書き出しの記録（docs/08-refactor-plan.md 4.7、6 章の論点 8）。
 *
 * **段の方式**（index の段から両側を読む。ブック・マーカーの読めない CSV・Unity）は、作業ツリーを丸ごと書き換える。
 * 作業ツリーが自分側・相手側・**前回の自分の書き出し**のどれとも違う（衝突中に手で編集した）とき、
 * および確かめられない（大きすぎる・読めない）ときだけ確認する（決定 16 の `overwrite-conflict-worktree`）。
 * どちらかの側と同じなら同じものが index の段に残っていて取り戻せ、前回の自分の書き出しと同じなら
 * 利用者はアプリの中で選び直しているだけなので、確認は要らない。
 *
 * **マーカーの方式**（テキスト・マーカーの読める CSV）は無確認（決定 30・34 のまま）。マーカーごと書き換えるので、
 * 手で編集した跡があればマーカーの照合（書く直前の読み直し）で止まる。
 *
 * 以前は Unity だけが「前回の自分の書き出し」を覚えていた（Excel は自分側・相手側の 2 つだけを見ていたので、
 * セル単位で書いた後にもう一度書くと毎回確認が出た）。記録を形式を問わないものにして、Excel も Unity に揃えた。
 */

import type { DestructiveAction } from '@feathertree/domain';
import { FINGERPRINT_ABSENT, FINGERPRINT_UNKNOWN } from './worktree.js';

/** 作業ツリーが今どれと同じか。 */
export type WorktreeMatch =
  | 'ours'
  | 'theirs'
  /** マーカーが残っている（git が書いたまま。Unity）。 */
  | 'markers'
  /** どれとも違う（手で編集した可能性がある）。 */
  | 'neither'
  | 'absent'
  /** 大きすぎる・読めないで確かめられない。 */
  | 'unknown';

/** 段の方式の確認の材料（表示を作ったときのもの）。 */
export interface OverwriteCheck {
  readonly path: string;
  readonly worktree: WorktreeMatch;
  /** 作業ツリーの指紋（conflict/worktree.ts）。 */
  readonly fingerprint: string;
}

/** このアプリが未マージの解消で最後に書いた中身の指紋（パスごと）。セッションが 1 つ持つ。 */
export class OwnWrites {
  readonly #written = new Map<string, string>();

  record(path: string, fingerprint: string): void {
    this.#written.set(path, fingerprint);
  }

  /** 作業ツリーが、このアプリが前回書き出したものそのままか。 */
  isOwn(path: string, fingerprint: string): boolean {
    if (fingerprint === FINGERPRINT_ABSENT || fingerprint === FINGERPRINT_UNKNOWN) return false;
    return this.#written.get(path) === fingerprint;
  }

  /** マージを取り消した（対応表 #51）ときに忘れる。マージ前に戻ったので、記録の根拠が無くなる。 */
  clear(): void {
    this.#written.clear();
  }
}

/** 確認が要るか。要るなら確認の種類、要らなければ null。`check` が null ならマーカーの方式（無確認）。 */
export function overwriteConfirmation(check: OverwriteCheck | null, own: OwnWrites): DestructiveAction | null {
  if (check === null) return null;
  if (check.worktree !== 'neither' && check.worktree !== 'unknown') return null;
  if (own.isOwn(check.path, check.fingerprint)) return null;
  return 'overwrite-conflict-worktree';
}

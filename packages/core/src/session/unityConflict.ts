/*
 * Unity モードの GameObject 単位の解消（画面の「適用」。2026-10-10、利用者の指示）を、未マージの解消の
 * 共通の骨格（conflict/writer.ts）に載せる。**git は 0 プロセス。index には触れない。**
 *
 *   - 両側を読む … ビューを作ったときに index の段（`:1:` / `:2:` / `:3:`）を読んである（unityView.ts）。
 *                  書く直前は作業ツリーの指紋だけを照合する（段が動けば status を取り直すので、ビューの鍵が合わなくなる）
 *   - 計画する   … unity 層の `planConflict`（ビューを作ったときに済んでいる）と、利用者が選んだ単位の側
 *   - 組み立てる … unity 層の純関数（`composeResolution`）を作業スレッドで動かす（決定 36）。選び残し・参照の欠けが
 *                  あれば**何も書かずに断る**
 *
 * 段の方式なので、作業ツリーが自分側・相手側・前回の自分の書き出しのどれとも違えば確認を挟む（骨格が見る）。
 */

import type { ConflictSide } from '@feathertree/unity';
import { ConflictUnsupportedError } from './sessionErrors.js';
import type { ConflictTarget } from './conflict/gate.js';
import { fingerprintIdentity, type ConflictWrite } from './conflict/writer.js';
import type { ConflictWorktree } from './conflict/worktree.js';
import { unityOverwriteCheck, type UnityHandle } from './unityViews.js';

export function unityConflictWrite(
  target: ConflictTarget,
  view: UnityHandle,
  choices: ReadonlyMap<string, ConflictSide>,
): ConflictWrite<ConflictWorktree, void> {
  const conflict = view.head.conflict;
  return {
    target,
    labels: { read: 'read-worktree', write: 'write-conflict' },
    overwrite: unityOverwriteCheck(view),
    seen: conflict?.fingerprint ?? '-',
    identify(fresh) {
      if (conflict?.resolvable !== true) {
        throw new ConflictUnsupportedError('このファイルは GameObject 単位では解消できません。');
      }
      return fingerprintIdentity(fresh);
    },
    async compose() {
      const result = await view.compose(choices);
      if (!result.ok) throw new ConflictUnsupportedError(result.message);
      return { bytes: result.bytes, value: undefined };
    },
  };
}

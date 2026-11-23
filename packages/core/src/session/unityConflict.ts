/*
 * Unity モードの GameObject 単位の解消（画面の「適用」。2026-10-10、利用者の指示）を、未マージの解消の
 * 共通の骨格（conflict/writer.ts）に載せる。**git は 0 プロセス。index には触れない。**
 *
 *   - 両側を読む … ビューを作ったときに index の段（`:1:` / `:2:` / `:3:`）を読んである（unityView.ts）。
 *                  書く直前は作業ツリーの指紋だけを照合する（段が動けば status を取り直すので、ビューの鍵が合わなくなる）
 *   - 計画する   … unity 層の `planConflict`（ビューを作ったときに済んでいる）と、利用者が選んだ単位の側
 *   - 組み立てる … unity 層の純関数（`composeResolution`）。選び残し・参照の欠けがあれば**何も書かずに断る**
 *
 * 段の方式なので、作業ツリーが自分側・相手側・前回の自分の書き出しのどれとも違えば確認を挟む（骨格が見る）。
 */

import { type ComposeProblem, composeResolution, type ConflictSide } from '@feathertree/unity';
import { ConflictUnsupportedError } from './sessionErrors.js';
import type { ConflictTarget } from './conflict/gate.js';
import { fingerprintIdentity, type ConflictWrite } from './conflict/writer.js';
import type { ConflictWorktree } from './conflict/worktree.js';
import { unityOverwriteCheck, type UnityView } from './unityView.js';

export function unityConflictWrite(
  target: ConflictTarget,
  view: UnityView,
  choices: ReadonlyMap<string, ConflictSide>,
): ConflictWrite<ConflictWorktree, void> {
  const conflict = view.conflict;
  const plan = conflict?.plan ?? null;
  const oldFile = view.oldFile;
  const newFile = view.newFile;
  return {
    target,
    labels: { read: 'read-worktree', write: 'write-conflict' },
    overwrite: unityOverwriteCheck(view),
    seen: conflict?.fingerprint ?? '-',
    identify(fresh) {
      if (conflict === null || plan === null || oldFile === null || newFile === null) {
        throw new ConflictUnsupportedError('このファイルは GameObject 単位では解消できません。');
      }
      return fingerprintIdentity(fresh);
    },
    compose() {
      if (plan === null || oldFile === null || newFile === null) {
        throw new ConflictUnsupportedError('このファイルは GameObject 単位では解消できません。');
      }
      const result = composeResolution(oldFile, newFile, plan, choices);
      if (!result.ok) throw new ConflictUnsupportedError(problemMessage(view, result.problems));
      // Unity の YAML は UTF-8。組み立ては段の全文（#48 で UTF-8 として読んだもの）から写すので、同じ符号で戻す
      return Promise.resolve({ bytes: Buffer.from(result.text, 'utf8'), value: undefined });
    },
  };
}

/** 書き出せない理由を、GameObject の名前で言う。 */
function problemMessage(view: UnityView, problems: readonly ComposeProblem[]): string {
  const nameOf = (id: string): string => view.nodes.find((n) => n.id === id)?.name ?? id;
  const unchosen = problems.filter((p) => p.kind === 'unchosen');
  if (unchosen.length > 0) {
    return `自分側・相手側のどちらもまだ採用していない GameObject が ${String(unchosen.length)} 件あります。`;
  }
  const names = [...new Set(problems.map((p) => nameOf(p.unit)))].slice(0, 5).map((n) => `「${n}」`);
  return (
    `${names.join('')}が参照している親・持ち主・コンポーネントが、適用結果から無くなります。` +
    '親子関係にある GameObject は同じ側を採用してください。'
  );
}

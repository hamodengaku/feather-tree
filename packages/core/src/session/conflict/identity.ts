/*
 * 「画面が見ている比較」の同一性（docs/08-refactor-plan.md 4.7 の「トークン」と「選択の持ち越し」）。
 *
 *   - **トークン** … 依存する断面の世代（作業ツリーの世代と、比較のキャッシュの世代）と、両側の指紋から作る。
 *     書き込みの要求に添えさせ、今のキャッシュと照合する。世代が進めば（更新・作業ツリーへの書き込み）別物になる
 *   - **持ち越しの鍵** … トークンから世代を除いたもの（両側の指紋）。中身が同じ比較を見ている間だけ、
 *     renderer は選んだ採り方を持ち越す（「更新」で世代だけが進んでも、選び直させない）
 *
 * 材料は同じで、持ち越しの鍵はトークンの末尾そのもの。DTO 上はどちらも今までと同じ「文字列の欄」に入る。
 */

/** 両側の指紋。 */
export interface ConflictIdentity {
  /** 作業ツリーの指紋（conflict/worktree.ts）。 */
  readonly worktree: string;
  /**
   * index の段（自分側・相手側）の指紋。段の方式で、段を読み直して照合する形式（ブック）だけが持つ。
   * 段が動けば status を取り直すことになり作業ツリーの世代が進むので、世代だけで足りる形式（Unity）は null。
   * マーカーの方式（テキスト・CSV）は段を読まないので null。
   */
  readonly stages: { readonly ours: string | null; readonly theirs: string | null } | null;
}

/** 選択の持ち越しの鍵。 */
export function carryKey(identity: ConflictIdentity): string {
  if (identity.stages === null) return identity.worktree;
  return `${identity.worktree}|${identity.stages.ours ?? '-'}|${identity.stages.theirs ?? '-'}`;
}

/** トークン。`generation` は依存する断面の世代（呼び出し側が組む）。未マージでない比較は identity が null。 */
export function conflictToken(generation: string, identity: ConflictIdentity | null): string {
  return identity === null ? generation : generation + ':' + carryKey(identity);
}

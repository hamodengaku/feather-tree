/**
 * セッションの断面の世代の時計（docs/08-refactor-plan.md 4.4）。
 * 断面の名前と意味は domain の `slices.ts`（renderer と同じ名前で話すため、定義はそちらにある）。
 */
import { ZERO_REVISIONS, type Revisions, type SliceName } from '@feathertree/domain';

export { SLICES, ZERO_REVISIONS } from '@feathertree/domain';
export type { Revisions, SliceName } from '@feathertree/domain';

/** main が中身を持つ断面。古くなったら main が取り直す。それ以外は世代だけを進める。 */
export const HELD_SLICES = ['status', 'branches', 'remotes'] as const satisfies readonly SliceName[];
export type HeldSlice = (typeof HELD_SLICES)[number];

export function isHeldSlice(slice: SliceName): slice is HeldSlice {
  return (HELD_SLICES as readonly SliceName[]).includes(slice);
}

/** セッションの変化の通知。1 回の操作・更新につき 1 回だけ出る。 */
export interface SessionChange {
  /** 変化の後の世代（全部）。 */
  readonly revs: Revisions;
  /** この通知で世代が進んだ断面。 */
  readonly changed: readonly SliceName[];
}

/** 世代の時計。進めることしかできない。 */
export class SliceClock {
  readonly #revs: Record<SliceName, number> = { ...ZERO_REVISIONS };

  /** いまの世代の写し（後から時計が進んでも、返した値は変わらない）。 */
  get current(): Revisions {
    return { ...this.#revs };
  }

  of(slice: SliceName): number {
    return this.#revs[slice];
  }

  /** 世代を 1 つ進めて、進めた後の値を返す。 */
  bump(slice: SliceName): number {
    this.#revs[slice] += 1;
    return this.#revs[slice];
  }
}

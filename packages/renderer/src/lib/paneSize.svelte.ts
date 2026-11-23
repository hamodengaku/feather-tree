/*
 * 分割線で動かす寸法 1 つの持ち方（docs/08-refactor-plan.md 4.9 / 4.10）。
 *
 * 以前は分割線を置く 11 か所が、それぞれ「ドラッグ中の値（liveXxx）・min / max の直書き・
 * 離したときの保存（commitXxx）」を手で書いていた。その組をここ 1 か所に寄せる。
 *
 *   PaneSize   … 寸法 1 つ。保存されている値・ドラッグ中の値・範囲・保存先を持つ
 *   layoutSize … 寸法の表（domain の LAYOUT_SIZES）のキーから PaneSize を作る
 *   resizeDrag … ポインタのドラッグを PaneSize に流す action。分割線の見た目が違う所
 *                （UnityPropertyPane の列の縦線）でも、ドラッグの感触を同じにするために分けてある
 *
 * ペインの間に置く 6px の分割線そのものは `components/SplitPane.svelte`。
 *
 * 保存先は差し替えられる（`SizeSource`）。レイアウトの寸法は `shell.setSize`、
 * 作業ツリーと差分の間は比率（`shell.setCenterRatio`）、Unity の列幅は設定に保存しない状態層の値。
 * テストは偽の保存先を渡せば、`shell` のシングルトンに頼らずに確かめられる。
 */
import { LAYOUT_SIZES, type LayoutSizeKey } from '@feathertree/domain';

export type SizeAxis = 'x' | 'y';

/** 寸法 1 つの出どころと保存先。範囲は関数にしてある（ペインの高さで上限が変わる所がある）。 */
export interface SizeSource {
  /** ドラッグしていない間に見せる値（保存されている値）。 */
  read(): number;
  /** ドラッグを離したときに 1 回だけ呼ぶ。値は範囲に収めてから渡す。 */
  save(px: number): void;
  min(): number;
  max(): number;
  /** 'x' は左右に動く（幅）、'y' は上下に動く（高さ）。 */
  readonly axis: SizeAxis;
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

export class PaneSize {
  /** ドラッグ中の値。離したら null に戻し、保存されている値を見せる。 */
  #live = $state<number | null>(null);
  readonly #source: SizeSource;

  constructor(source: SizeSource) {
    this.#source = source;
  }

  /** いま見せる値。ドラッグ中はその値、そうでなければ保存されている値。 */
  get value(): number {
    return this.#live ?? this.#source.read();
  }

  /** ドラッグで値を動かしている最中か（作業ツリーと差分の間は、この間だけ px で列を決める）。 */
  get dragging(): boolean {
    return this.#live !== null;
  }

  get min(): number {
    return this.#source.min();
  }

  get max(): number {
    return this.#source.max();
  }

  get axis(): SizeAxis {
    return this.#source.axis;
  }

  /** ドラッグ中の値を置く。**保存はしない**（ドラッグ中に設定の保存を都度送らないため）。 */
  preview(px: number): void {
    this.#live = clamp(px, this.min, this.max);
  }

  /** 離したときの値で確定し、保存を 1 回だけ頼む。 */
  commit(px: number): void {
    const next = clamp(px, this.min, this.max);
    this.#live = null;
    this.#source.save(next);
  }
}

/** レイアウトの寸法の読み書き口。実物は `shell`（`sizeOf` / `setSize`）。 */
export interface LayoutSizeStore {
  sizeOf(key: LayoutSizeKey): number;
  setSize(key: LayoutSizeKey, px: number): unknown;
}

export interface SizeOverride {
  /**
   * 保存値から、ドラッグしていない間に見せる値を決める（例: 入れ物が低いときに上限で抑える）。
   * 省くと保存値をそのまま見せる。ドラッグはこの値から始まる。
   */
  readonly read?: (saved: number) => number;
  /** 表の最小の代わりに使う値。 */
  readonly min?: () => number;
  /** 表の最大の代わりに使う値（例: 入れ物の高さから決まる上限）。 */
  readonly max?: () => number;
}

/**
 * 寸法の表のキーから PaneSize を作る。最小・最大・向きは表の値。
 * 部品の事情で範囲を変える所だけ `override` で上書きする（表の範囲の外へは保存されない。
 * `shell.setSize` が表の範囲に収めるため）。
 */
export function layoutSize(store: LayoutSizeStore, key: LayoutSizeKey, override: SizeOverride = {}): PaneSize {
  const spec = LAYOUT_SIZES[key];
  const shown = override.read;
  return new PaneSize({
    read: shown === undefined ? () => store.sizeOf(key) : () => shown(store.sizeOf(key)),
    save: (px) => void store.setSize(key, px),
    min: override.min ?? (() => spec.min),
    max: override.max ?? (() => spec.max),
    axis: spec.axis,
  });
}

export interface ResizeDragParams {
  readonly size: PaneSize;
  /** true なら値とドラッグ方向を逆にする（例: 下端パネルの上端にある分割線を上へ引くと大きくなる）。 */
  readonly invert?: boolean;
}

/**
 * 掴んだ要素のドラッグを PaneSize へ流す action。
 * ドラッグ中は preview で即時に見せ、pointerup で commit（保存）を 1 回だけ呼ぶ。
 * ポインタを捕まえるので、分割線の外へ速く動かしても追従する。
 */
export function resizeDrag(node: HTMLElement, initial: ResizeDragParams) {
  let params = initial;
  let dragStart = 0;
  let dragStartValue = 0;
  let dragging = false;

  const pos = (event: PointerEvent): number => (params.size.axis === 'x' ? event.clientX : event.clientY);

  const next = (event: PointerEvent): number => {
    const delta = pos(event) - dragStart;
    return dragStartValue + (params.invert === true ? -delta : delta);
  };

  const down = (event: PointerEvent): void => {
    dragging = true;
    dragStart = pos(event);
    dragStartValue = params.size.value;
    node.setPointerCapture(event.pointerId);
  };

  const move = (event: PointerEvent): void => {
    if (!dragging) return;
    params.size.preview(next(event));
  };

  const up = (event: PointerEvent): void => {
    if (!dragging) return;
    dragging = false;
    node.releasePointerCapture(event.pointerId);
    params.size.commit(next(event));
  };

  node.addEventListener('pointerdown', down);
  node.addEventListener('pointermove', move);
  node.addEventListener('pointerup', up);

  return {
    update(nextParams: ResizeDragParams): void {
      params = nextParams;
    },
    destroy(): void {
      node.removeEventListener('pointerdown', down);
      node.removeEventListener('pointermove', move);
      node.removeEventListener('pointerup', up);
    },
  };
}

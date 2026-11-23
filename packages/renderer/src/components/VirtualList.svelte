<script lang="ts">
  /*
   * 固定行高の仮想化リストの骨格（docs/01-architecture.md 8 章・docs/08-refactor-plan.md 4.10）。
   *
   * スクロールの器・全体の高さ・窓の計算（土台の computeWindow）・行の絶対配置・
   * 見えている範囲の通知を、ここ 1 か所だけが持つ。以前はブランチ・コミット・ファイル・
   * Excel ファイルの 4 つの一覧がそれぞれ同じ骨格を書いていた。
   *
   * 行の中身とデータの形は呼ぶ側のもの。ここは「何番目の行を描くか」だけを渡す。
   *
   * **行の高さは CSS のトークン `--app-metric-row-height` から取る。** 行の見た目（FileRow など）も
   * 同じトークンで高さを決めているので、JS 側に同じ数値を書かない（書くと片方だけ直して食い違う）。
   * トークンと違う高さの一覧を作るときだけ `rowHeight` で渡す。
   */
  import type { Snippet } from 'svelte';
  import { computeWindow, type VirtualWindow } from '@feathertree/base-ui';

  /** 行の高さを決めるトークン。tokens.css にある。 */
  const ROW_HEIGHT_TOKEN = '--app-metric-row-height';

  interface Props {
    /** 行の数（未取得の行・番兵行も含めた、スクロールできる全体の行数）。 */
    count: number;
    /** 1 行分の描画。index は 0 始まり、rowHeight はこの一覧の行の高さ（px）。 */
    row: Snippet<[index: number, rowHeight: number]>;
    /** 行の高さ（px）。省くとトークンから取る。 */
    rowHeight?: number;
    /** 行の同一性。省くと位置（index）。行が入れ替わっても DOM を使い回したくない一覧で渡す。 */
    key?: (index: number) => unknown;
    /** 横スクロール用の中身の幅（px）。省くと器の幅に合わせる（横スクロールしない）。 */
    contentWidth?: number;
    /** 行を並べる要素。行が <li> の一覧では 'ul'。 */
    tag?: 'div' | 'ul';
    role?: string;
    label?: string;
    /** 可視範囲の前後に余分に描画する行数。 */
    overscan?: number;
    /**
     * 描画する範囲 `[startIndex, endIndex)` が決まるたびに呼ぶ（追加ページの読み込みに使う）。
     * 範囲が同じでも、この関数が読んでいる値（取得済みの行など）が変われば呼び直す。
     */
    onrange?: (window: VirtualWindow) => void;
    /** スクロールの器。呼ぶ側がフォントを測るなどに使う。 */
    viewport?: HTMLDivElement | null;
  }

  let {
    count,
    row,
    rowHeight,
    key,
    contentWidth,
    tag = 'div',
    role,
    label,
    overscan,
    onrange,
    viewport = $bindable(null),
  }: Props = $props();

  let scrollTop = $state(0);
  let viewportHeight = $state(0);
  /** トークンから読んだ行の高さ。器が DOM に付くまでは分からない。 */
  let tokenRowHeight = $state<number | null>(null);

  $effect(() => {
    if (viewport === null) return;
    const px = Number.parseFloat(getComputedStyle(viewport).getPropertyValue(ROW_HEIGHT_TOKEN));
    tokenRowHeight = Number.isFinite(px) && px > 0 ? px : null;
  });

  /**
   * 行の高さ。分からない間は 0 で、行を 1 つも描かない
   * （仮の値で描くと、読めた瞬間に全体の高さとスクロール位置がずれる）。
   */
  const height = $derived(rowHeight ?? tokenRowHeight ?? 0);

  const view = $derived(
    height > 0
      ? computeWindow(
          count,
          scrollTop,
          viewportHeight,
          overscan === undefined ? { rowHeight: height } : { rowHeight: height, overscan },
        )
      : { startIndex: 0, endIndex: 0, paddingTop: 0, totalHeight: 0 },
  );

  /**
   * 可視範囲だけを DOM に出す。1 万件でも DOM ノードは 100 個以下
   * （docs/01-architecture.md 12 章の性能目標）。
   */
  const visible = $derived(
    Array.from({ length: Math.max(0, view.endIndex - view.startIndex) }, (_, i) => view.startIndex + i),
  );

  $effect(() => {
    if (height > 0) onrange?.(view);
  });

  function handleScroll(event: Event): void {
    const target = event.currentTarget as HTMLElement;
    scrollTop = target.scrollTop;
    viewportHeight = target.clientHeight;
  }
</script>

<div
  class="viewport"
  {role}
  aria-label={label}
  onscroll={handleScroll}
  bind:clientHeight={viewportHeight}
  bind:this={viewport}
>
  <div
    class="spacer"
    style:height={view.totalHeight + 'px'}
    style:width={contentWidth === undefined ? undefined : contentWidth + 'px'}
  >
    <svelte:element this={tag} class="rows" style:transform={'translateY(' + view.paddingTop + 'px)'}>
      {#each visible as index (key === undefined ? index : key(index))}
        {@render row(index, height)}
      {/each}
    </svelte:element>
  </div>
</div>

<style>
  .viewport {
    flex: 1 1 auto;
    /* 縦だけでなく横にもスクロールさせる（ブランチ名・パスを省略記号で切らない一覧があるため）。 */
    overflow: auto;
    min-height: 0;
    min-width: 0;
  }

  .spacer {
    position: relative;
    min-width: 100%;
  }

  .rows {
    position: absolute;
    inset: 0 0 auto 0;
    margin: 0;
    padding: 0;
    list-style: none;
    will-change: transform;
  }
</style>

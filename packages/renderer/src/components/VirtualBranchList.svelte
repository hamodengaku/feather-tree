<script lang="ts">
  /*
   * ブランチの一覧。仮想化の骨格は VirtualList が持ち、ここは横スクロールの幅だけを決める。
   */
  import type { Snippet } from 'svelte';
  import { createTextMeasurer } from '@feathertree/base-ui';
  import type { BranchTreeRow } from '../lib/branchTree.js';
  import VirtualList from './VirtualList.svelte';

  interface Props {
    rows: readonly BranchTreeRow[];
    /** 1 行分の描画。行の見た目はブランチペイン側が持つ。 */
    row: Snippet<[BranchTreeRow]>;
  }

  // 中の snippet（VirtualList に渡す row）と名前がぶつかるので、受け取った描画は別名にする
  const { rows, row: rowSnippet }: Props = $props();

  /** 三角/●(12px) + gap(5px) + 左右パディング(8+8px) の見込み。フォント差に少し余裕を持たせる。 */
  const ROW_CHROME = 38;
  /** 階層 1 段あたりの字下げ。BranchPane の indent() と揃える。 */
  const INDENT_STEP = 12;
  /** ahead / behind / gone バッジ 1 個分の見込み幅。 */
  const BADGE_WIDTH = 36;

  let viewportEl = $state<HTMLDivElement | null>(null);
  let contentWidth = $state(0);

  /** ラベルの実測幅。展開・折りたたみのたびに測り直すので、同じ文字列は使い回す。 */
  const measurer = createTextMeasurer();

  /**
   * 横スクロール用の幅。仮想化で画面外の行は DOM に無いため、
   * 可視範囲だけで測ると長い名前がスクロール中に見えたり消えたりして幅がちらつく。
   * そのため表示対象の全行から測る。
   */
  $effect(() => {
    if (viewportEl === null) return;
    if (rows.length === 0) {
      contentWidth = 0;
      return;
    }
    const font = getComputedStyle(viewportEl).font;
    let max = 0;
    for (const r of rows) {
      let w = r.depth * INDENT_STEP + ROW_CHROME + measurer.width(r.label, font);
      // フォルダ行も同名ブランチを兼ねることがあるので union のまま読む
      const branch = r.branch;
      if (branch !== null) {
        if (branch.ahead > 0) w += BADGE_WIDTH;
        if (branch.behind > 0) w += BADGE_WIDTH;
        if (branch.gone) w += BADGE_WIDTH;
      }
      if (w > max) max = w;
    }
    contentWidth = Math.ceil(max);
  });
</script>

<VirtualList count={rows.length} tag="ul" {contentWidth} bind:viewport={viewportEl}>
  {#snippet row(index: number)}
    {@const item = rows[index]}
    {#if item !== undefined}
      {@render rowSnippet(item)}
    {/if}
  {/snippet}
</VirtualList>

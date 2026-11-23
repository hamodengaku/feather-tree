<script lang="ts">
  /*
   * ペインの間に置く分割線。寸法の持ち方（ドラッグ中の値・範囲・保存）は `lib/paneSize.svelte.ts` にあり、
   * ここは見た目と、ポインタのドラッグをそこへ流すことだけを持つ。
   */
  import { resizeDrag, type PaneSize } from '../lib/paneSize.svelte.js';

  interface Props {
    /** 動かす寸法。呼ぶ側が持ち、ペインの大きさにも同じ `size.value` を使う。 */
    size: PaneSize;
    /** true なら値とドラッグ方向を逆にする。 */
    invert?: boolean;
  }

  const { size, invert = false }: Props = $props();
</script>

<!--
  隣接する 2 ペインの境界を任意のサイズにドラッグできる分割線。
  見た目（6px・ホバーで濃い線）とカーソルは、以前の PaneSplitter と同じ。
-->
<div
  class="splitter"
  class:axis-y={size.axis === 'y'}
  role="separator"
  aria-orientation={size.axis === 'x' ? 'vertical' : 'horizontal'}
  tabindex="-1"
  use:resizeDrag={{ size, invert }}
></div>

<style>
  .splitter {
    width: 6px;
    cursor: col-resize;
    background: transparent;
    touch-action: none;
  }

  .splitter.axis-y {
    width: auto;
    height: 6px;
    cursor: row-resize;
  }

  .splitter:hover,
  .splitter:active {
    background: var(--app-border-strong);
  }
</style>

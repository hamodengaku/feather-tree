<script lang="ts">
  /*
   * Excel グリッドの骨格（決定 33・34）。左右の比較のグリッド（ExcelGrid）とマージ後のプレビュー（ExcelPreviewGrid）は、
   * どちらもこの部品 1 つで描く。2 つの違いは「何を描くか」の材料（lib/excelGridView.ts）だけで、ここへ関数で渡す。
   *
   * 持つもの:
   *   - 角・列見出し・行見出し・スクロールする本体・キャンバスの配置と見た目
   *   - 可変サイズの仮想化（base-ui の rangeAtOffset）。見えている行・列だけを描く。空のセルも枠線のために
   *     箱を置くが、1080p の画面で 1 枚あたり数百個に収まる
   *   - 列見出し・行見出しは本体のスクロールに合わせて transform で動かす（sticky の入れ子を避ける）
   *   - 結合セル・選んでいる範囲・選んでいるセルの枠・入力欄（CellEditor）
   *   - 押した位置の行・列を引くこと（埋め行・結合セルでも同じに扱う。結合の中なら左上のセル）
   *   - 印（変更・追加・削除・採り方・プレビューの印）の見た目。どの印を付けるかは渡された材料が決める
   *
   * 文字はすべてテキスト補間で出す（{@html} は使わない。ファイルの中身は信頼できない入力）。
   */
  import { untrack } from 'svelte';
  import { indexAtOffset, rangeAtOffset } from '@feathertree/base-ui';
  import CellEditor from './CellEditor.svelte';
  import {
    HEADER_HEIGHT,
    columnLabel,
    coveredCells,
    rectOf,
    visibleMerges,
    type Box,
    type MergeRect,
  } from '../lib/excelGrid.js';
  import type { CellRange } from '../lib/excelConflict.js';
  import type { GridCellView, GridHeaderView, GridRowView } from '../lib/excelGridView.js';

  /** 押した位置の行・列（行は rowOffsets の添字）。 */
  type GridPoint = { readonly row: number; readonly col: number };
  /** 押した位置を引く口。要るときだけ呼ぶ（動かすたびに位置を測らない）。 */
  type Hit = () => GridPoint | null;

  interface Props {
    /** 行の高さの累積和（非表示の行は高さ 0 で描かない）。 */
    rowOffsets: Float64Array;
    /** 列の幅の累積和（非表示の列は幅 0 で描かない）。 */
    colOffsets: Float64Array;
    rowHeaderWidth: number;
    /** セルの既定の文字の大きさ（pt。ブックの既定のフォント）。 */
    fontPt: number;
    label: string;
    /** スクロールする本体。親がスクロールを写すのに使う。 */
    viewport?: HTMLDivElement | null;
    /**
     * 見出しを押せるか（比較のグリッド）。押せる見出しは role と tabindex を持ち、押す・入るを知らせる。
     * プレビューの見出しは読むだけ。
     */
    interactiveHeaders?: boolean;
    /** 列見出しに足すクラス。 */
    colHeaderMarks?: (col: number) => string;
    rowHeader: (row: number) => GridHeaderView;
    /** 行の材料。null ならその行は何も描かない。 */
    rowView: (row: number) => GridRowView | null;
    cellView: (row: number, col: number) => GridCellView;
    /** 結合セル（揃えた座標）。覆われたセルは単独では描かず、左上のセルを範囲いっぱいに描く。 */
    merges?: readonly MergeRect[];
    mergeView?: (merge: MergeRect) => GridCellView | null;
    /** 選んでいる範囲（左右で共有）。 */
    ranges?: readonly CellRange[];
    /** 選んでいるセル（枠を描く）。結合の中なら結合全体を囲む。 */
    selection?: GridPoint | null;
    /** このグリッドで編集中のセル。 */
    editing?: { readonly row: number; readonly col: number; readonly value: string } | null;
    oneditcommit?: ((value: string) => void) | undefined;
    oneditcancel?: (() => void) | undefined;
    onscroll?: ((top: number, left: number) => void) | undefined;
    /** 見えている行の範囲 [start, end)（前後の余白を含む）が決まった。行の中身を取りに行く口。 */
    onrange?: ((start: number, end: number) => void) | undefined;
    onmousedown?: ((e: MouseEvent, at: Hit) => void) | undefined;
    onmousemove?: ((e: MouseEvent, at: Hit) => void) | undefined;
    oncontextmenu?: ((e: MouseEvent, at: Hit) => void) | undefined;
    ondblclick?: ((e: MouseEvent, at: Hit) => void) | undefined;
    /** 見出しを押した（interactiveHeaders のときだけ）。 */
    onheaderdown?: ((e: MouseEvent, kind: 'row' | 'col', index: number) => void) | undefined;
    /** 押したまま見出しに入った（interactiveHeaders のときだけ）。 */
    onheaderenter?: ((kind: 'row' | 'col', index: number) => void) | undefined;
  }

  let {
    rowOffsets,
    colOffsets,
    rowHeaderWidth,
    fontPt,
    label,
    viewport = $bindable(null),
    interactiveHeaders = false,
    colHeaderMarks,
    rowHeader,
    rowView,
    cellView,
    merges = [],
    mergeView,
    ranges = [],
    selection = null,
    editing = null,
    oneditcommit,
    oneditcancel,
    onscroll,
    onrange,
    onmousedown,
    onmousemove,
    oncontextmenu,
    ondblclick,
    onheaderdown,
    onheaderenter,
  }: Props = $props();

  let canvas = $state<HTMLDivElement | null>(null);
  let scrollTop = $state(0);
  let scrollLeft = $state(0);
  let viewportWidth = $state(0);
  let viewportHeight = $state(0);

  const rowCount = $derived(Math.max(0, rowOffsets.length - 1));
  const colCount = $derived(Math.max(0, colOffsets.length - 1));
  const totalHeight = $derived(rowOffsets[rowOffsets.length - 1] ?? 0);
  const totalWidth = $derived(colOffsets[colOffsets.length - 1] ?? 0);
  const rowRange = $derived(rangeAtOffset(rowOffsets, scrollTop, viewportHeight, 3));
  const colRange = $derived(rangeAtOffset(colOffsets, scrollLeft, viewportWidth, 2));

  /** 見えている行・列（高さ・幅 0 の非表示は除く）。 */
  const visibleRows = $derived.by(() => {
    const out: number[] = [];
    for (let r = rowRange.start; r < rowRange.end; r += 1) {
      if ((rowOffsets[r + 1] ?? 0) > (rowOffsets[r] ?? 0)) out.push(r);
    }
    return out;
  });
  const visibleCols = $derived.by(() => {
    const out: number[] = [];
    for (let c = colRange.start; c < colRange.end; c += 1) {
      if ((colOffsets[c + 1] ?? 0) > (colOffsets[c] ?? 0)) out.push(c);
    }
    return out;
  });

  const shownMerges = $derived(visibleMerges(merges, rowRange.start, rowRange.end, colRange.start, colRange.end));
  const covered = $derived(coveredCells(shownMerges));

  // 見えている範囲が決まるたびに知らせる（取得済みのページは状態層が飛ばす）。
  // 依存は見えている範囲だけにする。取得の状態を依存にすると、失敗し続けるページを取り直し続ける
  $effect(() => {
    const start = rowRange.start;
    const end = rowRange.end;
    untrack(() => onrange?.(start, end));
  });

  function handleScroll(event: Event): void {
    const target = event.currentTarget as HTMLDivElement;
    scrollTop = target.scrollTop;
    scrollLeft = target.scrollLeft;
    onscroll?.(scrollTop, scrollLeft);
  }

  function mergeAt(row: number, col: number): MergeRect | undefined {
    return merges.find((x) => row >= x.r1 && row <= x.r2 && col >= x.c1 && col <= x.c2);
  }

  /** マウスの位置の行・列。結合セルの中なら左上のセル。行が無ければ null。 */
  function hit(e: MouseEvent): GridPoint | null {
    if (canvas === null || rowCount === 0) return null;
    const rect = canvas.getBoundingClientRect();
    const row = Math.min(rowCount - 1, indexAtOffset(rowOffsets, e.clientY - rect.top));
    const col = Math.min(Math.max(0, colCount - 1), indexAtOffset(colOffsets, e.clientX - rect.left));
    const m = mergeAt(row, col);
    return m !== undefined ? { row: m.r1, col: m.c1 } : { row, col };
  }

  /** 範囲の箱（行・列 → 画素）。シートの外は切り詰める。 */
  function rangeBox(r: CellRange): Box {
    return rectOf(rowOffsets, colOffsets, {
      r1: r.r1,
      c1: r.c1,
      r2: Math.min(r.r2, rowCount - 1),
      c2: Math.min(r.c2, Math.max(0, colCount - 1)),
    });
  }

  function top(r: number): number {
    return rowOffsets[r] ?? 0;
  }
  function height(r: number): number {
    return (rowOffsets[r + 1] ?? 0) - (rowOffsets[r] ?? 0);
  }
  function left(c: number): number {
    return colOffsets[c] ?? 0;
  }
  function width(c: number): number {
    return (colOffsets[c + 1] ?? 0) - (colOffsets[c] ?? 0);
  }

  const selectionBox = $derived.by(() => {
    if (selection === null || selection.row >= rowCount || selection.col >= colCount) return null;
    const m = mergeAt(selection.row, selection.col);
    return rectOf(rowOffsets, colOffsets, m ?? { r1: selection.row, c1: selection.col, r2: selection.row, c2: selection.col });
  });
</script>

<div
  class="grid"
  style:--row-header={rowHeaderWidth + 'px'}
  style:--col-header={HEADER_HEIGHT + 'px'}
  style:--cell-font={Math.min(24, Math.max(6, fontPt)) + 'pt'}
>
  <div class="corner" aria-hidden="true"></div>

  <div class="col-header" aria-hidden="true">
    <div class="col-header-inner" style:width={totalWidth + 'px'} style:transform={'translateX(' + -scrollLeft + 'px)'}>
      {#each visibleCols as c (c)}
        {#if interactiveHeaders}
          <div
            class="ch {colHeaderMarks?.(c) ?? ''}"
            role="columnheader"
            tabindex="-1"
            style:left={left(c) + 'px'}
            style:width={width(c) + 'px'}
            onmousedown={(e) => onheaderdown?.(e, 'col', c)}
            onmouseenter={() => onheaderenter?.('col', c)}
          >
            {columnLabel(c)}
          </div>
        {:else}
          <div class="ch {colHeaderMarks?.(c) ?? ''}" style:left={left(c) + 'px'} style:width={width(c) + 'px'}>
            {columnLabel(c)}
          </div>
        {/if}
      {/each}
    </div>
  </div>

  <div class="row-header" aria-hidden="true">
    <div class="row-header-inner" style:height={totalHeight + 'px'} style:transform={'translateY(' + -scrollTop + 'px)'}>
      {#each visibleRows as r (r)}
        {@const h = rowHeader(r)}
        {#if interactiveHeaders}
          <div
            class="rh {h.marks}"
            role="rowheader"
            tabindex="-1"
            style:top={top(r) + 'px'}
            style:height={height(r) + 'px'}
            title={h.title}
            onmousedown={(e) => onheaderdown?.(e, 'row', r)}
            onmouseenter={() => onheaderenter?.('row', r)}
          >
            {h.text}
          </div>
        {:else}
          <div class="rh {h.marks}" style:top={top(r) + 'px'} style:height={height(r) + 'px'} title={h.title}>
            {h.text}
          </div>
        {/if}
      {/each}
    </div>
  </div>

  <div
    class="viewport"
    role="grid"
    tabindex="-1"
    aria-label={label}
    bind:this={viewport}
    bind:clientWidth={viewportWidth}
    bind:clientHeight={viewportHeight}
    onscroll={handleScroll}
  >
    <!-- 押した・動かした・右クリックした位置から行と列を引く（埋め行・結合セルでも同じに扱う） -->
    <div
      class="canvas"
      role="presentation"
      style:width={totalWidth + 'px'}
      style:height={totalHeight + 'px'}
      bind:this={canvas}
      onmousedown={(e) => onmousedown?.(e, () => hit(e))}
      onmousemove={(e) => onmousemove?.(e, () => hit(e))}
      oncontextmenu={(e) => oncontextmenu?.(e, () => hit(e))}
      ondblclick={(e) => ondblclick?.(e, () => hit(e))}
    >
      {#each visibleRows as r (r)}
        {@const row = rowView(r)}
        {#if row !== null}
          {#if row.tone !== null}
            <div class="row-tone {row.tone}" style:top={top(r) + 'px'} style:height={height(r) + 'px'}></div>
          {/if}
          {#if row.cells}
            {#each visibleCols as c (c)}
              {#if !covered.has(r + ':' + c)}
                {@const cell = cellView(r, c)}
                <div
                  class="cell {cell.marks}"
                  class:filled={cell.css.filled}
                  role="gridcell"
                  tabindex="-1"
                  style={cell.css.text}
                  style:top={top(r) + 'px'}
                  style:left={left(c) + 'px'}
                  style:width={width(c) + 'px'}
                  style:height={height(r) + 'px'}
                  title={cell.title}
                >
                  {cell.text}
                </div>
              {/if}
            {/each}
          {/if}
        {/if}
      {/each}

      {#each shownMerges as m (m.r1 + ':' + m.c1)}
        {@const cell = mergeView?.(m) ?? null}
        {#if cell !== null}
          {@const box = rectOf(rowOffsets, colOffsets, m)}
          <div
            class="cell {cell.marks}"
            class:filled={cell.css.filled}
            role="gridcell"
            tabindex="-1"
            style={cell.css.text}
            style:top={box.top + 'px'}
            style:left={box.left + 'px'}
            style:width={box.width + 'px'}
            style:height={box.height + 'px'}
            title={cell.title}
          >
            {cell.text}
          </div>
        {/if}
      {/each}

      {#each ranges as range, i (i)}
        {@const box = rangeBox(range)}
        <div
          class="range"
          aria-hidden="true"
          style:top={box.top + 'px'}
          style:left={box.left + 'px'}
          style:width={box.width + 'px'}
          style:height={box.height + 'px'}
        ></div>
      {/each}

      {#if editing !== null && editing.row < rowCount}
        <CellEditor
          value={editing.value}
          box={rangeBox({ r1: editing.row, c1: editing.col, r2: editing.row, c2: editing.col })}
          oncommit={oneditcommit}
          oncancel={oneditcancel}
        />
      {/if}

      {#if selectionBox !== null}
        <div
          class="selection"
          aria-hidden="true"
          style:top={selectionBox.top + 'px'}
          style:left={selectionBox.left + 'px'}
          style:width={selectionBox.width + 'px'}
          style:height={selectionBox.height + 'px'}
        ></div>
      {/if}
    </div>
  </div>
</div>

<style>
  .grid {
    display: grid;
    grid-template-columns: var(--row-header) minmax(0, 1fr);
    grid-template-rows: var(--col-header) minmax(0, 1fr);
    min-width: 0;
    min-height: 0;
    background: var(--app-excel-paper);
    color: var(--app-excel-ink);
    font-family: var(--app-font-ui);
    font-size: 12px;
  }

  .corner {
    background: var(--app-bg-raised);
    border-right: 1px solid var(--app-border-strong);
    border-bottom: 1px solid var(--app-border-strong);
  }

  .col-header,
  .row-header {
    position: relative;
    overflow: hidden;
    background: var(--app-bg-raised);
    color: var(--app-text-secondary);
  }

  .col-header {
    border-bottom: 1px solid var(--app-border-strong);
  }

  .row-header {
    border-right: 1px solid var(--app-border-strong);
  }

  .col-header-inner,
  .row-header-inner {
    position: absolute;
    inset: 0 auto auto 0;
    will-change: transform;
  }

  .row-header-inner {
    width: 100%;
  }

  .col-header-inner {
    height: 100%;
  }

  .viewport {
    position: relative;
    overflow: auto;
    min-width: 0;
    min-height: 0;
    outline: none;
  }

  .canvas {
    position: relative;
  }

  /* ---- 見出し・行の地・セルの土台 ---- */

  .ch,
  .rh {
    position: absolute;
    box-sizing: border-box;
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    white-space: nowrap;
    font-size: 11px;
  }

  .ch {
    top: 0;
    height: 100%;
    border-right: 1px solid var(--app-border-subtle);
  }

  .rh {
    left: 0;
    width: 100%;
    border-bottom: 1px solid var(--app-border-subtle);
  }

  .row-tone {
    position: absolute;
    left: 0;
    right: 0;
    box-sizing: border-box;
  }

  /*
   * セルは縦向きの flex の箱にして、縦の配置（Excel の既定は下寄せ）を justify-content で表す。
   * 横の配置・色・罫線などの書式は、検証済みの値だけで組んだ style 属性で上書きする（lib/excelStyle.ts）。
   */
  .cell {
    position: absolute;
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
    padding: 0 3px;
    border-right: 1px solid var(--app-excel-grid-line);
    border-bottom: 1px solid var(--app-excel-grid-line);
    overflow: hidden;
    white-space: pre;
    text-overflow: clip;
    font-size: var(--cell-font);
    line-height: 1.25;
    cursor: cell;
    user-select: none;
  }

  /* ---- 比較のグリッドの印（決定 33・34） ---- */

  .rh.changed {
    color: var(--app-text-modified);
    font-weight: 700;
  }

  .rh.added {
    color: var(--app-text-added);
    font-weight: 700;
  }

  .rh.removed {
    color: var(--app-text-removed);
    font-weight: 700;
  }

  /* 非表示の行・列は見出しに斜体と下線で印を付ける（隠したままにしないものがあるため） */
  .rh.hidden-row,
  .ch.hidden-col {
    font-style: italic;
    text-decoration: underline dotted;
  }

  /* 比較のグリッドの行の地（追加・削除・埋め行）。プレビューの未決定の行の地には線を引かない */
  .row-tone.added,
  .row-tone.removed,
  .row-tone.filler {
    border-bottom: 1px solid var(--app-excel-grid-line);
  }

  .row-tone.added {
    background: var(--app-excel-added-bg);
  }

  .row-tone.removed {
    background: var(--app-excel-removed-bg);
  }

  /* 片側に無い行。行を揃えるために挟んだ隙間であることを斜線で示す */
  .row-tone.filler {
    background: repeating-linear-gradient(
      -45deg,
      var(--app-excel-filler-bg),
      var(--app-excel-filler-bg) 6px,
      var(--app-excel-filler-stripe) 6px,
      var(--app-excel-filler-stripe) 12px
    );
  }

  .cell.merged {
    background: var(--app-excel-paper);
    z-index: 1;
  }

  /*
   * 変わったセル。塗りの無いセルは黄色の地、塗りのあるセルは塗りを残して枠だけを重ねる
   * （書式の色を消すと、元の見た目と比べられなくなる）。
   */
  .cell.changed {
    box-shadow: inset 0 0 0 2px var(--app-excel-changed-outline);
  }

  .cell.changed:not(.filled) {
    background: var(--app-excel-changed-bg);
  }

  /* 採り方の印（決定 34）。採る側は太い枠、採らない側は薄く消し線、未決定は点線の枠 */
  .cell.picked {
    box-shadow: inset 0 0 0 3px var(--app-text-added);
  }

  .cell.rejected {
    opacity: 0.45;
    text-decoration: line-through;
  }

  /* 未決定のセル（比較・プレビューで同じ印） */
  .cell.undecided {
    outline: 2px dashed var(--app-text-conflict);
    outline-offset: -2px;
  }

  .row-tone.picked {
    box-shadow: inset 4px 0 0 var(--app-text-added);
  }

  .row-tone.rejected {
    opacity: 0.45;
  }

  /* 未決定の行（比較・プレビューで同じ印） */
  .row-tone.undecided {
    box-shadow: inset 4px 0 0 var(--app-text-conflict);
  }

  /* 選んでいる範囲（Excel と同じく薄い塗り）。行番号・列番号も強調する */
  .range {
    position: absolute;
    box-sizing: border-box;
    background: color-mix(in srgb, var(--app-excel-selection) 14%, transparent);
    border: 1px solid var(--app-excel-selection);
    pointer-events: none;
    z-index: 2;
  }

  .ch.in-range,
  .rh.in-range {
    background: color-mix(in srgb, var(--app-excel-selection) 22%, transparent);
  }

  /* 押せる見出し（比較のグリッド）は矢印のまま（文字の上でも I の形にしない） */
  .ch[role='columnheader'],
  .rh[role='rowheader'] {
    cursor: default;
  }

  /* 両方を採用した所（docs/07 7.2）。両側とも残るので、両側に同じ印 */
  .cell.both {
    box-shadow: inset 0 0 0 3px var(--app-text-added);
    outline: 1px dashed var(--app-accent);
    outline-offset: -5px;
  }

  .row-tone.both {
    box-shadow: inset 4px 0 0 var(--app-accent);
  }

  /* 打った値で決めたセル（docs/07 7.1。比較・プレビューで同じ印） */
  .cell.edited {
    box-shadow: inset 0 0 0 3px var(--app-accent);
  }

  .selection {
    position: absolute;
    box-sizing: border-box;
    border: 2px solid var(--app-excel-selection);
    pointer-events: none;
    z-index: 2;
  }

  /* ---- マージ後のプレビューの印（docs/07 7.3） ---- */

  .rh.undecided {
    color: var(--app-text-conflict);
    font-weight: 700;
  }

  .rh.selected {
    background: color-mix(in srgb, var(--app-excel-selection) 22%, transparent);
  }

  /* 相手側から採ったセル・行（自分側から採った所は印なし） */
  .cell.theirs {
    box-shadow: inset 0 0 0 2px var(--app-text-added);
  }

  .cell.selected-row {
    background-image: linear-gradient(
      color-mix(in srgb, var(--app-excel-selection) 10%, transparent),
      color-mix(in srgb, var(--app-excel-selection) 10%, transparent)
    );
  }
</style>

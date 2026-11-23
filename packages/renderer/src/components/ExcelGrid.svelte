<script lang="ts">
  /*
   * Excel 差分モード（決定 33）のグリッド 1 枚（旧版または新版。未マージなら自分側または相手側）。
   *
   * **幾何は新旧で同一**（main から来る ExcelSheetLayoutDto を共有する）ので、行の高さ・列の幅の
   * 累積和は親（ExcelPane）が 1 回だけ作って両方に渡す。スクロールの同期も親が受け持つ
   * （このグリッドは自分のスクロール位置を親へ知らせるだけ）。側ごとに違う値（行番号・結合・書式）は
   * `layout[side]` から読む。
   *
   * 描くのは骨格（ExcelGridFrame。マージ後のプレビューと共有）で、ここは「その側の何を描くか」の材料
   * （lib/excelGridView.ts）と、押す・ドラッグ・右クリック・ダブルクリックの扱いだけを持つ。
   */
  import type { ExcelRowDto, ExcelSheetLayoutDto } from '@feathertree/ipc';
  import ExcelGridFrame from './ExcelGridFrame.svelte';
  import { mergeRects } from '../lib/excelGrid.js';
  import type { CellRange } from '../lib/excelConflict.js';
  import type { ExcelSelection } from '../lib/excelState.svelte.js';
  import {
    compareCellView,
    compareColHeaderMarks,
    compareMergeView,
    compareRowHeader,
    compareRowView,
    type ChoiceOf,
    type GridSide,
  } from '../lib/excelGridView.js';

  interface Props {
    side: GridSide;
    layout: ExcelSheetLayoutDto;
    rowOffsets: Float64Array;
    colOffsets: Float64Array;
    rowHeaderWidth: number;
    rows: ReadonlyMap<number, ExcelRowDto>;
    selection: ExcelSelection | null;
    /** このグリッドの本体（スクロールする要素）。親がスクロールを写すのに使う。 */
    viewport?: HTMLDivElement | null;
    onscroll: (top: number, left: number) => void;
    onneed: (start: number, end: number) => void;
    /** 左ボタンを押した（セル・行番号・列番号）。Shift / Ctrl は範囲の広げ方（docs/07 7.1）。 */
    onpointer: (kind: 'cell' | 'row' | 'col', row: number, col: number, mods: { shift: boolean; ctrl: boolean }) => void;
    /** 押したまま入った（ドラッグで範囲を伸ばす）。 */
    onpointerenter: (kind: 'cell' | 'row' | 'col', row: number, col: number) => void;
    /** 右クリック。画面の座標を添える（メニューを出す位置）。 */
    oncontext?: ((row: number, col: number, x: number, y: number) => void) | undefined;
    /** ダブルクリック（セルの編集を始める）。 */
    ondblcell?: (row: number, col: number) => void;
    /** 選んでいる範囲（左右で共有）。 */
    ranges?: readonly CellRange[];
    /** このグリッドで編集中のセル。 */
    editing?: { readonly row: number; readonly col: number; readonly value: string } | null;
    oneditcommit?: (value: string) => void;
    oneditcancel?: () => void;
    /**
     * 未マージでセル単位に採れるとき（決定 34）: 揃えた座標の採り方（自分側・相手側・未決定）。
     * 採った側のセルに印を付け、採らなかった側を薄くする。null なら印を出さない。
     */
    choiceOf?: ChoiceOf;
  }

  let {
    side,
    layout,
    rowOffsets,
    colOffsets,
    rowHeaderWidth,
    rows,
    selection,
    viewport = $bindable(null),
    onscroll,
    onneed,
    onpointer,
    onpointerenter,
    oncontext,
    ondblcell,
    ranges = [],
    editing = null,
    oneditcommit,
    oneditcancel,
    choiceOf = null,
  }: Props = $props();

  const merges = $derived(mergeRects(layout[side].merges));

  function mods(e: MouseEvent): { shift: boolean; ctrl: boolean } {
    return { shift: e.shiftKey, ctrl: e.ctrlKey || e.metaKey };
  }

  /** 左ボタンで押した。文字の選択（ブラウザの既定）を止め、キーボードの打鍵を受けられるよう本体に焦点を置く。 */
  function down(e: MouseEvent, kind: 'cell' | 'row' | 'col', row: number, col: number): void {
    if (e.button !== 0) return;
    e.preventDefault();
    viewport?.focus();
    onpointer(kind, row, col, mods(e));
  }

  let lastHover = { row: -1, col: -1 };
</script>

<ExcelGridFrame
  {rowOffsets}
  {colOffsets}
  {rowHeaderWidth}
  fontPt={layout[side].defaultFontPt}
  label={side === 'old' ? '旧版のシート' : '新版のシート'}
  bind:viewport
  interactiveHeaders
  colHeaderMarks={(c) => compareColHeaderMarks(layout, c, ranges)}
  rowHeader={(r) => compareRowHeader(layout, side, r, ranges)}
  rowView={(r) => compareRowView(layout, side, r, choiceOf)}
  cellView={(r, c) => compareCellView(layout, side, rows.get(r), r, c, choiceOf)}
  {merges}
  mergeView={(m) => compareMergeView(layout, side, rows.get(m.r1), m)}
  {ranges}
  {selection}
  {editing}
  {oneditcommit}
  {oneditcancel}
  {onscroll}
  onrange={onneed}
  onmousedown={(e, hit) => {
    const at = hit();
    if (at !== null) down(e, 'cell', at.row, at.col);
  }}
  onmousemove={(e, hit) => {
    if ((e.buttons & 1) === 0) return;
    const at = hit();
    if (at !== null && (at.row !== lastHover.row || at.col !== lastHover.col)) {
      lastHover = at;
      onpointerenter('cell', at.row, at.col);
    }
  }}
  oncontextmenu={(e, hit) => {
    const at = hit();
    if (at === null || oncontext === undefined) return;
    e.preventDefault();
    oncontext(at.row, at.col, e.clientX, e.clientY);
  }}
  ondblclick={(_e, hit) => {
    const at = hit();
    if (at !== null) ondblcell?.(at.row, at.col);
  }}
  onheaderdown={(e, kind, index) => (kind === 'col' ? down(e, 'col', 0, index) : down(e, 'row', index, 0))}
  onheaderenter={(kind, index) => (kind === 'col' ? onpointerenter('col', 0, index) : onpointerenter('row', index, 0))}
/>

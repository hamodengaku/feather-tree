<script lang="ts">
  /*
   * マージ後のプレビュー（docs/07-xlsx-cell-merge.md 7.3）。左右のグリッドの下に出すグリッド。
   * 打った値を受け取る版のセルは、ダブルクリックで手で編集できる。
   *
   * 行の並びは @feathertree/domain の planSheet（書き込みと同じもの）。セルの値・書式は左右のグリッドが
   * 読んだ行（揃えた行のページ）から、その行・セルで採った側を引く（lib/excelGridView.ts の previewCell）。
   * 行番号は書き込み後のもの。
   *
   * 列の幅は上と同じ累積和を使い、横のスクロールは親が上と同期させる。縦は行の並びが違うので同期しない
   * （上でセルを選ぶと、親が focusRow でこちらを対応する行へ動かす）。行の高さは上と同じ（非表示の行は高さ 0 で
   * 描かない）。結合セルは描かない。描くのは骨格（ExcelGridFrame。上のグリッドと共有）。
   */
  import type { PlanRow } from '@feathertree/domain';
  import type { ExcelRowDto, ExcelSheetLayoutDto } from '@feathertree/ipc';
  import { untrack } from 'svelte';
  import { buildOffsets } from '@feathertree/base-ui';
  import ExcelGridFrame from './ExcelGridFrame.svelte';
  import {
    previewCell,
    previewCellView,
    previewRowHeader,
    previewRowView,
    previewSide,
    type GridSide,
  } from '../lib/excelGridView.js';

  interface Props {
    layout: ExcelSheetLayoutDto;
    previewRows: readonly PlanRow[];
    rows: ReadonlyMap<number, ExcelRowDto>;
    /** 揃えた行ごとの高さ（上のグリッドと同じ。非表示の行は 0）。 */
    rowHeights: Float64Array;
    colOffsets: Float64Array;
    rowHeaderWidth: number;
    /** 選んでいる揃えた行（強調する）。 */
    selectedAligned: number | null;
    /** この位置（プレビューの添字）が見えるように動かす。seq が変わるたびに 1 回だけ効く。 */
    focusRow: { readonly index: number; readonly seq: number } | null;
    viewport?: HTMLDivElement | null;
    onscroll: (left: number) => void;
    /** 揃えた行 [start, end) の中身が要る（上のグリッドと同じページの取り方）。 */
    onneed: (start: number, end: number) => void;
    onselect: (aligned: number, col: number) => void;
    /** ダブルクリックで編集を始める（打った値を受け取る版のセルだけ）。side はそのセルに出ている側。 */
    ondblcell?: (index: number, aligned: number, col: number, side: GridSide) => void;
    /** プレビューで編集中のセル。 */
    editing?: { readonly index: number; readonly col: number; readonly value: string } | null;
    oneditcommit?: (value: string) => void;
    oneditcancel?: () => void;
  }

  let {
    layout,
    previewRows,
    rows,
    rowHeights,
    colOffsets,
    rowHeaderWidth,
    selectedAligned,
    focusRow,
    viewport = $bindable(null),
    onscroll,
    onneed,
    onselect,
    ondblcell,
    editing = null,
    oneditcommit,
    oneditcancel,
  }: Props = $props();

  const rowOffsets = $derived(buildOffsets(previewRows.map((r) => rowHeights[r.aligned] ?? 20)));

  /**
   * 見えているプレビューの行 [k1, k2) の中身を取りに行く（揃えた行の範囲で頼む）。
   * 骨格は見えている範囲だけを依存にして呼ぶ（行の並びが変わっただけでは頼み直さない）。
   */
  function need(k1: number, k2: number): void {
    let lo = Infinity;
    let hi = -Infinity;
    for (let k = k1; k < k2; k += 1) {
      const a = previewRows[k]?.aligned;
      if (a === undefined) continue;
      lo = Math.min(lo, a);
      hi = Math.max(hi, a);
    }
    if (lo <= hi) onneed(lo, hi + 1);
  }

  // 上のグリッドで選んだ行へ移る（見えていなければ上から 1/3 の位置へ）
  let handledFocus = 0;
  $effect(() => {
    const f = focusRow;
    const el = viewport;
    if (f === null || el === null || f.seq === handledFocus) return;
    handledFocus = f.seq;
    untrack(() => {
      const top = rowOffsets[f.index] ?? 0;
      const bottom = rowOffsets[f.index + 1] ?? top;
      if (top < el.scrollTop || bottom > el.scrollTop + el.clientHeight) el.scrollTop = Math.max(0, top - el.clientHeight / 3);
    });
  });
</script>

<ExcelGridFrame
  {rowOffsets}
  {colOffsets}
  {rowHeaderWidth}
  fontPt={layout.old.defaultFontPt}
  label="マージ後のプレビュー"
  bind:viewport
  rowHeader={(k) => previewRowHeader(previewRows[k], k, selectedAligned)}
  rowView={(k) => previewRowView(previewRows[k])}
  cellView={(k, c) => {
    const pr = previewRows[k] as PlanRow;
    return previewCellView(layout, pr, rows.get(pr.aligned), c, selectedAligned);
  }}
  editing={editing === null ? null : { row: editing.index, col: editing.col, value: editing.value }}
  {oneditcommit}
  {oneditcancel}
  onscroll={(_top, left) => onscroll(left)}
  onrange={need}
  onmousedown={(e, hit) => {
    if (e.button !== 0) return;
    const at = hit();
    const pr = at === null ? undefined : previewRows[at.row];
    if (at !== null && pr !== undefined) onselect(pr.aligned, at.col);
  }}
  ondblclick={(_e, hit) => {
    const at = hit();
    const pr = at === null ? undefined : previewRows[at.row];
    if (at === null || pr === undefined || ondblcell === undefined || !pr.receivesEdits) return;
    const cell = previewCell(pr, rows.get(pr.aligned), at.col);
    ondblcell(at.row, pr.aligned, at.col, cell?.side ?? previewSide(pr));
  }}
/>

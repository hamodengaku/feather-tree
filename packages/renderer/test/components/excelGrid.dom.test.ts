import { fireEvent, render } from '@testing-library/svelte';
import { flushSync } from 'svelte';
import { describe, expect, it, vi } from 'vitest';
import type { PlanRow } from '@feathertree/domain';
import type { ExcelRowDto, ExcelSheetLayoutDto } from '@feathertree/ipc';
import { buildOffsets } from '@feathertree/base-ui';
import ExcelGrid from '../../src/components/ExcelGrid.svelte';
import ExcelPreviewGrid from '../../src/components/ExcelPreviewGrid.svelte';
import type { ChoiceMark } from '../../src/lib/excelGridView.js';

/*
 * Excel のグリッド（決定 33・34、docs/07 7 章）。骨格（ExcelGridFrame）は 1 つで、左右の比較のグリッド（ExcelGrid）と
 * マージ後のプレビュー（ExcelPreviewGrid）はそこへ渡す材料だけが違う。見るのは:
 *   - 側ごとのセル（layout[side] の行番号・結合・書式で描く）
 *   - 行の状態（変更・追加・削除・埋め行）の印、結合セル、採り方の印
 *   - 押した位置の行・列を口へ渡すこと（結合の中なら左上、見出しは行・列の単位）
 *   - プレビューの印（相手側から・手入力・未決定）と、編集の口
 *
 * happy-dom はレイアウトをしない（器の大きさは 0、キャンバスの左上は 0,0）。見えている範囲は前後の余白（行 3・列 2）
 * だけになるので、表は 4 行 × 3 列に収める。押す位置はキャンバスの左上からの画素で与える。
 */

const ROW = 20;
const COL = 64;

/**
 * 揃えた行 4 つ。0 = 同じ、1 = 変更（B 列）、2 = 新側で追加（旧側に無い）、3 = 旧側で削除（新側に無い）。
 * 旧側は A1:B1 を結合している。
 */
function layout(over: Partial<ExcelSheetLayoutDto> = {}): ExcelSheetLayoutDto {
  return {
    token: 't',
    sheet: 0,
    rowCount: 4,
    rowState: [0, 1, 2, 3],
    rowHeight: [ROW, ROW, ROW, ROW],
    rowHidden: [0, 0, 0, 0],
    colCount: 3,
    colWidth: [COL, COL, COL],
    colHidden: [0, 0, 0],
    changedRows: [1, 2, 3],
    frozen: null,
    old: {
      row: [0, 1, -1, 2],
      merges: [0, 0, 0, 1],
      styles: [],
      defaultFontPt: 11,
      rowStyle: [-1, -1, -1, -1],
      colStyle: [-1, -1, -1],
    },
    new: {
      row: [0, 1, 2, -1],
      merges: [],
      styles: [],
      defaultFontPt: 11,
      rowStyle: [-1, -1, -1, -1],
      colStyle: [-1, -1, -1],
    },
    ...over,
  };
}

const side = (row: number, texts: readonly string[]) => ({
  row,
  cols: texts.map((_, i) => i),
  text: [...texts],
  kind: texts.map(() => 2),
  style: texts.map(() => 0),
});

const ROWS: ReadonlyMap<number, ExcelRowDto> = new Map<number, ExcelRowDto>([
  [0, { old: side(0, ['見出し', '', '旧C1']), new: side(0, ['見出し', '新B1', '新C1']), changedCols: [] }],
  [1, { old: side(1, ['剣', '1000']), new: side(1, ['剣', '1200']), changedCols: [1] }],
  [2, { old: null, new: side(2, ['盾', '500']), changedCols: [0, 1] }],
  [3, { old: side(2, ['弓', '300']), new: null, changedCols: [0, 1] }],
]);

const offsets = (n: number, size: number): Float64Array => buildOffsets(Array.from({ length: n }, () => size));

function compareGrid(props: { side: 'old' | 'new'; choiceOf?: ((row: number, col: number) => ChoiceMark) | null }) {
  const handlers = {
    onscroll: vi.fn(),
    onneed: vi.fn<(start: number, end: number) => void>(),
    onpointer: vi.fn(),
    onpointerenter: vi.fn(),
    oncontext: vi.fn(),
    ondblcell: vi.fn(),
  };
  const result = render(ExcelGrid, {
    props: {
      layout: layout(),
      rowOffsets: offsets(4, ROW),
      colOffsets: offsets(3, COL),
      rowHeaderWidth: 40,
      rows: ROWS,
      selection: null,
      ...handlers,
      ...props,
    },
  });
  flushSync();
  const canvas = result.container.querySelector<HTMLDivElement>('.canvas');
  if (canvas === null) throw new Error('キャンバスが描かれていない');
  return { ...result, canvas, ...handlers };
}

/** 揃えた行 row・列 col にあるセル（style の位置で探す）。 */
function cellAt(container: HTMLElement, row: number, col: number): HTMLElement | undefined {
  return [...container.querySelectorAll<HTMLElement>('[role="gridcell"]')].find(
    (el) => el.style.top === `${String(row * ROW)}px` && el.style.left === `${String(col * COL)}px`,
  );
}

function rowHeaderTexts(container: HTMLElement): string[] {
  return [...container.querySelectorAll<HTMLElement>('.rh')].map((el) => el.textContent?.trim() ?? '');
}

/** キャンバスの (x, y) 画素の位置を押す。 */
const at = (row: number, col: number) => ({ clientX: col * COL + COL / 2, clientY: row * ROW + ROW / 2 });

describe('比較のグリッド（ExcelGrid）', () => {
  it('その側の行のセルを描き、行見出しはその側の行番号（無い側は空）', () => {
    const neu = compareGrid({ side: 'new' });
    expect(cellAt(neu.container, 1, 1)?.textContent?.trim()).toBe('1200');
    expect(cellAt(neu.container, 2, 0)?.textContent?.trim()).toBe('盾');
    expect(rowHeaderTexts(neu.container)).toEqual(['1', '2', '3', '']);
    expect(neu.container.querySelector('[role="grid"]')?.getAttribute('aria-label')).toBe('新版のシート');
    neu.unmount();

    const old = compareGrid({ side: 'old' });
    expect(cellAt(old.container, 1, 1)?.textContent?.trim()).toBe('1000');
    expect(cellAt(old.container, 3, 0)?.textContent?.trim()).toBe('弓');
    expect(rowHeaderTexts(old.container)).toEqual(['1', '2', '', '3']);
    // 文字のあるセルだけ title に全文を入れる
    expect(cellAt(old.container, 1, 0)?.getAttribute('title')).toBe('剣');
    expect(cellAt(old.container, 1, 2)?.hasAttribute('title')).toBe(false);
  });

  it('片側に無い行は埋め行（斜線の地だけでセルは描かない）。追加・削除・変更の行に印を付ける', () => {
    const old = compareGrid({ side: 'old' });
    expect(old.container.querySelectorAll('.row-tone.filler')).toHaveLength(1);
    expect(cellAt(old.container, 2, 0)).toBeUndefined();
    expect(old.container.querySelector<HTMLElement>('.row-tone.removed')?.style.top).toBe(`${String(3 * ROW)}px`);
    expect(old.container.querySelector('.row-tone.added')).toBeNull();
    const headers = [...old.container.querySelectorAll<HTMLElement>('.rh')];
    expect(headers[1]?.classList.contains('changed')).toBe(true);
    expect(headers[3]?.classList.contains('removed')).toBe(true);
    // 値の違うセルにだけ changed
    expect(cellAt(old.container, 1, 1)?.classList.contains('changed')).toBe(true);
    expect(cellAt(old.container, 1, 0)?.classList.contains('changed')).toBe(false);
    old.unmount();

    const neu = compareGrid({ side: 'new' });
    expect(neu.container.querySelector<HTMLElement>('.row-tone.added')?.style.top).toBe(`${String(2 * ROW)}px`);
    expect(neu.container.querySelectorAll('.row-tone.filler')).toHaveLength(1);
    expect(cellAt(neu.container, 3, 0)).toBeUndefined();
  });

  it('結合はその側のものだけを、左上のセルの値で範囲いっぱいに描く（覆われたセルは描かない）', () => {
    const old = compareGrid({ side: 'old' });
    const merged = old.container.querySelectorAll<HTMLElement>('.cell.merged');
    expect(merged).toHaveLength(1);
    expect(merged[0]?.textContent?.trim()).toBe('見出し');
    expect(merged[0]?.style.width).toBe(`${String(2 * COL)}px`);
    expect(merged[0]?.style.height).toBe(`${String(ROW)}px`);
    // 覆われたセル（B1）は単独では描かない。結合の外（C1）は描く
    expect(cellAt(old.container, 0, 1)).toBeUndefined();
    expect(cellAt(old.container, 0, 2)?.textContent?.trim()).toBe('旧C1');
    old.unmount();

    // 新側には結合が無いので、B1 を単独で描く
    const neu = compareGrid({ side: 'new' });
    expect(neu.container.querySelectorAll('.cell.merged')).toHaveLength(0);
    expect(cellAt(neu.container, 0, 1)?.textContent?.trim()).toBe('新B1');
  });

  it('セルを押すと揃えた行・列を口へ渡す。結合の中なら左上のセル。見出しは行・列の単位', async () => {
    const g = compareGrid({ side: 'old' });
    await fireEvent.mouseDown(g.canvas, { ...at(1, 1), button: 0, shiftKey: true });
    expect(g.onpointer).toHaveBeenLastCalledWith('cell', 1, 1, { shift: true, ctrl: false });

    await fireEvent.mouseDown(g.canvas, { ...at(0, 1), button: 0 });
    expect(g.onpointer).toHaveBeenLastCalledWith('cell', 0, 0, { shift: false, ctrl: false });

    // 右ボタンでは選ばない
    const calls = g.onpointer.mock.calls.length;
    await fireEvent.mouseDown(g.canvas, { ...at(2, 2), button: 2 });
    expect(g.onpointer.mock.calls.length).toBe(calls);

    const colHeaders = g.container.querySelectorAll<HTMLElement>('[role="columnheader"]');
    expect([...colHeaders].map((el) => el.textContent?.trim())).toEqual(['A', 'B', 'C']);
    const c = colHeaders[2];
    if (c === undefined) throw new Error('列見出し');
    await fireEvent.mouseDown(c, { button: 0, ctrlKey: true });
    expect(g.onpointer).toHaveBeenLastCalledWith('col', 0, 2, { shift: false, ctrl: true });

    const r = g.container.querySelectorAll<HTMLElement>('[role="rowheader"]')[3];
    if (r === undefined) throw new Error('行見出し');
    await fireEvent.mouseDown(r, { button: 0 });
    expect(g.onpointer).toHaveBeenLastCalledWith('row', 3, 0, { shift: false, ctrl: false });
    await fireEvent.mouseEnter(r);
    expect(g.onpointerenter).toHaveBeenLastCalledWith('row', 3, 0);
  });

  it('押したまま動かすとセルに入ったことを知らせる（同じセルの中では 1 回）。右クリック・ダブルクリックの口', async () => {
    const g = compareGrid({ side: 'new' });
    await fireEvent.mouseMove(g.canvas, { ...at(2, 1), buttons: 0 });
    expect(g.onpointerenter).not.toHaveBeenCalled();
    await fireEvent.mouseMove(g.canvas, { ...at(2, 1), buttons: 1 });
    await fireEvent.mouseMove(g.canvas, { ...at(2, 1), buttons: 1 });
    expect(g.onpointerenter).toHaveBeenCalledTimes(1);
    expect(g.onpointerenter).toHaveBeenLastCalledWith('cell', 2, 1);

    await fireEvent.contextMenu(g.canvas, { ...at(1, 2) });
    expect(g.oncontext).toHaveBeenLastCalledWith(1, 2, at(1, 2).clientX, at(1, 2).clientY);

    await fireEvent.dblClick(g.canvas, { ...at(1, 1) });
    expect(g.ondblcell).toHaveBeenLastCalledWith(1, 1);
  });

  it('見えている行の範囲を取りに行く口へ渡す', () => {
    const g = compareGrid({ side: 'new' });
    expect(g.onneed).toHaveBeenCalled();
    expect(g.onneed.mock.lastCall).toEqual([0, 4]);
  });

  it('未マージで採り方を決めた所に印を付ける（採る側・採らない側・未決定・両方）。違いの無いセルには付けない', () => {
    const choice = (row: number, col: number): ChoiceMark => {
      if (row === 1 && col === 1) return 'theirs';
      if (row === 2) return null;
      if (row === 3) return 'ours-theirs';
      return 'ours';
    };
    const neu = compareGrid({ side: 'new', choiceOf: choice });
    expect(cellAt(neu.container, 1, 1)?.classList.contains('picked')).toBe(true);
    expect(cellAt(neu.container, 1, 0)?.className).not.toMatch(/picked|rejected|undecided/);
    expect(cellAt(neu.container, 2, 1)?.classList.contains('undecided')).toBe(true);
    expect(neu.container.querySelector('.row-tone.added')?.classList.contains('undecided')).toBe(true);
    neu.unmount();

    const old = compareGrid({ side: 'old', choiceOf: choice });
    expect(cellAt(old.container, 1, 1)?.classList.contains('rejected')).toBe(true);
    expect(cellAt(old.container, 3, 0)?.classList.contains('both')).toBe(true);
    expect(old.container.querySelector('.row-tone.removed')?.classList.contains('both')).toBe(true);
  });

  it('選んでいる範囲・セルの枠と、編集中のセルの入力欄を描く', async () => {
    const oneditcommit = vi.fn();
    const g = compareGrid({ side: 'old' });
    await g.rerender({
      ranges: [{ r1: 1, c1: 0, r2: 9, c2: 9 }],
      selection: { row: 0, col: 1 },
      editing: { row: 1, col: 1, value: '1100' },
      oneditcommit,
    });
    flushSync();
    // 範囲はシートの外を切り詰める
    const range = g.container.querySelector<HTMLElement>('.range');
    expect(range?.style.height).toBe(`${String(3 * ROW)}px`);
    expect(range?.style.width).toBe(`${String(3 * COL)}px`);
    // 結合の中を選んでいれば、結合全体を囲む
    expect(g.container.querySelector<HTMLElement>('.selection')?.style.width).toBe(`${String(2 * COL)}px`);
    const input = g.container.querySelector<HTMLInputElement>('input.editor');
    expect(input?.value).toBe('1100');
    if (input === null) throw new Error('入力欄');
    await fireEvent.keyDown(input, { key: 'Enter' });
    expect(oneditcommit).toHaveBeenCalledWith('1100');
  });
});

// ---------------------------------------------------------------- マージ後のプレビュー

function plan(over: Partial<PlanRow> & { readonly aligned: number }): PlanRow {
  return {
    kind: 'same',
    side: 'ours',
    row: over.aligned,
    theirsRow: -1,
    theirsCols: new Set(),
    undecidedCols: new Set(),
    edits: new Map(),
    receivesEdits: true,
    wholeTheirs: false,
    ...over,
  };
}

/**
 * 書き込み後の行の並び。0 = 同じ、1 = 値の違う行（B 列は相手側、C 列は未決定）、2 = 片側にしか無い未決定の行、
 * 3 = 手入力のある行（打った値を受け取らない版）。
 */
const PREVIEW: readonly PlanRow[] = [
  plan({ aligned: 0 }),
  plan({ aligned: 1, kind: 'cells', theirsCols: new Set([1]), undecidedCols: new Set([2]) }),
  plan({ aligned: 2, kind: 'undecided', side: 'theirs' }),
  plan({ aligned: 3, kind: 'both', edits: new Map([[0, '手で直した']]), receivesEdits: false }),
];

const PREVIEW_ROWS: ReadonlyMap<number, ExcelRowDto> = new Map<number, ExcelRowDto>([
  [0, { old: side(0, ['見出し']), new: side(0, ['見出し']), changedCols: [] }],
  [1, { old: side(1, ['剣', '1000', '旧C']), new: side(1, ['剣', '1200', '新C']), changedCols: [1, 2] }],
  [2, { old: null, new: side(2, ['盾', '500']), changedCols: [0, 1] }],
  [3, { old: side(2, ['弓', '300']), new: null, changedCols: [0, 1] }],
]);

function previewGrid(props: { selectedAligned?: number | null } = {}) {
  const handlers = {
    onscroll: vi.fn(),
    onneed: vi.fn<(start: number, end: number) => void>(),
    onselect: vi.fn(),
    ondblcell: vi.fn(),
    oneditcommit: vi.fn(),
    oneditcancel: vi.fn(),
  };
  const result = render(ExcelPreviewGrid, {
    props: {
      layout: layout(),
      previewRows: PREVIEW,
      rows: PREVIEW_ROWS,
      rowHeights: new Float64Array([ROW, ROW, ROW, ROW]),
      colOffsets: offsets(3, COL),
      rowHeaderWidth: 40,
      selectedAligned: null,
      focusRow: null,
      ...handlers,
      ...props,
    },
  });
  flushSync();
  const canvas = result.container.querySelector<HTMLDivElement>('.canvas');
  if (canvas === null) throw new Error('キャンバスが描かれていない');
  return { ...result, canvas, ...handlers };
}

describe('マージ後のプレビュー（ExcelPreviewGrid）', () => {
  it('採った側のセルを描き、相手側から・手入力・未決定の印を付ける', () => {
    const g = previewGrid();
    expect(cellAt(g.container, 1, 0)?.textContent?.trim()).toBe('剣');
    expect(cellAt(g.container, 1, 0)?.className).not.toMatch(/theirs|edited|undecided/);
    expect(cellAt(g.container, 1, 1)?.textContent?.trim()).toBe('1200');
    expect(cellAt(g.container, 1, 1)?.classList.contains('theirs')).toBe(true);
    // 未決定の列は自分側のまま出す
    expect(cellAt(g.container, 1, 2)?.textContent?.trim()).toBe('旧C');
    expect(cellAt(g.container, 1, 2)?.classList.contains('undecided')).toBe(true);
    // 片側にしか無い未決定の行は、その行の側の値を出し、地と行見出しにも印
    expect(cellAt(g.container, 2, 0)?.textContent?.trim()).toBe('盾');
    expect(cellAt(g.container, 2, 0)?.classList.contains('undecided')).toBe(true);
    expect(g.container.querySelectorAll('.row-tone.undecided')).toHaveLength(1);
    expect(g.container.querySelectorAll<HTMLElement>('.rh')[2]?.classList.contains('undecided')).toBe(true);
    // 打った値
    expect(cellAt(g.container, 3, 0)?.textContent?.trim()).toBe('手で直した');
    expect(cellAt(g.container, 3, 0)?.classList.contains('edited')).toBe(true);
    // 結合は描かない（旧側に A1:B1 があっても）
    expect(g.container.querySelectorAll('.cell.merged')).toHaveLength(0);
    // 行番号は書き込み後のもの。見出しは押せない（読むだけ）
    expect(rowHeaderTexts(g.container)).toEqual(['1', '2', '3', '4']);
    expect(g.container.querySelectorAll('[role="columnheader"], [role="rowheader"]')).toHaveLength(0);
    expect(g.container.querySelector('[role="grid"]')?.getAttribute('aria-label')).toBe('マージ後のプレビュー');
  });

  it('選んでいる揃えた行を強調する', () => {
    const g = previewGrid({ selectedAligned: 1 });
    expect(cellAt(g.container, 1, 0)?.classList.contains('selected-row')).toBe(true);
    expect(cellAt(g.container, 0, 0)?.classList.contains('selected-row')).toBe(false);
    expect(g.container.querySelectorAll<HTMLElement>('.rh')[1]?.classList.contains('selected')).toBe(true);
  });

  it('押すと揃えた行・列で選ぶ。見えている行は揃えた行の範囲で取りに行く', async () => {
    const g = previewGrid();
    await fireEvent.mouseDown(g.canvas, { ...at(2, 1), button: 0 });
    expect(g.onselect).toHaveBeenLastCalledWith(2, 1);
    expect(g.onneed.mock.lastCall).toEqual([0, 4]);
  });

  it('ダブルクリックで編集を始めるのは打った値を受け取る版だけ。そのセルに出ている側を添える', async () => {
    const g = previewGrid();
    await fireEvent.dblClick(g.canvas, { ...at(1, 1) });
    expect(g.ondblcell).toHaveBeenLastCalledWith(1, 1, 1, 'new');
    await fireEvent.dblClick(g.canvas, { ...at(1, 0) });
    expect(g.ondblcell).toHaveBeenLastCalledWith(1, 1, 0, 'old');
    const calls = g.ondblcell.mock.calls.length;
    await fireEvent.dblClick(g.canvas, { ...at(3, 0) });
    expect(g.ondblcell.mock.calls.length).toBe(calls);
  });

  it('編集中のセルに入力欄を出し、Enter で決める・Esc で取り消す', async () => {
    const g = previewGrid();
    await g.rerender({ editing: { index: 1, col: 2, value: '直す' } });
    flushSync();
    const input = g.container.querySelector<HTMLInputElement>('input.editor');
    if (input === null) throw new Error('入力欄');
    expect(input.style.top).toBe(`${String(ROW)}px`);
    expect(input.style.left).toBe(`${String(2 * COL)}px`);
    await fireEvent.keyDown(input, { key: 'Escape' });
    expect(g.oneditcancel).toHaveBeenCalledTimes(1);
    await fireEvent.keyDown(input, { key: 'Enter' });
    expect(g.oneditcommit).toHaveBeenCalledWith('直す');
  });
});

import { describe, expect, it } from 'vitest';
import type { PlanRow } from '@feathertree/domain';
import type { ExcelCellStyleDto, ExcelRowDto, ExcelSheetSideLayoutDto } from '@feathertree/ipc';
import { pickMark, previewCell, sideCell, sideCellCss } from '../src/lib/excelGridView.js';

/*
 * グリッドの「何を描くか」の純関数（lib/excelGridView.ts）。描く骨格は DOM のテスト
 * （test/components/excelGrid.dom.test.ts）で見る。ここは側の選び方と書式の引き方。
 */

const style = (over: Partial<ExcelCellStyleDto>): ExcelCellStyleDto => ({
  bold: false,
  italic: false,
  underline: false,
  strike: false,
  color: null,
  sizePt: null,
  fill: null,
  borderTop: null,
  borderRight: null,
  borderBottom: null,
  borderLeft: null,
  horizontal: null,
  vertical: null,
  wrap: false,
  indent: 0,
  ...over,
});

const sideLayout = (over: Partial<ExcelSheetSideLayoutDto> = {}): ExcelSheetSideLayoutDto => ({
  row: [0, 1],
  merges: [],
  styles: [style({}), style({ fill: '#ff0000' }), style({ fill: '#00ff00' }), style({ fill: '#0000ff' })],
  defaultFontPt: 11,
  rowStyle: [2, -1],
  colStyle: [3, -1],
  ...over,
});

describe('側ごとの書式', () => {
  it('セル → 行 → 列 → 0 の順に効く書式を、その側の表から引く', () => {
    const l = sideLayout();
    expect(sideCellCss(l, 0, 0, { kind: 2, style: 1 }).text).toContain('background-color:#ff0000');
    // セルが無ければ行の書式、行にも無ければ列の書式
    expect(sideCellCss(l, 0, 0, null).text).toContain('background-color:#00ff00');
    expect(sideCellCss(l, 1, 0, null).text).toContain('background-color:#0000ff');
    expect(sideCellCss(l, 1, 1, null)).toEqual({ text: 'text-align:left', filled: false });
    // 数値は右寄せ（配置の「標準」）
    expect(sideCellCss(l, 1, 1, { kind: 1, style: 0 }).text).toBe('text-align:right');
  });

  it('既定の大きさはその側のもので比べる', () => {
    const l = sideLayout({ styles: [style({ sizePt: 14 })], defaultFontPt: 14, rowStyle: [-1, -1], colStyle: [-1, -1] });
    expect(sideCellCss(l, 0, 0, { kind: 2, style: 0 }).text).not.toContain('font-size');
    expect(sideCellCss({ ...l, defaultFontPt: 11 }, 0, 0, { kind: 2, style: 0 }).text).toContain('font-size:14pt');
  });

  it('片側の行から列のセルを引く（無ければ null）', () => {
    const s = { row: 0, cols: [0, 3], text: ['a', 'd'], kind: [2, 1], style: [0, 5] };
    expect(sideCell(s, 3)).toEqual({ text: 'd', kind: 1, style: 5 });
    expect(sideCell(s, 1)).toBeNull();
    expect(sideCell(null, 0)).toBeNull();
  });
});

describe('採り方の印', () => {
  it('採る側・採らない側・未決定・両方・手入力。違いの無い所と、採れないときは印なし', () => {
    const of = (v: 'ours' | 'theirs' | 'edit' | 'ours-theirs' | null) => () => v;
    expect(pickMark(of('ours'), 'old', 0, 0, true)).toBe('picked');
    expect(pickMark(of('ours'), 'new', 0, 0, true)).toBe('rejected');
    expect(pickMark(of('theirs'), 'new', 0, 0, true)).toBe('picked');
    expect(pickMark(of(null), 'old', 0, 0, true)).toBe('undecided');
    expect(pickMark(of('ours-theirs'), 'new', 0, 0, true)).toBe('both');
    expect(pickMark(of('edit'), 'old', 0, 0, true)).toBe('edited');
    expect(pickMark(of('ours'), 'old', 0, 0, false)).toBe('');
    expect(pickMark(null, 'old', 0, 0, true)).toBe('');
  });
});

describe('プレビューのセル', () => {
  const base: PlanRow = {
    kind: 'same',
    side: 'ours',
    aligned: 0,
    row: 0,
    theirsRow: 0,
    theirsCols: new Set(),
    undecidedCols: new Set(),
    edits: new Map(),
    receivesEdits: true,
    wholeTheirs: false,
  };
  const row: ExcelRowDto = {
    old: { row: 0, cols: [0, 1], text: ['旧A', '旧B'], kind: [2, 2], style: [1, 0] },
    new: { row: 0, cols: [0, 1], text: ['新A', '新B'], kind: [2, 2], style: [2, 0] },
    changedCols: [0, 1],
  };

  it('値の違う行は自分側を土台に、相手側を採った列だけ相手側（印 theirs）。未決定の列は自分側のまま印 undecided', () => {
    const pr: PlanRow = { ...base, kind: 'cells', theirsCols: new Set([0]), undecidedCols: new Set([1]) };
    expect(previewCell(pr, row, 0)).toEqual({ text: '新A', kind: 2, style: 2, side: 'new', mark: 'theirs' });
    expect(previewCell(pr, row, 1)).toEqual({ text: '旧B', kind: 2, style: 0, side: 'old', mark: 'undecided' });
  });

  it('打った値は書式だけ元のセルから引き、文字として出す（印 edited）', () => {
    const pr: PlanRow = { ...base, edits: new Map([[0, '直した']]) };
    expect(previewCell(pr, row, 0)).toEqual({ text: '直した', kind: 2, style: 1, side: 'old', mark: 'edited' });
  });

  it('両方を採用で足した相手側の版には印 theirs。相手側にしか無い行には付けない。行がまだ無ければ null', () => {
    const theirs: PlanRow = { ...base, kind: 'both', side: 'theirs' };
    expect(previewCell(theirs, row, 1)?.mark).toBe('theirs');
    expect(previewCell(theirs, { ...row, old: null }, 1)?.mark).toBe('');
    expect(previewCell(base, undefined, 0)).toBeNull();
    // 空のセルで印も無ければ描くものは無い
    expect(previewCell(base, row, 5)).toBeNull();
  });
});

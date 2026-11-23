import { describe, expect, it } from 'vitest';
import type { ExcelSheetLayoutDto, ExcelSheetSummaryDto } from '@feathertree/ipc';
import {
  alignedRowsOf,
  columnCollapsed,
  columnLabel,
  coveredCells,
  effectiveRowHeights,
  mergeRects,
  mirrorScroll,
  nextChangedRow,
  pagesFor,
  rowCollapsed,
  rowHeaderWidth,
  rowHiddenSomewhere,
  visibleMerges,
} from '../src/lib/excelGrid.js';
import { EXCEL_OPENABLE_EXTENSIONS, EXCEL_WORKBOOK_EXTENSIONS, isOpenableExcelPath, isRowDiffPath } from '../src/lib/excelPath.js';
import { sheetLabel, sheetNotice, sideNotice, workbookSummary } from '../src/lib/excelText.js';
import { boot, entry, gitFailed, settle, type FakeApi } from './fakeApi.js';

/*
 * Excel 差分モード（決定 33。state/excel.svelte.ts と lib/excelState.svelte.ts）。
 *   - モードに入るまで Excel 差分モードの読み取りを 1 度も呼ばない（差分モードでは行単位比較だけ。tree.test.ts）
 *   - モードに入るときはモードだけを書き、ブランチペインの畳みには触れない
 *   - 古い応答を捨てる（要件 E6）、diff-stale ならビューから取り直す
 *   - 作業ツリーの世代が進んだら、一覧と選んでいるファイルを取り直す（シート・選択は保つ）
 */

async function bootExcel(setup?: (fake: FakeApi) => void) {
  return boot((f) => {
    f.repo('s1').changes = [entry('data/item.xlsx'), entry('src/a.ts')];
    setup?.(f);
  });
}

describe('Excel 差分モードへ入る', () => {
  it('モードだけを書き、ブランチペインの畳みには触れない', async () => {
    const { shell, fake } = await bootExcel();
    const mark = fake.mark();
    await shell.enterExcelMode();
    expect(fake.calls.slice(mark).filter((c) => c.name === 'layout.update').map((c) => c.input)).toEqual([
      { patch: { viewMode: 'excel' } },
    ]);
    expect(shell.layout?.branchPaneCollapsed).toBe(false);
  });

  it('差分モードで選んでいた Excel を開いた状態で入る', async () => {
    const { shell } = await bootExcel();
    await shell.repo.tree.select({ path: 'data/item.xlsx', side: 'unstaged' });
    await shell.enterExcelMode();
    expect(shell.repo.excel.selectedPath).toBe('data/item.xlsx');
    expect(shell.repo.excel.view?.path).toBe('data/item.xlsx');
  });

  it('「Excel モードで開く」で指定のファイルを選んで入る', async () => {
    const { shell } = await bootExcel();
    await shell.openInExcelMode('data/new.xlsx');
    expect(shell.viewMode).toBe('excel');
    expect(shell.repo.excel.selectedPath).toBe('data/new.xlsx');
  });
});

describe('Excel 差分モードの読み込み', () => {
  it('入ると 一覧 → 最初に開けるファイル → ビュー → 変更のあるシート → 最初の変更 の順に取る', async () => {
    const { shell, fake } = await bootExcel();
    const mark = fake.mark();
    await shell.enterExcelMode();
    const excel = fake.since(mark).filter((n) => n.startsWith('excel.'));
    expect(excel.slice(0, 5)).toEqual(['excel.listFiles', 'excel.getView', 'excel.getSheet', 'excel.getRows', 'excel.getCell']);
    expect(shell.repo.excel.selectedPath).toBe('data/item.xlsx');
    expect(shell.repo.excel.sheet).toBe(1);
    expect(shell.repo.excel.selection).toEqual({ row: 1, col: 1 });
    expect(shell.repo.excel.scrollRequest?.row).toBe(1);
  });

  it('ensureRows はページ単位で 1 回だけ取りに行く', async () => {
    const { shell, fake } = await bootExcel();
    await shell.enterExcelMode();
    expect(fake.count('excel.getRows')).toBe(1);
    expect(shell.repo.excel.rows.get(1)?.new?.text).toEqual(['r1', '10']);
    const mark = fake.mark();
    shell.repo.excel.ensureRows(0, 5);
    shell.repo.excel.ensureRows(0, 5);
    await settle();
    expect(fake.since(mark)).not.toContain('excel.getRows');
  });

  it('シートを替えると行を捨てて取り直す', async () => {
    const { shell, fake } = await bootExcel();
    await shell.enterExcelMode();
    const mark = fake.mark();
    await shell.repo.excel.selectSheet(0);
    expect(shell.repo.excel.sheet).toBe(0);
    expect(shell.repo.excel.rows.size).toBe(0);
    expect(fake.since(mark)).toContain('excel.getSheet');
  });

  it('追い越されたビューの応答は捨てる', async () => {
    const { shell, fake } = await bootExcel();
    await shell.enterExcelMode();
    const slow = fake.gate('excel.getView');
    const first = shell.repo.excel.select('data/new.xlsx');
    await shell.repo.excel.select('data/item.xlsx');
    slow.resolve();
    await first;
    expect(shell.repo.excel.selectedPath).toBe('data/item.xlsx');
    expect(shell.repo.excel.view?.path).toBe('data/item.xlsx');
  });

  it('diff-stale ならビューから取り直し、シートは保つ', async () => {
    const { shell, fake } = await bootExcel();
    await shell.enterExcelMode();
    fake.repo('s1').excelStaleOnce = true;
    const mark = fake.mark();
    await shell.repo.excel.selectCell(2, 1);
    await settle();
    expect(fake.since(mark)).toContain('excel.getView');
    expect(shell.repo.excel.sheet).toBe(1);
    expect(shell.repo.excel.error).toBeNull();
  });

  it('次の変更 / 前の変更は変更行を巡回し、スクロールを依頼する', async () => {
    const { shell } = await bootExcel();
    await shell.enterExcelMode();
    const excel = shell.repo.excel;
    await excel.moveToChange(1);
    expect(excel.selection?.row).toBe(3);
    await excel.moveToChange(1);
    expect(excel.selection?.row).toBe(1);
    await excel.moveToChange(-1);
    expect(excel.selection?.row).toBe(3);
    expect(excel.scrollRequest?.row).toBe(3);
  });

  it('ビューの取得に失敗したら案内を出し、履歴にも残す（パネルは開かない）', async () => {
    const { shell } = await bootExcel((f) => {
      f.fail('excel.getView', gitFailed('Git LFS の処理に失敗しました'));
    });
    await shell.enterExcelMode();
    expect(shell.repo.excel.error?.message).toBe('Git LFS の処理に失敗しました');
    expect(shell.errorLog[0]?.message).toBe('Git LFS の処理に失敗しました');
    expect(shell.showCommandLog).toBe(false);
  });

  it('更新で一覧とビューを取り直し（diff は取らない）、シートは保つ', async () => {
    const { shell, fake } = await bootExcel();
    await shell.enterExcelMode();
    const mark = fake.mark();
    await shell.refresh('status');
    const after = fake.since(mark);
    expect(after).toContain('excel.listFiles');
    expect(after).toContain('excel.getView');
    expect(after).not.toContain('diff.get');
    expect(shell.repo.excel.sheet).toBe(1);
  });

  it('他のモードへ移ると重いものを手放し（main にも合図する）、戻ったら一覧を取り直す', async () => {
    const { shell, fake } = await bootExcel();
    await shell.enterExcelMode();
    await shell.setViewMode('log');
    expect(shell.repo.excel.view).toBeNull();
    expect(shell.repo.excel.layout).toBeNull();
    expect(shell.repo.excel.selectedPath).toBe('data/item.xlsx');
    expect(fake.count('excel.release')).toBe(1);

    const mark = fake.mark();
    await shell.enterExcelMode();
    expect(fake.since(mark)).toContain('excel.listFiles');
    expect(shell.repo.excel.view?.path).toBe('data/item.xlsx');
  });

  it('自動で選ぶのは開けるファイルだけ', async () => {
    const { shell, fake } = await bootExcel((f) => {
      f.repo('s1').excelFiles = [{ kind: 'ordinary', path: 'old.xls', staged: '.', worktree: 'M', openable: false }];
    });
    await shell.enterExcelMode();
    expect(shell.repo.excel.selectedPath).toBeNull();
    expect(fake.count('excel.getView')).toBe(0);
  });

  it('一覧から消えたファイルを選んでいたら、最初に開けるファイルを選び直す', async () => {
    const { shell, fake } = await bootExcel();
    await shell.openInExcelMode('gone.xlsx');
    expect(shell.repo.excel.selectedPath).toBe('data/item.xlsx');
    fake.repo('s1').excelFiles = [];
    await shell.repo.excel.loadFiles();
    expect(shell.repo.excel.selectedPath).toBeNull();
  });

  it('折り畳みの設定は Excel 一覧とブランチペインで別。幅は範囲に収める', async () => {
    const { shell } = await bootExcel();
    await shell.setExcelFileListCollapsed(true);
    expect(shell.layout?.excelFileListCollapsed).toBe(true);
    expect(shell.layout?.branchPaneCollapsed).toBe(false);
    await shell.setSize('excelFileListWidth', 50);
    expect(shell.layout?.excelFileListWidth).toBe(120);
  });

  it('タブごとに持つ。別のタブの Excel の状態は混ざらない', async () => {
    const { shell } = await bootExcel((f) => {
      f.repo('s2').excelFiles = [{ kind: 'ordinary', path: 'other.xlsx', staged: '.', worktree: 'M', openable: true }];
    });
    await shell.enterExcelMode();
    await shell.activate('s2');
    expect(shell.repo.excel.selectedPath).toBe('other.xlsx');
    await shell.activate('s1');
    expect(shell.repo.excel.selectedPath).toBe('data/item.xlsx');
    expect(shell.repo.excel.view?.path).toBe('data/item.xlsx');
  });
});

describe('グリッドの純関数', () => {
  const layout = (over: Partial<ExcelSheetLayoutDto> = {}): ExcelSheetLayoutDto => ({
    token: 't',
    sheet: 0,
    rowCount: 4,
    rowState: [0, 0, 2, 1],
    rowHeight: [20, 20, 30, 20],
    rowHidden: [0, 3, 0, 1],
    colCount: 2,
    colWidth: [64, 80],
    colHidden: [3, 1],
    changedRows: [2, 3],
    frozen: null,
    old: { row: [0, 1, -1, 2], merges: [], styles: [], defaultFontPt: 11, rowStyle: [], colStyle: [] },
    new: { row: [0, 1, 2, 3], merges: [], styles: [], defaultFontPt: 11, rowStyle: [], colStyle: [] },
    ...over,
  });

  it('両側で非表示かつ変更の無い行だけを隠す。変更を含む非表示の行は出す', () => {
    const l = layout();
    expect(rowCollapsed(l, 1, false)).toBe(true);
    expect(rowCollapsed(l, 3, false)).toBe(false);
    expect(rowCollapsed(l, 1, true)).toBe(false);
    expect([...effectiveRowHeights(l, false)]).toEqual([20, 0, 30, 20]);
    // 無い側の非表示の印は数えない（行 2 は旧側に無い。新側で非表示でなければ印なし）
    expect(rowHiddenSomewhere(l, 2)).toBe(false);
    expect(rowHiddenSomewhere(layout({ rowHidden: [0, 0, 1, 0] }), 2)).toBe(false);
    expect(rowHiddenSomewhere(layout({ rowHidden: [0, 0, 2, 0] }), 2)).toBe(true);
  });

  it('planSheet へ渡す行の対応は、側ごとのまとまりの row をそのまま使う', () => {
    const l = layout();
    expect(alignedRowsOf(l)).toEqual({ oldRow: [0, 1, -1, 2], newRow: [0, 1, 2, 3] });
  });

  it('両側で非表示の列だけを隠す', () => {
    const l = layout();
    expect(columnCollapsed(l, 0, false)).toBe(true);
    expect(columnCollapsed(l, 1, false)).toBe(false);
    expect(columnCollapsed(l, 0, true)).toBe(false);
  });

  it('スクロールの写しは違うときだけ', () => {
    expect(mirrorScroll({ top: 100, left: 5 }, { top: 100, left: 0 })).toEqual({ top: null, left: 5 });
    expect(mirrorScroll({ top: 100.2, left: 0 }, { top: 100, left: 0 })).toEqual({ top: null, left: null });
  });

  it('結合: 見えている範囲と交わるもの・覆われるセル', () => {
    const rects = mergeRects([0, 0, 1, 1, 10, 0, 10, 2]);
    expect(visibleMerges(rects, 0, 5, 0, 5)).toHaveLength(1);
    expect([...coveredCells(rects.slice(0, 1))].sort()).toEqual(['0:1', '1:0', '1:1']);
  });

  it('次の変更は端で折り返す。変更が無ければ null', () => {
    expect(nextChangedRow([2, 5, 9], null, 1)).toBe(2);
    expect(nextChangedRow([2, 5, 9], 5, 1)).toBe(9);
    expect(nextChangedRow([2, 5, 9], 9, 1)).toBe(2);
    expect(nextChangedRow([2, 5, 9], 2, -1)).toBe(9);
    expect(nextChangedRow([], 0, 1)).toBeNull();
  });

  it('列文字・行見出しの幅・ページ', () => {
    expect(columnLabel(0)).toBe('A');
    expect(columnLabel(27)).toBe('AB');
    expect(rowHeaderWidth(layout())).toBe(32);
    // 行見出しの幅は両側の行番号の大きいほうで決める（側ごとのまとまりの row から読む）
    const long = layout({ old: { ...layout().old, row: [0, 1, -1, 99_999] } });
    expect(rowHeaderWidth(long)).toBe(6 * 8 + 16);
    expect(pagesFor(0, 10)).toEqual([0]);
    expect(pagesFor(250, 600)).toEqual([0, 1, 2]);
    expect(pagesFor(5, 5)).toEqual([]);
  });
});

describe('対象ファイルと案内の文言', () => {
  it('拡張子の一覧は core と同じ（.xlsx / .xlsm / .xltx / .xltm / .csv）。ロックファイルは除く', () => {
    expect([...EXCEL_OPENABLE_EXTENSIONS]).toEqual(['.xlsx', '.xlsm', '.xltx', '.xltm', '.csv']);
    expect([...EXCEL_WORKBOOK_EXTENSIONS]).toEqual(['.xlsx', '.xlsm', '.xltx', '.xltm']);
    expect(isOpenableExcelPath('data/Book.XLSX')).toBe(true);
    expect(isOpenableExcelPath('data/~$Book.xlsx')).toBe(false);
    expect(isOpenableExcelPath('data/old.xls')).toBe(false);
  });

  it('CSV は Excel モードで開けるが、差分モードでは通常の diff のまま', () => {
    expect(isOpenableExcelPath('data/items.CSV')).toBe(true);
    expect(isRowDiffPath('data/items.csv')).toBe(false);
    expect(isRowDiffPath('Book.xlsx')).toBe(true);
  });

  const summary = (over: Partial<ExcelSheetSummaryDto> = {}): ExcelSheetSummaryDto => ({
    index: 0,
    oldName: 'a',
    newName: 'a',
    mark: 'same',
    renamed: false,
    kind: 'worksheet',
    hidden: false,
    oldProblem: null,
    newProblem: null,
    changedRows: 0,
    addedRows: 0,
    removedRows: 0,
    changedCells: 0,
    positional: false,
    columnsTruncated: false,
    ...over,
  });

  it('どの状態でも案内を出す（白い画面にしない）', () => {
    for (const state of [
      'absent',
      'lfs-pointer',
      'lfs-failed',
      'unavailable',
      'encrypted-or-legacy',
      'not-spreadsheet',
      'not-zip',
      'broken',
      'too-large',
      'locked',
      'empty',
    ] as const) {
      expect(sideNotice('old', state)).not.toBeNull();
    }
    expect(sideNotice('old', 'ok')).toBeNull();
    expect(sheetNotice('old', summary({ oldName: null }))).toContain('旧版にありません');
    expect(sheetNotice('new', summary({ kind: 'chartsheet' }))).toContain('グラフ');
    expect(sheetNotice('new', summary())).toBeNull();
  });

  it('シートの名前変更は「旧 → 新」', () => {
    expect(sheetLabel(summary({ oldName: 'x', newName: 'y', renamed: true }))).toBe('x → y');
  });

  it('ブックの一言', () => {
    const ok = { state: 'ok' as const, bytes: 1, detail: null };
    expect(workbookSummary([summary()], ok, ok)).toBe('値の変更はありません');
    expect(workbookSummary([summary({ mark: 'changed' })], ok, ok)).toBe('1 シートに変更');
    expect(workbookSummary([], { ...ok, state: 'absent' }, ok)).toBe('新しく追加したブック');
  });
});

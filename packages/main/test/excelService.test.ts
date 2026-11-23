import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Result } from '@feathertree/ipc';
import { buildXlsx, type BookSpec } from '@feathertree/testkit/xlsx';
import { createRepo, deflatedXlsx, loggedArgs, type TestRepo } from '@feathertree/testkit';
import { confirmed, createTestHost, failure, unwrap, type TestHost } from './testHost.js';

/*
 * Excel 差分の窓口（決定 33 / 対応表 #49）。
 *
 * 見るのは main の責務——パスの検証、数値の丸めと照合、トークンの失効（diff-stale）、
 * プロセス数（getView だけが #49 を打ち、残りは 0）、モードを離れたときの解放、
 * 最新の要求だけを生かすこと。中身の正しさは excel 層と core の excelView.test.ts で見てある。
 */

const book = (price: number, extra: (string | number)[][] = []): BookSpec => ({
  sheets: [
    { name: '売上', rows: [['品名', '単価'], ['剣', price], ['盾', 800], ...extra] },
    { name: 'メモ', rows: [['x']] },
  ],
});

describe('Excel 差分の窓口', () => {
  let dir: string;
  let t: TestHost;
  let repo: TestRepo;

  beforeEach(async () => {
    repo = await createRepo({ suite: 'git-tests' });
    dir = repo.dir;
    t = createTestHost(repo.dir);
  });

  afterEach(async () => {
    t.host.abortAll();
    await repo.cleanup();
  });

  const write = (rel: string, content: Uint8Array | string): Promise<void> => repo.write(rel, content);

  async function openWithEdit(): Promise<string> {
    await write('data/item.xlsx', deflatedXlsx(book(1000)));
    await write('readme.txt', 'r');
    await repo.run('add', '-A');
    await repo.run('commit', '-m', 'init');
    await write('data/item.xlsx', deflatedXlsx(book(1200, [['弓', 600]])));
    return t.open(dir);
  }

  /** f の間に載った実行ログの先頭語（古い順）。 */
  const logged = <T>(f: () => Promise<T>): Promise<{ value: T; args: string[] }> => loggedArgs(t.commandLog, f);

  /** 失敗の種別だけを取り出す（成功なら 'ok'）。 */
  const kindOf = (result: Result<unknown>): string => (result.ok ? 'ok' : result.error.kind);

  it('シートの幾何に書式の表（M2）が載る', async () => {
    const styles =
      '<styleSheet><fonts><font><sz val="11"/></font><font><b/><color rgb="FFFF0000"/></font></fonts>' +
      '<fills><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>' +
      '<fill><patternFill patternType="solid"><fgColor rgb="FFFFFF00"/></patternFill></fill></fills>' +
      '<borders><border/></borders>' +
      '<cellXfs><xf fontId="0" fillId="0" borderId="0"/><xf fontId="1" fillId="2" borderId="0"/></cellXfs></styleSheet>';
    const styled = (price: number): Uint8Array =>
      buildXlsx(
        {
          sheets: [{ name: 'a', xml: `<worksheet><sheetData><row r="1"><c r="A1" s="1"><v>${String(price)}</v></c></row></sheetData></worksheet>` }],
          extraParts: [{ name: 'xl/styles.xml', data: styles }],
        },
        { deflate: (d) => deflateRawSync(d) },
      );
    await write('s.xlsx', styled(1));
    await repo.run('add', '-A');
    await repo.run('commit', '-m', 'init');
    await write('s.xlsx', styled(2));
    const id = await t.open(dir);
    const view = unwrap(await t.api.excel.getView({ session: id, path: 's.xlsx' }));
    const layout = unwrap(await t.api.excel.getSheet({ session: id, token: view.token, sheet: 0 }));
    expect(layout.new.styles[1]).toMatchObject({ bold: true, color: '#ff0000', fill: '#ffff00' });
    expect(layout.old.styles).toHaveLength(2);
    expect(layout.new.defaultFontPt).toBe(11);
    // 側ごとのまとまりに、その側の行番号・行と列の書式も入る（揃えた行 1 行・列 1 列）
    expect(layout.old.row).toEqual([0]);
    expect(layout.new.row).toEqual([0]);
    expect(layout.new.rowStyle).toEqual([-1]);
    expect(layout.old.colStyle).toEqual([-1]);
    expect(layout.new.merges).toEqual([]);
    const rows = unwrap(await t.api.excel.getRows({ session: id, token: view.token, sheet: 0, start: 0, count: 1 }));
    expect(rows.rows[0]?.new?.style).toEqual([1]);
  });

  it('セルの詳細・行ページ・行単位比較は表示形式を当てる（M3）。生の値は丸めない', async () => {
    const styles =
      '<styleSheet><fonts><font/></fonts><fills><fill/></fills><borders><border/></borders>' +
      '<cellXfs><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>';
    const dated = (serial: number): Uint8Array =>
      buildXlsx(
        {
          sheets: [{ name: 'a', xml: `<worksheet><sheetData><row r="1"><c r="A1" s="1"><v>${String(serial)}</v></c></row></sheetData></worksheet>` }],
          extraParts: [{ name: 'xl/styles.xml', data: styles }],
        },
        { deflate: (d) => deflateRawSync(d) },
      );
    await write('d.xlsx', dated(45366));
    await repo.run('add', '-A');
    await repo.run('commit', '-m', 'init');
    await write('d.xlsx', dated(45367.5));
    const id = await t.open(dir);
    const view = unwrap(await t.api.excel.getView({ session: id, path: 'd.xlsx' }));
    const cell = unwrap(await t.api.excel.getCell({ session: id, token: view.token, sheet: 0, row: 0, col: 0 }));
    expect(cell.old?.display).toBe('2024/3/15');
    expect(cell.old?.raw).toBe('45366');
    expect(cell.new?.display).toBe('2024/3/16');
    expect(cell.new?.raw).toBe('45367.5');
    const rows = unwrap(await t.api.excel.getRows({ session: id, token: view.token, sheet: 0, start: 0, count: 1 }));
    expect(rows.rows[0]?.new?.text).toEqual(['2024/3/16']);
    const diff = unwrap(await t.api.excel.getRowDiff({ session: id, path: 'd.xlsx' }));
    expect(diff.sheets[0]?.hunks[0]?.rows[0]?.new).toEqual(['2024/3/16']);
  });

  it('一覧は Excel だけを返す（git は 0 プロセス）', async () => {
    const id = await openWithEdit();
    const { value, args } = await logged(async () => unwrap(await t.api.excel.listFiles({ session: id })));
    expect(args).toEqual([]);
    expect(value.entries.map((e) => [e.path, e.openable])).toEqual([['data/item.xlsx', true]]);
  });

  it('getView は #49 を 1 回だけ打ち、シート・行・セルは 0 プロセス', async () => {
    const id = await openWithEdit();
    const view = await logged(async () => unwrap(await t.api.excel.getView({ session: id, path: 'data/item.xlsx' })));
    expect(view.args.filter((a) => a !== 'read-worktree')).toEqual(['cat-file']);
    expect(view.value.old.state).toBe('ok');
    expect(view.value.sheets.map((s) => [s.newName, s.mark])).toEqual([
      ['売上', 'changed'],
      ['メモ', 'same'],
    ]);
    const sales = view.value.sheets[0];
    expect(sales?.changedRows).toBe(1);
    expect(sales?.addedRows).toBe(1);

    const token = view.value.token;
    const rest = await logged(async () => {
      const layout = unwrap(await t.api.excel.getSheet({ session: id, token, sheet: 0 }));
      const rows = unwrap(await t.api.excel.getRows({ session: id, token, sheet: 0, start: 0, count: 10 }));
      const cell = unwrap(await t.api.excel.getCell({ session: id, token, sheet: 0, row: 1, col: 1 }));
      return { layout, rows, cell };
    });
    expect(rest.args).toEqual([]);
    expect(rest.value.layout.rowCount).toBe(4);
    expect(rest.value.layout.rowState).toEqual([0, 1, 0, 2]);
    expect(Array.isArray(rest.value.layout.rowHeight)).toBe(true);
    expect(rest.value.rows.rows[1]?.old?.text).toEqual(['剣', '1000']);
    expect(rest.value.rows.rows[1]?.new?.text).toEqual(['剣', '1200']);
    expect(rest.value.rows.rows[1]?.changedCols).toEqual([1]);
    expect(rest.value.cell.changed).toBe(true);
    expect(rest.value.cell.old?.address).toBe('B2');
  });

  it('同じファイルをもう一度見てもキャッシュから返す（0 プロセス）', async () => {
    const id = await openWithEdit();
    unwrap(await t.api.excel.getView({ session: id, path: 'data/item.xlsx' }));
    const again = await logged(async () => unwrap(await t.api.excel.getView({ session: id, path: 'data/item.xlsx' })));
    expect(again.args).toEqual([]);
  });

  it('リポジトリの外を指すパスは invalid-path で、git は走らない', async () => {
    const id = await openWithEdit();
    for (const path of ['../outside.xlsx', join(dir, '..', 'x.xlsx')]) {
      const r = await logged(async () => kindOf(await t.api.excel.getView({ session: id, path })));
      expect(r.value).toBe('invalid-path');
      expect(r.args).toEqual([]);
      expect(failure(await t.api.excel.getRowDiff({ session: id, path })).kind).toBe('invalid-path');
    }
  });

  it('古いトークン・不正なシート / セルの指定は断る。行の範囲は丸める', async () => {
    const id = await openWithEdit();
    const view = unwrap(await t.api.excel.getView({ session: id, path: 'data/item.xlsx' }));
    expect(failure(await t.api.excel.getSheet({ session: id, token: 'bogus', sheet: 0 })).kind).toBe('diff-stale');
    // 一覧に無いシート・セルは意味の検査で断る
    expect(failure(await t.api.excel.getSheet({ session: id, token: view.token, sheet: 9 })).kind).toBe('internal');
    expect(failure(await t.api.excel.getCell({ session: id, token: view.token, sheet: 0, row: 99, col: 0 })).kind).toBe(
      'internal',
    );
    // 整数でない・負の座標は、窓口が形の検査で断る
    expect(failure(await t.api.excel.getSheet({ session: id, token: view.token, sheet: 0.5 })).kind).toBe('invalid-input');
    expect(failure(await t.api.excel.getCell({ session: id, token: view.token, sheet: 0, row: 0, col: -1 })).kind).toBe(
      'invalid-input',
    );

    const clamped = unwrap(await t.api.excel.getRows({ session: id, token: view.token, sheet: 0, start: -5, count: 100_000 }));
    expect(clamped.start).toBe(0);
    expect(clamped.rows).toHaveLength(4);

    // 更新で status の世代が進めば、トークンは失効する
    unwrap(await t.api.session.refresh({ session: id, scope: 'status' }));
    expect(failure(await t.api.excel.getRows({ session: id, token: view.token, sheet: 0, start: 0, count: 1 })).kind).toBe(
      'diff-stale',
    );
  });

  it('行単位の比較（差分モードの C 案）はキャッシュを共有する', async () => {
    const id = await openWithEdit();
    const diff = await logged(async () => unwrap(await t.api.excel.getRowDiff({ session: id, path: 'data/item.xlsx' })));
    expect(diff.args.filter((a) => a !== 'read-worktree')).toEqual(['cat-file']);
    expect(diff.value.sheets.map((s) => s.newName)).toEqual(['売上']);
    const rows = diff.value.sheets[0]?.hunks[0]?.rows ?? [];
    expect(rows.map((r) => r.kind)).toContain('added');
    const view = await logged(async () => unwrap(await t.api.excel.getView({ session: id, path: 'data/item.xlsx' })));
    expect(view.args).toEqual([]);
  });

  /*
   * いつ手放すかは renderer が決める（Excel の比較を使う画面＝差分モード・Excel 差分モードを離れたとき）。
   * main は画面のモードを読まない（docs/08-refactor-plan.md 4.9）。
   */
  it('renderer が頼んだら（比較を使う画面を離れたら）比較を手放す', async () => {
    const id = await openWithEdit();
    const view = unwrap(await t.api.excel.getView({ session: id, path: 'data/item.xlsx' }));
    // レイアウト（モード）を書き換えただけでは手放さない
    unwrap(await t.api.layout.update({ patch: { viewMode: 'log' } }));
    expect(unwrap(await t.api.excel.getSheet({ session: id, token: view.token, sheet: 0 }))).toBeDefined();
    unwrap(await t.api.excel.release());
    expect(failure(await t.api.excel.getSheet({ session: id, token: view.token, sheet: 0 })).kind).toBe('diff-stale');
  });

  it('別のファイルを選び直したら、前の要求は止めて最新だけを返す', async () => {
    await write('a.xlsx', deflatedXlsx(book(1)));
    await write('b.xlsx', deflatedXlsx(book(1)));
    await repo.run('add', '-A');
    await repo.run('commit', '-m', 'init');
    await write('a.xlsx', deflatedXlsx(book(2)));
    await write('b.xlsx', deflatedXlsx(book(3)));
    const id = await t.open(dir);

    const first = t.api.excel.getView({ session: id, path: 'a.xlsx' }).then((r) => (r.ok ? 'done' : r.error.kind));
    const second = unwrap(await t.api.excel.getView({ session: id, path: 'b.xlsx' }));
    expect(second.path).toBe('b.xlsx');
    // 先の要求は止められたか、止められる前に終わったか（どちらでも最新のキャッシュは b）
    expect(['done', 'cancelled']).toContain(await first);
    expect(unwrap(await t.api.excel.getSheet({ session: id, token: second.token, sheet: 0 }))).toBeDefined();
  });

  /** base → topic（相手側）と main（自分側）で書き換えて、マージで衝突させる。 */
  async function openWithConflict(rel: string, base: Uint8Array | string, theirs: Uint8Array | string, ours: Uint8Array | string): Promise<string> {
    await repo.conflict(rel, base, theirs, ours);
    return t.open(dir);
  }

  describe('コンフリクトの採用（決定 34）', () => {
    it('未マージのブックは自分側 ｜ 相手側の比較になる', async () => {
      const id = await openWithConflict('b.xlsx', deflatedXlsx(book(1000)), deflatedXlsx(book(1200)), deflatedXlsx(book(900)));
      const view = unwrap(await t.api.excel.getView({ session: id, path: 'b.xlsx' }));
      expect(view.conflict?.source).toBe('stages');
      // ブックもセル単位で採れる（docs/07）。売上シートの B2 だけが違う。メモシートは同じ
      expect(view.conflict?.cellResolvable).toBe(true);
      expect(view.sheets[0]?.conflict).toEqual({ cells: [1, 1], rows: [], blocked: [], bothBlocked: null });
      expect(view.sheets[1]?.conflict).toEqual({ cells: [], rows: [], blocked: [], bothBlocked: null });
      const cell = unwrap(await t.api.excel.getCell({ session: id, token: view.token, sheet: 0, row: 1, col: 1 }));
      expect(cell.old?.raw).toBe('900');
      expect(cell.new?.raw).toBe('1200');
    });

    it('古いトークン・不正な側や座標・リポジトリ外のパスは断る', async () => {
      const id = await openWithConflict('d.csv', 'a,1\n', 'a,2\n', 'a,3\n');
      const view = unwrap(await t.api.excel.getView({ session: id, path: 'd.csv' }));
      const file = { kind: 'file', side: 'theirs' } as const;
      const resolve = (path: string, token: string, resolution: unknown) =>
        t.api.excel.resolveConflict({ session: id, path, token, resolution });
      expect(failure(await resolve('d.csv', 'bogus', file)).kind).toBe('diff-stale');
      expect((await resolve('d.csv', view.token, { kind: 'file', side: 'mine' })).ok).toBe(false);
      const cells = (row: number, col: number) => ({
        kind: 'cells' as const,
        choices: { cells: [{ sheet: 0, row, col, side: 'ours' as const }], rows: [], cols: [], rest: null },
      });
      expect((await resolve('d.csv', view.token, cells(99, 0))).ok).toBe(false);
      expect((await resolve('d.csv', view.token, cells(0, 0.5))).ok).toBe(false);
      expect((await resolve('../x.csv', view.token, file)).ok).toBe(false);
    });

    it('CSV をセル単位で採用すると書き戻し、比較を作り直す（status は未マージのまま）', async () => {
      const id = await openWithConflict('d.csv', 'h,v\n1,a\n', 'h,v\n1,b\n', 'h,v\n1,c\n');
      const view = unwrap(await t.api.excel.getView({ session: id, path: 'd.csv' }));
      expect(view.conflict?.source).toBe('markers');
      expect(view.sheets[0]?.conflict?.cells).toEqual([1, 1]);
      unwrap(
        await t.api.excel.resolveConflict({
          session: id,
          path: 'd.csv',
          token: view.token,
          resolution: { kind: 'cells', choices: { cells: [{ sheet: 0, row: 1, col: 1, side: 'theirs' }], rows: [], cols: [], rest: null } },
        }),
      );
      expect(await readFile(join(dir, 'd.csv'), 'utf8')).toBe('h,v\n1,b\n');
      expect(failure(await t.api.excel.getSheet({ session: id, token: view.token, sheet: 0 })).kind).toBe('diff-stale');
      const after = unwrap(await t.api.excel.getView({ session: id, path: 'd.csv' }));
      // マーカーが無くなったので index の段の比較に替わる
      expect(after.conflict?.source).toBe('stages');
    });

    it('マージをキャンセルする（#51）は確認を求め、確認後はマージ前に戻る', async () => {
      const id = await openWithConflict('d.csv', 'a,1\n', 'a,2\n', 'a,3\n');
      expect(failure(await t.api.branch.abortMerge({ session: id }))).toMatchObject({
        kind: 'needs-confirmation',
        confirmation: { action: 'abort-merge' },
      });
      const { args } = await logged(async () => unwrap(await confirmed(t.api, t.api.branch.abortMerge({ session: id }))));
      expect(args[0]).toBe('merge');
      expect(await readFile(join(dir, 'd.csv'), 'utf8')).toBe('a,3\n');
      const page = unwrap(await t.api.status.getPage({ session: id, offset: 0, limit: 10, filter: { group: 'changes' } }));
      expect(page.entries.some((e) => e.kind === 'unmerged')).toBe(false);
      // もう一度は取り消せない（取り消せるマージが無い）。git の失敗は git-failed で返る
      // （文言「取り消せるマージがありません」への写像は errorMapping のテストで確かめる）
      expect(failure(await confirmed(t.api, t.api.branch.abortMerge({ session: id }))).kind).toBe('git-failed');
    });

    it('作業ツリーがどちらの側とも違うときのファイル単位の採用は確認を求める', async () => {
      const id = await openWithConflict('b.xlsx', deflatedXlsx(book(1000)), deflatedXlsx(book(1200)), deflatedXlsx(book(900)));
      await write('b.xlsx', deflatedXlsx(book(5)));
      const view = unwrap(await t.api.excel.getView({ session: id, path: 'b.xlsx' }));
      const req = { session: id, path: 'b.xlsx', token: view.token, resolution: { kind: 'file', side: 'theirs' } } as const;
      expect(failure(await t.api.excel.resolveConflict(req))).toMatchObject({
        kind: 'needs-confirmation',
        confirmation: { action: 'overwrite-conflict-worktree' },
      });
      const { args } = await logged(async () => unwrap(await confirmed(t.api, t.api.excel.resolveConflict(req))));
      expect(args).toEqual(['read-worktree', 'cat-file', 'write-worktree']);
    });
  });
});

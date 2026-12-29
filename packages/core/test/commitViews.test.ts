import { rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRepo, deflatedXlsx, GIT_PATH, logLabel, type TestRepo } from '@feathertree/testkit';
import {
  CommandLog,
  DEFAULT_SETTINGS,
  excelToken,
  localDocuments,
  SessionManager,
  type CommitFileSource,
  type RepositorySession,
} from '../src/index.js';

/*
 * コミットの中のファイルを Unity / Excel として見る（決定 38）。実 git を使う。
 * 見るのは、どの版を読むか・無い側の扱い・作業ツリーの世代に左右されないこと。
 */

const LF = String.fromCharCode(10);
const book = (price: number): Uint8Array => deflatedXlsx({ sheets: [{ name: 'S', rows: [['a', price]] }] });
const prefab = (scale: string): string =>
  [
    '%YAML 1.1',
    '%TAG !u! tag:unity3d.com,2011:',
    '--- !u!1 &100',
    'GameObject:',
    '  m_Name: Player',
    '  m_Layer: ' + scale,
    '',
  ].join(LF);

describe('コミットの Unity / Excel 表示（決定 38）', () => {
  let repo: TestRepo;
  let log: CommandLog;
  let session: RepositorySession;
  let first: string;
  let second: string;
  let third: string;

  const at = (oid: string, origPath: string | null = null): CommitFileSource => ({ oid, origPath });
  const save = async (message: string): Promise<string> => {
    await repo.run('add', '-A');
    await repo.run('commit', '-m', message);
    return (await repo.run('rev-parse', 'HEAD')).trim();
  };
  const logged = async <T>(f: () => Promise<T>): Promise<{ value: T; args: string[] }> => {
    const before = log.size;
    const value = await f();
    const count = log.size - before;
    return { value, args: count === 0 ? [] : log.recent(count).reverse().map((e) => logLabel(e).join(' ')) };
  };

  beforeEach(async () => {
    repo = await createRepo({ suite: 'core-commit-view-tests' });
    log = new CommandLog();
    const manager = new SessionManager({
      gitPath: GIT_PATH,
      tempDir: join(repo.dir, '.ft-tmp'),
      commandLog: log,
      settings: () => DEFAULT_SETTINGS,
      openDocument: localDocuments,
    });
    await repo.write('a.prefab', prefab('1'));
    await repo.write('a.xlsx', book(1));
    first = await save('first');
    await repo.write('a.prefab', prefab('2'));
    await repo.write('a.xlsx', book(2));
    second = await save('second');
    // 名前を変えて、少しだけ書き換える
    await rename(join(repo.dir, 'a.prefab'), join(repo.dir, 'b.prefab'));
    await rename(join(repo.dir, 'a.xlsx'), join(repo.dir, 'b.xlsx'));
    await writeFile(join(repo.dir, 'b.prefab'), prefab('3'));
    await writeFile(join(repo.dir, 'b.xlsx'), book(3));
    third = await save('third');
    session = await manager.open(repo.dir);
  });

  afterEach(async () => {
    await repo.cleanup();
  });

  it('Unity: 親とそのコミットを #48 で 1 回ずつ読む。作業ツリーも diff も読まず、ステージの口は出ない', async () => {
    const { value: view, args } = await logged(() => session.getUnityCommitView('a.prefab', at(second)));
    const short = second.slice(0, 7);
    expect(args).toEqual([`show ${short}^:a.prefab`, `show ${short}:a.prefab`]);
    expect(view.head).toMatchObject({ format: 'yaml', stageable: false, conflict: null, changedNodeCount: 1 });
    const node = await view.node('100');
    expect(node?.selection).toBeNull();
    expect(node?.rows.find((r) => r.row.key === 'm_Layer')).toMatchObject({
      row: { before: '1', after: '2', state: 'changed' },
      selection: null,
    });
  });

  it('Excel: 親とそのコミットを #49 で 1 回ずつ読む', async () => {
    const { value: view, args } = await logged(() => session.getExcelCommitComparison('a.xlsx', at(second)));
    const short = second.slice(0, 7);
    expect(args).toEqual([`cat-file ${short}^:a.xlsx`, `cat-file ${short}:a.xlsx`]);
    const cell = await view.cell(0, 0, 1);
    expect([cell.old?.raw, cell.new?.raw]).toEqual(['1', '2']);
  });

  it('最初のコミットは「変更前なし」', async () => {
    const unity = await session.getUnityCommitView('a.prefab', at(first));
    expect((await unity.page(0)).nodes.map((n) => n.mark)).toEqual(['added']);
    const excel = await session.getExcelCommitComparison('a.xlsx', at(first));
    expect([excel.head.old.state, excel.head.new.state]).toEqual(['absent', 'ok']);
  });

  it('名前を変えたファイルは、変更前を元のパスで読む', async () => {
    const unity = await session.getUnityCommitView('b.prefab', at(third, 'a.prefab'));
    expect((await unity.page(0)).nodes.map((n) => n.mark)).toEqual(['changed']);
    const excel = await session.getExcelCommitComparison('b.xlsx', at(third, 'a.xlsx'));
    expect([excel.headPath, excel.head.old.state, excel.head.new.state]).toEqual(['a.xlsx', 'ok', 'ok']);
  });

  it('途中のコミットで追加・削除したファイルは、無い側だけが「無い」になる', async () => {
    const added = await session.getExcelCommitComparison('b.xlsx', at(third));
    expect([added.head.old.state, added.head.new.state]).toEqual(['absent', 'ok']);
    await rm(join(repo.dir, 'b.xlsx'));
    await rm(join(repo.dir, 'b.prefab'));
    const gone = await save('gone');
    const removed = await session.getExcelCommitComparison('b.xlsx', at(gone));
    expect([removed.head.old.state, removed.head.new.state]).toEqual(['ok', 'absent']);
    const unity = await session.getUnityCommitView('b.prefab', at(gone));
    expect((await unity.page(0)).nodes.map((n) => n.mark)).toEqual(['removed']);
  });

  it('作業ツリーの世代が進んでも読み直さない。同じパスでもコミットが違えば読み直す', async () => {
    const excel = await session.getExcelCommitComparison('a.xlsx', at(second));
    await session.refreshStatus();
    expect(session.excelByToken(excelToken(excel))).toBe(excel);
    const again = await logged(() => session.getExcelCommitComparison('a.xlsx', at(second)));
    expect(again).toEqual({ value: excel, args: [] });
    expect(await session.getExcelCommitComparison('a.xlsx', at(first))).not.toBe(excel);

    const unity = await session.getUnityCommitView('a.prefab', at(second));
    await session.refreshStatus();
    expect(session.unityViewById(unity.id)).toBe(unity);
    expect(await session.getUnityView('b.prefab', false)).not.toBe(unity);
  });

  it('コミット id の形でないものは git に渡さない', async () => {
    const bad = at('--upload-pack=x');
    const { args } = await logged(async () => {
      await expect(session.getUnityCommitView('a.prefab', bad)).rejects.toThrow();
      await session.getExcelCommitComparison('a.xlsx', bad);
    });
    expect(args).toEqual([]);
  });
});

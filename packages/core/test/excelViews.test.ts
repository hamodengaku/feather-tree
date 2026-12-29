import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runningGitCount } from '@feathertree/git';
import { createRepo, deflatedXlsx, GIT_PATH, type TestRepo } from '@feathertree/testkit';
import {
  assertConflictTarget,
  CommandLog,
  DEFAULT_SETTINGS,
  excelToken,
  localDocuments,
  SessionManager,
  type OpenDocumentPort,
} from '../src/index.js';

/* Excel の比較の受け渡し（決定 36）。いつ止め・いつ手放すか。中身の正しさは excelView / excelConflict で見る。 */

const book = (price: number): Uint8Array => deflatedXlsx({ sheets: [{ name: 'S', rows: [['a', price]] }] });

describe('Excel の比較の受け渡し（決定 36）', () => {
  let repo: TestRepo;
  let manager: SessionManager;
  let opened: number;
  let alive: number;

  const counted: OpenDocumentPort = () => {
    const port = localDocuments();
    opened += 1;
    alive += 1;
    let stopped = false;
    return {
      ...port,
      terminate: () => {
        if (!stopped) alive -= 1;
        stopped = true;
        return port.terminate();
      },
    };
  };

  beforeEach(async () => {
    opened = 0;
    alive = 0;
    repo = await createRepo({ suite: 'core-excel-view-tests' });
    manager = new SessionManager({
      gitPath: GIT_PATH,
      tempDir: join(repo.dir, '.ft-tmp'),
      commandLog: new CommandLog(),
      settings: () => DEFAULT_SETTINGS,
      openDocument: counted,
    });
  });

  afterEach(async () => {
    await repo.cleanup();
  });

  async function edited(): Promise<void> {
    await repo.write('a.xlsx', book(1));
    await repo.write('b.xlsx', book(1));
    await repo.write('c.txt', 'c');
    await repo.run('add', '-A');
    await repo.run('commit', '-m', 'first');
    await repo.write('a.xlsx', book(2));
    await repo.write('b.xlsx', book(3));
    await repo.write('c.txt', 'cc');
  }

  it('同じファイルを同時に求めても 1 回しか読まない（一覧と行単位の比較が重なっても）', async () => {
    await edited();
    const session = await manager.open(repo.dir);
    const [x, y] = await Promise.all([session.getExcelComparison('a.xlsx'), session.getExcelComparison('a.xlsx')]);
    expect(x).toBe(y);
    expect(opened).toBe(1);
  });

  it('ほかのファイルへ移る・手放す・世代が進む・タブを閉じると、作業スレッドも git も残らない', async () => {
    await edited();
    const session = await manager.open(repo.dir);
    const reading = expect(session.getExcelComparison('a.xlsx')).rejects.toThrow();
    // 読んでいる途中でテキストの差分へ移る
    await session.getDiff('c.txt', 'unstaged');
    await reading;
    expect([alive, runningGitCount()]).toEqual([0, 0]);

    await session.getExcelComparison('a.xlsx');
    await session.getExcelComparison('b.xlsx');
    expect(alive).toBe(1);
    session.releaseExcel();
    expect(alive).toBe(0);

    await session.getExcelComparison('a.xlsx');
    await session.refreshStatus();
    expect(alive).toBe(0);

    await session.getExcelComparison('a.xlsx');
    manager.close(session.id);
    expect(alive).toBe(0);
  });

  it('作業スレッドが止まった比較は使い回さず、次に求められたら読み直す', async () => {
    await edited();
    const session = await manager.open(repo.dir);
    const first = await session.getExcelComparison('a.xlsx');
    first.close();
    expect(session.excelByToken(excelToken(first))).toBeNull();
    const second = await session.getExcelComparison('a.xlsx');
    expect(second).not.toBe(first);
    expect((await second.cell(0, 0, 1)).changed).toBe(true);
  });

  it('採用を書き出している間に手放されても、最後まで書く', async () => {
    const theirs = book(12);
    await repo.conflict('m.xlsx', book(10), theirs, book(11));
    const session = await manager.open(repo.dir);
    const view = await session.getExcelComparison('m.xlsx');
    const target = await assertConflictTarget(session, 'm.xlsx');
    const writing = session.resolveExcelConflict(target, view, { kind: 'file', side: 'theirs' });
    session.releaseExcel();
    await writing;
    expect(Buffer.compare(await readFile(join(repo.dir, 'm.xlsx')), Buffer.from(theirs))).toBe(0);
    expect(alive).toBe(0);
  });
});

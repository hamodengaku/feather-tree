import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRepo, type TestRepo } from '@feathertree/testkit';
import { GitCancelledError, runningGitCount, streamIndexBlobFiltered } from '../src/index.js';

/* 対応表 #53（`cat-file --filters :<path>`。決定 36・37）。実 git を使う。 */

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('index の中身を溜めずに読む（対応表 #53）', () => {
  let fx: TestRepo;

  beforeEach(async () => {
    fx = await createRepo();
  });

  afterEach(async () => {
    await fx.cleanup();
  });

  async function readAll(path: string): Promise<{ found: boolean; bytes: Buffer }> {
    const chunks: Uint8Array[] = [];
    const found = await streamIndexBlobFiltered(fx.ctx, path, (chunk) => {
      chunks.push(chunk);
      return Promise.resolve();
    });
    return { found, bytes: Buffer.concat(chunks) };
  }

  it('作業ツリーではなく、ステージした時点の中身を返す', async () => {
    await fx.write('a.png', 'staged');
    await fx.run('add', 'a.png');
    await fx.write('a.png', 'edited later');
    expect((await readAll('a.png')).bytes.toString()).toBe('staged');
  });

  it('smudge を通す（LFS なら実体になる）', async () => {
    await fx.run('config', 'filter.ftfake.clean', 'sed s/REAL/PTR/');
    await fx.run('config', 'filter.ftfake.smudge', 'sed s/PTR/REAL/');
    await fx.write('.gitattributes', '*.png filter=ftfake\n');
    await fx.write('a.png', 'REAL content\n');
    await fx.run('add', '-A');
    expect((await readAll('a.png')).bytes.toString()).toBe('REAL content\n');
  });

  it('index に無ければ false（1 塊も渡さない）', async () => {
    await fx.write('only-worktree.png', 'x');
    expect(await readAll('only-worktree.png')).toEqual({ found: false, bytes: Buffer.alloc(0) });
    expect((await readAll('nowhere.png')).found).toBe(false);
  });

  it('受け取りが遅くても、重ねて渡さず、1 バイトも欠けない', async () => {
    const data = Uint8Array.from({ length: 3_000_000 }, (_, i) => (i * 31) % 251);
    await fx.writeBytes('big.png', data);
    await fx.run('add', 'big.png');
    const chunks: Buffer[] = [];
    let inside = 0;
    let overlapped = false;
    await streamIndexBlobFiltered(fx.ctx, 'big.png', async (chunk) => {
      inside += 1;
      overlapped ||= inside > 1;
      // 途中で 1 回、git の終了後の猶予（200ms）より長く待たせる
      await sleep(chunks.length === 2 ? 400 : 1);
      chunks.push(Buffer.from(chunk));
      inside -= 1;
    });
    expect(overlapped).toBe(false);
    expect(Buffer.compare(Buffer.concat(chunks), Buffer.from(data))).toBe(0);
  });

  it('受け取り側が失敗したら git を落として、その失敗を投げる', async () => {
    await fx.writeBytes('big.png', new Uint8Array(3_000_000));
    await fx.run('add', 'big.png');
    await expect(
      streamIndexBlobFiltered(fx.ctx, 'big.png', () => Promise.reject(new Error('書けない'))),
    ).rejects.toThrow('書けない');
    expect(runningGitCount()).toBe(0);
  });

  it('中止すると git を落として止まる', async () => {
    await fx.writeBytes('big.png', new Uint8Array(3_000_000));
    await fx.run('add', 'big.png');
    const abort = new AbortController();
    const run = streamIndexBlobFiltered({ ...fx.ctx, signal: abort.signal }, 'big.png', () => {
      abort.abort();
      return Promise.resolve();
    });
    await expect(run).rejects.toBeInstanceOf(GitCancelledError);
    expect(runningGitCount()).toBe(0);
  });
});

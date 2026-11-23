import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitCancelledError, readWorktreeFile, writeWorktreeFile } from '../src/index.js';
import { createRepo, type TestRepo } from '@feathertree/testkit';

/*
 * 作業ツリーの直接読み書き（execution/worktreeFile.ts）。
 * 「無い」「フォルダ」「上限超過」を種類で返し、null にするか失敗にするかは呼び出し側が決める。
 */
describe('readWorktreeFile', () => {
  let fx: TestRepo;

  beforeEach(async () => {
    fx = await createRepo();
  });

  afterEach(async () => {
    await fx.cleanup();
  });

  it('読めればバイト列を返す', async () => {
    await fx.write('a.txt', 'hello');
    const read = await readWorktreeFile(fx.ctx, 'a.txt');
    expect(read.kind).toBe('ok');
    expect(read.kind === 'ok' ? read.bytes.toString('utf8') : null).toBe('hello');
  });

  it('無いファイルは missing（元のエラーを持つ）', async () => {
    const read = await readWorktreeFile(fx.ctx, 'nope.txt');
    expect(read.kind).toBe('missing');
    expect(read.kind === 'missing' ? (read.cause as NodeJS.ErrnoException).code : null).toBe('ENOENT');
  });

  it('途中のフォルダがファイルなら missing（ENOTDIR）', async () => {
    await fx.write('a.txt', 'x');
    expect((await readWorktreeFile(fx.ctx, 'a.txt/b.txt')).kind).toBe('missing');
  });

  it('フォルダは not-a-file（上限の有無を問わない）', async () => {
    await mkdir(join(fx.dir, 'dir'));
    expect((await readWorktreeFile(fx.ctx, 'dir')).kind).toBe('not-a-file');
    expect((await readWorktreeFile(fx.ctx, 'dir', { maxBytes: 10 })).kind).toBe('not-a-file');
  });

  it('上限を超えたら中身を読まずに大きさだけを返す', async () => {
    await fx.write('big.bin', 'x'.repeat(100));
    expect(await readWorktreeFile(fx.ctx, 'big.bin', { maxBytes: 99 })).toEqual({ kind: 'too-large', bytes: 100 });
    expect((await readWorktreeFile(fx.ctx, 'big.bin', { maxBytes: 100 })).kind).toBe('ok');
  });

  it('中止済みの signal なら GitCancelledError', async () => {
    await fx.write('a.txt', 'x');
    const controller = new AbortController();
    controller.abort();
    await expect(readWorktreeFile({ ...fx.ctx, signal: controller.signal }, 'a.txt')).rejects.toBeInstanceOf(
      GitCancelledError,
    );
  });
});

describe('writeWorktreeFile', () => {
  let fx: TestRepo;

  beforeEach(async () => {
    fx = await createRepo();
  });

  afterEach(async () => {
    await fx.cleanup();
  });

  it('文字列は UTF-8 で、バイト列はそのまま書く', async () => {
    await writeWorktreeFile(fx.ctx, 'a.txt', '日本語');
    expect(await readFile(join(fx.dir, 'a.txt'), 'utf8')).toBe('日本語');
    await writeWorktreeFile(fx.ctx, 'b.bin', Uint8Array.from([0, 1, 2]));
    expect([...(await readFile(join(fx.dir, 'b.bin')))]).toEqual([0, 1, 2]);
  });

  it('中止済みの signal なら GitCancelledError', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(writeWorktreeFile({ ...fx.ctx, signal: controller.signal }, 'a.txt', 'x')).rejects.toBeInstanceOf(
      GitCancelledError,
    );
  });
});

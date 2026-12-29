import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GitCancelledError } from '@feathertree/git';
import { removeDir, tempDirFor } from '@feathertree/testkit';
import { DocumentClient, DocumentError, withDocument } from '../src/document/client.js';
import { workerDocuments } from '../src/document/workerPort.js';

/*
 * 作業スレッドとのつなぎ（決定 36）を、本物の worker_threads で確かめる。
 * 本物の入口は束ねた後にしか無いので、振る舞いだけを装う小さな入口を使い捨てのフォルダに書く。
 */

const INPUT = { media: 'image', source: { kind: 'file', path: 'x' } } as const;

describe('作業スレッド', () => {
  const dir = tempDirFor('document-worker');

  beforeAll(async () => {
    await mkdir(dir, { recursive: true });
  });
  afterAll(async () => {
    await removeDir(dir);
  });

  async function entry(name: string, onMessage: string): Promise<string> {
    const file = join(dir, name + '.cjs');
    await writeFile(file, `const { parentPort } = require('node:worker_threads');\nparentPort.on('message', (m) => { ${onMessage} });\n`);
    return file;
  }

  it('解析の途中（同期で回り続けている）でも中止で止まり、その間 main は動き続ける', async () => {
    const open = workerDocuments(await entry('spin', 'for (;;) {}'));
    const abort = new AbortController();
    let ticks = 0;
    const timer = setInterval(() => (ticks += 1), 5);
    const run = withDocument(open(), abort.signal, (doc) => doc.call('media.inspect', INPUT));
    setTimeout(() => abort.abort(), 150);
    await expect(run).rejects.toBeInstanceOf(GitCancelledError);
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(5);
  });

  it('作業スレッドが落ちても、待っている依頼が失敗するだけ', async () => {
    const open = workerDocuments(await entry('crash', "throw new Error('壊れた入力');"));
    const client = new DocumentClient(open());
    const stream = client.openStream();
    const call = client.call('media.inspect', INPUT);
    await expect(Promise.all([call, stream.write(new Uint8Array(1))])).rejects.toThrow('壊れた入力');
    await expect(client.call('media.inspect', INPUT)).rejects.toBeInstanceOf(DocumentError);
    await client.close();
  });

  it('始める前に中止されていれば、何も頼まない', async () => {
    const open = workerDocuments(await entry('idle', ''));
    let asked = false;
    const run = withDocument(open(), AbortSignal.abort(), () => {
      asked = true;
      return Promise.resolve();
    });
    await expect(run).rejects.toBeInstanceOf(GitCancelledError);
    expect(asked).toBe(false);
  });
});

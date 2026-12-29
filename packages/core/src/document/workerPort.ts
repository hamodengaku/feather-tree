import { Worker, parentPort } from 'node:worker_threads';
import { serveDocument } from './server.js';
import type { FromDocument, OpenDocumentPort, ToDocument } from './protocol.js';

/**
 * `worker_threads` で作業スレッドを立てる（決定 36）。
 *
 * @param entry 入口のファイルの絶対パス（配布物では `app.asar` の中）。場所を知っているのは main。
 */
export function workerDocuments(entry: string): OpenDocumentPort {
  return () => {
    const worker = new Worker(entry);
    let stopping = false;
    return {
      post: (message) => worker.postMessage(message),
      onMessage: (listener) => void worker.on('message', (message: FromDocument) => listener(message)),
      onExit: (listener) => {
        worker.on('error', (error: unknown) => listener(error instanceof Error ? error : new Error(String(error))));
        worker.on('exit', () => {
          if (!stopping) listener(null);
        });
      },
      terminate: async () => {
        stopping = true;
        await worker.terminate();
      },
    };
  };
}

/** 作業スレッドの入口から呼ぶ。親スレッドとつないで受け付けを始める。 */
export function runDocumentWorker(): void {
  const port = parentPort;
  if (port === null) throw new Error('作業スレッドの中で呼んでください。');
  serveDocument({
    post: (message, transfer = []) => port.postMessage(message, [...transfer]),
    onMessage: (listener) => void port.on('message', (message: ToDocument) => listener(message)),
  });
}

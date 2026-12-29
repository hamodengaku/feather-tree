import type { StreamReader } from './context.js';
import { createMethods } from './methods.js';
import type { ServerPort } from './protocol.js';

/** 流し込み 1 本の受け皿。相手は 1 塊ずつしか送ってこないので、溜まるのは最大 1 塊。 */
class StreamInbox {
  #chunk: Uint8Array | null = null;
  #ended = false;
  #found = true;
  #wake: (() => void) | null = null;

  get found(): boolean {
    return this.#found;
  }

  push(bytes: Uint8Array): void {
    this.#chunk = bytes;
    this.#notify();
  }

  end(found: boolean): void {
    this.#ended = true;
    this.#found = found;
    this.#notify();
  }

  async *read(ack: () => void): AsyncGenerator<Uint8Array> {
    for (;;) {
      const chunk = this.#chunk;
      if (chunk !== null) {
        yield chunk;
        this.#chunk = null;
        ack();
      } else if (this.#ended) {
        return;
      } else {
        await new Promise<void>((resolve) => (this.#wake = resolve));
      }
    }
  }

  #notify(): void {
    const wake = this.#wake;
    this.#wake = null;
    wake?.();
  }
}

/** 作業スレッド側の受け付け（決定 36）。依頼を `methods.ts` の処理へ振り分ける。 */
export function serveDocument(port: ServerPort): void {
  const inboxes = new Map<number, StreamInbox>();
  // 塊が依頼より先に届いても、依頼が先に読み始めても同じ受け皿になる
  const inboxOf = (id: number): StreamInbox => {
    const found = inboxes.get(id);
    if (found !== undefined) return found;
    const created = new StreamInbox();
    inboxes.set(id, created);
    return created;
  };

  const stream = (id: number): StreamReader => {
    const inbox = inboxOf(id);
    return {
      [Symbol.asyncIterator]: () => inbox.read(() => port.post({ type: 'ack', stream: id })),
      get found() {
        return inbox.found;
      },
    };
  };
  const readAll = async (id: number): Promise<Buffer | null> => {
    const chunks: Uint8Array[] = [];
    const reader = stream(id);
    for await (const chunk of reader) chunks.push(chunk);
    inboxes.delete(id);
    return reader.found ? Buffer.concat(chunks) : null;
  };

  const methods = createMethods({ stream, readAll });

  port.onMessage((message) => {
    if (message.type === 'data') {
      inboxOf(message.stream).push(message.bytes);
      return;
    }
    if (message.type === 'end') {
      inboxOf(message.stream).end(message.found);
      return;
    }
    const { id, method, input } = message;
    const run = methods[method] as (value: unknown) => Promise<unknown>;
    // 同期で投げた失敗も、依頼の失敗として返す
    Promise.resolve(input).then(run).then(
      (value) => port.post({ type: 'result', id, value }, transferable(value)),
      (err: unknown) => port.post({ type: 'failure', id, message: err instanceof Error ? err.message : String(err) }),
    );
  });
}

/** 結果に載った大きなバイト列（`bytes`）は、複製せずに渡す。小さな Buffer は共有の領域の一部なので渡せない。 */
function transferable(value: unknown): readonly ArrayBuffer[] {
  if (typeof value !== 'object' || value === null) return [];
  const { bytes } = value as { readonly bytes?: unknown };
  if (!(bytes instanceof Uint8Array) || !(bytes.buffer instanceof ArrayBuffer)) return [];
  return bytes.byteLength === bytes.buffer.byteLength ? [bytes.buffer] : [];
}

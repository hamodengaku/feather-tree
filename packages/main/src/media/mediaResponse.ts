import { open } from 'node:fs/promises';
import type { MediaContent } from '@feathertree/core';

/*
 * `ft-media:` の応答（決定 37）。画像・音声の中身を、ファイルから少しずつ渡す。
 *
 * URL に載っているのは main が発行した番号だけで、パスは載らない。electron には依存しない
 * （Request / Response は標準のもの）ので、Electron を起動せずにテストできる。
 */

export const MEDIA_SCHEME = 'ft-media';
const MEDIA_HOST = 'preview';

/** 1 回に読む大きさ。 */
const CHUNK_BYTES = 1024 * 1024;

export function mediaUrlOf(id: string): string {
  return `${MEDIA_SCHEME}://${MEDIA_HOST}/${id}`;
}

export function mediaResponse(request: Request, find: (id: string) => MediaContent | null): Response {
  const url = new URL(request.url);
  const id = url.pathname.slice(1);
  const media = url.host === MEDIA_HOST ? find(id) : null;
  if (media === null) return new Response(null, { status: 404 });

  const headers: Record<string, string> = {
    'Content-Type': media.mime,
    // 中身から別の形式と推測させない
    'X-Content-Type-Options': 'nosniff',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  };
  const wanted = request.headers.get('Range');
  const range = wanted === null ? null : parseRange(wanted, media.bytes);
  if (range === 'unsatisfiable') {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${String(media.bytes)}` } });
  }
  const start = range?.start ?? 0;
  const end = range?.end ?? media.bytes - 1;
  headers['Content-Length'] = String(end - start + 1);
  if (range !== null) headers['Content-Range'] = `bytes ${String(start)}-${String(end)}/${String(media.bytes)}`;

  // 手放した後（別のファイルを選んだ後）は、次の塊を読まない
  const alive = (): boolean => find(id) !== null;
  return new Response(readFileRange(media.file, start, end, alive), { status: range === null ? 200 : 206, headers });
}

/** `bytes=a-b` / `bytes=a-` / `bytes=-n` だけを解く。読めない形なら null（全体を返す）。 */
export function parseRange(header: string, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  const [, first = '', last = ''] = match ?? [];
  if (match === null || (first === '' && last === '')) return null;
  const start = first === '' ? Math.max(0, size - Number(last)) : Number(first);
  const end = first === '' || last === '' ? size - 1 : Math.min(Number(last), size - 1);
  if (start >= size || (first === '' && Number(last) === 0)) return 'unsatisfiable';
  return start > end ? null : { start, end };
}

/**
 * ファイルの一部を、求められた分だけ読む。**1 塊ごとに開いて閉じる**
 * ——再生が止まっている間もファイルを掴んでいると、ブランチの切り替えや破棄の邪魔になる。
 */
function readFileRange(path: string, start: number, end: number, alive: () => boolean): ReadableStream<Uint8Array> {
  let offset = start;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (!alive()) throw new Error('プレビューは手放されました。');
        const buffer = new Uint8Array(Math.min(CHUNK_BYTES, end - offset + 1));
        const file = await open(path, 'r');
        let bytesRead: number;
        try {
          ({ bytesRead } = await file.read(buffer, 0, buffer.length, offset));
        } finally {
          await file.close();
        }
        // 読んでいる間にファイルが短くなった
        if (bytesRead === 0) throw new Error('ファイルが途中で終わっています。');
        offset += bytesRead;
        controller.enqueue(buffer.subarray(0, bytesRead));
        if (offset > end) controller.close();
      },
    },
    { highWaterMark: 0 },
  );
}

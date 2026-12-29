import { createHash } from 'node:crypto';
import { open, type FileHandle } from 'node:fs/promises';
import type { MediaKind } from '@feathertree/domain';
import type { MethodContext } from '../document/context.js';
import { isLfsPointer, readMediaHeader, type MediaHeader } from './header.js';

/**
 * 表示してよい画素数の上限（決定 37）。展開すると 1 画素 4 バイトなので、ここで約 400MB。
 * 圧縮した大きさとは関係が無いので、ファイルサイズでは守れない。
 */
export const MAX_IMAGE_PIXELS = 100_000_000;

export type MediaSource =
  /** 作業ツリーのファイル。 */
  | { readonly kind: 'file'; readonly path: string }
  /** main が流し込むバイト列（git の出力）。`spool` へ書き出す。 */
  | { readonly kind: 'stream'; readonly stream: number; readonly spool: string };

export interface MediaInspectInput {
  readonly media: MediaKind;
  readonly source: MediaSource;
}

export type MediaInspection =
  | {
      readonly state: 'ok';
      readonly mime: MediaHeader['mime'];
      readonly bytes: number;
      readonly width: number | null;
      readonly height: number | null;
      /** 中身が同じかを見分ける印（作業ツリーは大きさと更新時刻、流し込みはハッシュ）。 */
      readonly fingerprint: string;
    }
  /** ファイルが無い（削除された）、または通常のファイルではない。 */
  | { readonly state: 'absent' }
  /** 他のアプリが読ませてくれない。 */
  | { readonly state: 'locked' }
  /** Git LFS のポインタのまま（実体が手元に無い）。 */
  | { readonly state: 'lfs-pointer'; readonly bytes: number }
  /** 中身が対応している形式ではない（空・壊れている・拡張子と違う）。 */
  | { readonly state: 'unrecognized'; readonly bytes: number }
  | { readonly state: 'too-many-pixels'; readonly bytes: number; readonly width: number; readonly height: number };

/** 形式と寸法を確かめる。作業スレッドの中で動く（決定 36）。 */
export async function inspectMedia(input: MediaInspectInput, ctx: MethodContext): Promise<MediaInspection> {
  const { source } = input;
  if (source.kind === 'stream') {
    const hash = await spool(ctx, source.stream, source.spool);
    if (hash === null) return { state: 'absent' };
    return inspectFile(source.spool, input.media, hash);
  }
  return inspectFile(source.path, input.media, null);
}

/** 届いた分から一時ファイルへ書く。戻り値は中身のハッシュ（その版に無ければ null）。 */
async function spool(ctx: MethodContext, stream: number, path: string): Promise<string | null> {
  const hash = createHash('sha1');
  const file = await open(path, 'wx');
  try {
    const reader = ctx.stream(stream);
    for await (const chunk of reader) {
      hash.update(chunk);
      await file.writeFile(chunk);
    }
    if (!reader.found) return null;
  } finally {
    await file.close();
  }
  return hash.digest('hex');
}

async function inspectFile(path: string, media: MediaKind, hash: string | null): Promise<MediaInspection> {
  let file: FileHandle;
  try {
    file = await open(path, 'r');
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return { state: 'absent' };
    if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') return { state: 'locked' };
    throw err;
  }
  try {
    const info = await file.stat();
    if (!info.isFile()) return { state: 'absent' };
    const bytes = info.size;
    const read = async (offset: number, length: number): Promise<Uint8Array> => {
      const buffer = new Uint8Array(length);
      const { bytesRead } = await file.read(buffer, 0, length, offset);
      return buffer.subarray(0, bytesRead);
    };
    const header = await readMediaHeader(read);
    if (header === null || !header.mime.startsWith(media + '/')) {
      return { state: (await isLfsPointer(read)) ? 'lfs-pointer' : 'unrecognized', bytes };
    }
    const { mime, width, height } = header;
    if (width !== null && height !== null && width * height > MAX_IMAGE_PIXELS) {
      return { state: 'too-many-pixels', bytes, width, height };
    }
    return { state: 'ok', mime, bytes, width, height, fingerprint: hash ?? `${String(bytes)}:${String(info.mtimeMs)}` };
  } finally {
    await file.close();
  }
}

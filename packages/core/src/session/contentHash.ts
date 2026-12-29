import { createHash } from 'node:crypto';

/**
 * 中身の指紋（sha1 の 16 進）。未マージのファイルを書き戻す直前に、比較を作ったときと同じ中身かを照合するのに使う
 * （Excel の作業ツリー・index の段〔決定 34〕、Unity の作業ツリー〔決定 32〕）。文字列は UTF-8 のバイト列で数える。
 */
export function contentHash(data: Uint8Array | string): string {
  return createHash('sha1').update(data).digest('hex');
}

const SLICE_BYTES = 8 * 1024 * 1024;

/** `contentHash` と同じ値を、少しずつ譲りながら数える。main で大きなファイルを照合するときに使う（決定 36）。 */
export async function contentHashYielding(data: Uint8Array): Promise<string> {
  const hash = createHash('sha1');
  for (let i = 0; i < data.length; i += SLICE_BYTES) {
    if (i > 0) await new Promise((resolve) => setImmediate(resolve));
    hash.update(data.subarray(i, i + SLICE_BYTES));
  }
  return hash.digest('hex');
}

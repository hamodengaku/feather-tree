/*
 * 画像・音声の形式と、画像の寸法を、先頭のバイト列から読む（決定 37）。
 *
 * 入力は信頼できない（クローンしてきたリポジトリの中身）。壊れていても投げず、「分からない」を返す。
 */

/** ファイルの一部を読む口。末尾を越えた分は短く返る。 */
export type ReadAt = (offset: number, length: number) => Promise<Uint8Array>;

export interface MediaHeader {
  readonly mime: 'image/png' | 'image/jpeg' | 'audio/wav' | 'audio/ogg' | 'audio/mpeg';
  /** 画像だけ。 */
  readonly width: number | null;
  readonly height: number | null;
}

const HEAD_BYTES = 64;
/** JPEG の寸法を探すときに辿る区画の上限（壊れたファイルで延々と辿らない）。 */
const MAX_JPEG_SEGMENTS = 1000;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const LFS_POINTER = 'version https://git-lfs';

function startsWith(bytes: Uint8Array, expected: readonly number[]): boolean {
  return bytes.length >= expected.length && expected.every((b, i) => bytes[i] === b);
}

function ascii(bytes: Uint8Array, start: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(start, start + length));
}

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** Git LFS のポインタか（作業ツリーに実体が無い）。 */
export async function isLfsPointer(read: ReadAt): Promise<boolean> {
  return ascii(await read(0, LFS_POINTER.length), 0, LFS_POINTER.length) === LFS_POINTER;
}

/** 形式を見分ける。知らない形式・寸法の読めない画像なら null。 */
export async function readMediaHeader(read: ReadAt): Promise<MediaHeader | null> {
  const head = await read(0, HEAD_BYTES);
  if (startsWith(head, PNG_SIGNATURE)) return pngHeader(head);
  if (startsWith(head, [0xff, 0xd8, 0xff])) return jpegHeader(read);
  const audio = (mime: MediaHeader['mime']): MediaHeader => ({ mime, width: null, height: null });
  if (ascii(head, 0, 4) === 'RIFF' && ascii(head, 8, 4) === 'WAVE') return audio('audio/wav');
  if (ascii(head, 0, 4) === 'OggS') return audio('audio/ogg');
  if (ascii(head, 0, 3) === 'ID3' || isMp3Frame(head)) return audio('audio/mpeg');
  return null;
}

function pngHeader(head: Uint8Array): MediaHeader | null {
  if (head.length < 24 || ascii(head, 12, 4) !== 'IHDR') return null;
  return sized('image/png', view(head).getUint32(16), view(head).getUint32(20));
}

function sized(mime: MediaHeader['mime'], width: number, height: number): MediaHeader | null {
  return width > 0 && height > 0 ? { mime, width, height } : null;
}

/** 区画を先頭から辿り、寸法の載っている区画（SOF）を探す。EXIF などの長い区画は読まずに飛ばす。 */
async function jpegHeader(read: ReadAt): Promise<MediaHeader | null> {
  let offset = 2;
  for (let i = 0; i < MAX_JPEG_SEGMENTS; i += 1) {
    const bytes = await read(offset, 9);
    if (bytes.length < 4 || bytes[0] !== 0xff) return null;
    const marker = bytes[1] ?? 0;
    // 詰め物の 0xff
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    // SOF0〜SOF15。ただし DHT(c4) / JPG(c8) / DAC(cc) は寸法を持たない
    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) {
      return bytes.length < 9 ? null : sized('image/jpeg', view(bytes).getUint16(7), view(bytes).getUint16(5));
    }
    // 画像の本体まで来た（寸法が無い）
    if (marker === 0xda || marker === 0xd9) return null;
    const length = view(bytes).getUint16(2);
    if (length < 2) return null;
    offset += 2 + length;
  }
  return null;
}

/** ID3 タグの無い MP3。フレームの同期語と、ありえない値（予約）でないことを見る。 */
function isMp3Frame(head: Uint8Array): boolean {
  const [a = 0, b = 0, c = 0] = head;
  const layer3 = (b & 0x06) === 0x02;
  const versionOk = (b & 0x18) !== 0x08;
  const bitrateOk = (c & 0xf0) !== 0xf0;
  const rateOk = (c & 0x0c) !== 0x0c;
  return a === 0xff && (b & 0xe0) === 0xe0 && layer3 && versionOk && bitrateOk && rateOk;
}

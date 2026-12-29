/*
 * 差分ペインで中身を見せるファイル（決定 37）。**拡張子だけで決める。**
 *
 * git の `binary` は使えない。Git LFS で管理していると、差分はポインタのテキストになるため。
 * 中身の形式は、読む側（core/src/media/）が先頭のバイト列で確かめる。
 */

export type MediaKind = 'image' | 'audio';

export const MEDIA_EXTENSIONS: Readonly<Record<MediaKind, readonly string[]>> = {
  image: ['.png', '.jpg', '.jpeg'],
  audio: ['.wav', '.ogg', '.mp3'],
};

/** そのパスを画像・音声として見せるか。どちらでもなければ null。 */
export function mediaKindOf(path: string): MediaKind | null {
  const lower = path.toLowerCase();
  if (MEDIA_EXTENSIONS.image.some((ext) => lower.endsWith(ext))) return 'image';
  if (MEDIA_EXTENSIONS.audio.some((ext) => lower.endsWith(ext))) return 'audio';
  return null;
}

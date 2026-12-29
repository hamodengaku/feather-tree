/*
 * Unity の画面で見せるファイル（決定 32・38）。**拡張子だけで決める。**
 * 中身が Unity の YAML かどうかは、解析する側（core）が確かめる。
 */

/** `.anim`（AnimationClip）。ヒエラルキーではなくドープシートで見せる（決定 32 の 2026-11-26 追記）。 */
const ANIM_EXTENSION = '.anim';
/** Unity の画面が解釈できるファイル。増やすときはここだけ。 */
const UNITY_EXTENSIONS = ['.prefab', '.unity', ANIM_EXTENSION] as const;

export function isUnityPath(path: string): boolean {
  const lower = path.toLowerCase();
  return UNITY_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function isAnimPath(path: string): boolean {
  return path.toLowerCase().endsWith(ANIM_EXTENSION);
}

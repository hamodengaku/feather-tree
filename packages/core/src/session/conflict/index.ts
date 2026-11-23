/*
 * 未マージの解消の共通の骨格（docs/08-refactor-plan.md 4.7）。
 *
 * | 段           | ここ                                  |
 * |--------------|---------------------------------------|
 * | 門           | gate.ts（`assertConflictTarget`）     |
 * | トークン     | identity.ts（`conflictToken`）        |
 * | 照合         | writer.ts（読み直し → 同一性の比較）  |
 * | 上書きの確認 | overwrite.ts（`overwriteConfirmation`）|
 * | 書き込み     | writer.ts（バイト列・世代・自分の書き出しの記録）|
 * | 持ち越し     | identity.ts（`carryKey`）             |
 *
 * 形式ごとのもの（両側を読む・計画する・組み立てる）は text.ts（テキスト）、../excelConflict.ts（CSV・ブック）、
 * ../unityConflict.ts（Unity）にある。
 */

export { assertConflictTarget, requireUnmerged, type ConflictGateSource, type ConflictTarget } from './gate.js';
export { carryKey, conflictToken, type ConflictIdentity } from './identity.js';
export { OwnWrites, overwriteConfirmation, type OverwriteCheck, type WorktreeMatch } from './overwrite.js';
export {
  FINGERPRINT_ABSENT,
  FINGERPRINT_UNKNOWN,
  readConflictWorktree,
  type ConflictReadSource,
  type ConflictWorktree,
} from './worktree.js';
export {
  fingerprintIdentity,
  writeConflict,
  type ConflictExecuted,
  type ConflictWrite,
  type ConflictWriteHost,
  type ConflictWriteOptions,
  type Identified,
} from './writer.js';
export { textConflictWrite, type ConflictSelection, type TextResolution } from './text.js';

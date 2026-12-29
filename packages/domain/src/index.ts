/*
 * @feathertree/domain — FeatherTree の規則の純関数（docs/08-refactor-plan.md 4.6、決定 35 の ①）。
 *
 * 依存なし・Node も DOM も使わない。core（main プロセス）と renderer の両方が使う。
 *
 * renderer は core を参照できない（プロセスの境界を参照の向きで守っている）ので、以前は core にある規則を
 * renderer に**写して**いた。写しは放っておくと食い違う。両方が要る規則はここに置き、写しを作らない。
 */

export {
  commitPushTarget,
  localBranchNameOf,
  preferredRemote,
  splitRemoteBranch,
  unambiguousRemote,
  upstreamRemoteOf,
} from './refs.js';
export type { BranchLike, PushTarget, RemoteBranchName } from './refs.js';

// Excel のコンフリクトの採り方（決定 34）
export * from './excelConflict/index.js';

// コミット情報・stash メッセージとして保存してよい値
export { MAX_IDENTITY_LENGTH, describeIdentityRejection, validateIdentityValue } from './gitIdentity.js';
export type { IdentityRejection } from './gitIdentity.js';
export { MAX_STASH_MESSAGE_LENGTH, describeStashMessageRejection, validateStashMessage } from './stashMessage.js';
export type { StashMessageRejection } from './stashMessage.js';

// 確認が要る操作の一覧と文言（決定 16）
export { DESTRUCTIVE_ACTIONS, describeAction, requiresConfirmation } from './destructiveActions.js';
export type { ConfirmationSpec, DestructiveAction } from './destructiveActions.js';

// GIT_SSH_COMMAND の形（決定 13）
export { formatSshCommand, quoteForShell } from './sshCommand.js';

// Unity の未マージ表示の採用側（決定 32）
export {
  adoptedSide,
  conflictEntryIndex,
  isConflictNode,
  unchosenCount,
  unityColumnLabels,
  writeBlocker,
} from './unityConflict.js';
export type { UnityConflictEntryLike, UnityConflictLike } from './unityConflict.js';

// 画像・音声のプレビューの対象（決定 37）
export { MEDIA_EXTENSIONS, mediaKindOf } from './mediaPath.js';
export type { MediaKind } from './mediaPath.js';
export { isAnimPath, isUnityPath } from './unityPath.js';

// エラーの種別
export type { AppErrorKind } from './errors.js';

// セッションの断面と世代
export { SLICES, ZERO_REVISIONS, advancedSlices } from './slices.js';
export type { Revisions, SliceName } from './slices.js';

// 設定の定義（好み・レイアウト・ワークスペース・リポジトリ別・内部の記録）
export * from './settings/fields.js';
export * from './settings/definitions.js';

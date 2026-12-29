// アプリ制御層の公開 API。
// electron を import しないため、CLI や別 UI からも同じロジックを使える。

export { locateGit } from './env/gitLocator.js';
export type { GitLocation, GitLocatorDeps, GitSource } from './env/gitLocator.js';
export { locateTerminal } from './env/terminalLocator.js';
export type { TerminalLaunch, TerminalLocatorDeps } from './env/terminalLocator.js';
export { buildSshCommand, gitSshEnv, sshKeyFor } from './env/sshCommand.js';
export { locateSsh } from './env/sshLocator.js';
export type { SshLocatorDeps } from './env/sshLocator.js';
export { findOnPath } from './env/pathSearch.js';
export { augmentPathForMac } from './env/macPath.js';
export {
  checkGitVersion,
  MIN_GIT_MAJOR,
  MIN_GIT_MINOR,
} from './env/gitVersion.js';
export type { GitVersionCheck } from './env/gitVersion.js';

// 土台の再輸出。アプリ側の import 元を 1 つに保つため。
export { CommandLog, RefreshCoordinator, SettingsStore } from '@feathertree/base-core';
export type { CommandLogEntry } from '@feathertree/base-core';

export { mapGitOutput, mapGitStderr, toMappedError } from './policy/errorMapping.js';
export { gitInstallGuide } from './policy/gitInstallGuide.js';
export type { GitInstallGuide } from './policy/gitInstallGuide.js';
export type { FtErrorKind, MappedError } from './policy/errorMapping.js';
export {
  DESTRUCTIVE_ACTIONS,
  describeAction,
  requiresConfirmation,
} from '@feathertree/domain';
export type { ConfirmationSpec, DestructiveAction } from '@feathertree/domain';
export { OPEN_EXECUTABLE_CONFIRMATION, isExecutableFileName } from './policy/executableFile.js';
export {
  MAX_IDENTITY_LENGTH,
  describeIdentityRejection,
  validateIdentityValue,
} from '@feathertree/domain';
export type { IdentityRejection } from '@feathertree/domain';
export {
  MAX_STASH_MESSAGE_LENGTH,
  describeStashMessageRejection,
  validateStashMessage,
} from '@feathertree/domain';
export type { StashMessageRejection } from '@feathertree/domain';

export {
  DEFAULT_LAYOUT,
  DEFAULT_SETTINGS,
  LAYOUT_VERSION,
  SETTINGS_VERSION,
  isLegacySettings,
  migrateLegacySettings,
  normalizeLayout,
  normalizeRepositorySettings,
  normalizeSettings,
  repositorySettingsFor,
  serializeLayout,
  serializeSettings,
  withRepositorySettings,
} from './settings/schema.js';
export { AppSettingsStore } from './settings/settingsStore.js';
export type { SettingsIo, SettingsPaths } from './settings/settingsStore.js';
export type {
  AppSettings,
  InternalRecord,
  Layout,
  Preferences,
  RefocusUpdateMode,
  RepositorySettings,
  ThemeName,
  ViewMode,
  Workspace,
} from './settings/schema.js';

export { RepositorySession } from './session/repositorySession.js';
export type { CommandStart, Executed, OperationStep, SessionDeps } from './session/repositorySession.js';
export { HELD_SLICES, SLICES, SliceClock, ZERO_REVISIONS } from './session/slices.js';
export type { HeldSlice, Revisions, SessionChange, SliceName } from './session/slices.js';
export { OPERATION_EFFECTS } from './session/effects.js';
export type { OperationEffect, OperationName } from './session/effects.js';
export { BrokenRepositoryError, RestoreTimeoutError, SessionManager, displayNameOf } from './session/sessionManager.js';
export { buildScriptIndex, EMPTY_SCRIPT_INDEX, extractGuid } from './session/scriptIndex.js';
export type { ScriptIndex } from './session/scriptIndex.js';
export { isAnimPath, isUnityPath } from '@feathertree/domain';
export type { CommitFileSource } from './session/commitFile.js';
export { unityConflictToken, unityOverwriteCheck } from './session/unityViews.js';
export type { UnityHandle } from './session/unityViews.js';
export { unityConflictWrite } from './session/unityConflict.js';
// 未マージの解消の共通の骨格（docs/08-refactor-plan.md 4.7）
export {
  FINGERPRINT_ABSENT,
  FINGERPRINT_UNKNOWN,
  OwnWrites,
  assertConflictTarget,
  carryKey,
  conflictToken,
  fingerprintIdentity,
  overwriteConfirmation,
  readConflictWorktree,
  requireUnmerged,
  textConflictWrite,
  writeConflict,
} from './session/conflict/index.js';
export type {
  ConflictGateSource,
  ConflictIdentity,
  ConflictTarget,
  ConflictWorktree,
  ConflictWrite,
  ConflictWriteHost,
  ConflictWriteOptions,
  OverwriteCheck,
  TextResolution,
  WorktreeMatch,
} from './session/conflict/index.js';
export type {
  UnityConflict,
  UnityFormat,
  UnityRefusal,
  UnityAnimKeyDetail,
  UnityHead,
  UnityPage,
  UnityRow,
} from './session/unityView.js';
export type { CloneOutcome, CloneTarget, SessionInfo } from './session/sessionManager.js';

// Excel 差分（決定 33）
export { excelCarryKey, excelOverwriteCheck, excelToken } from './session/excelViews.js';
export type { ExcelHandle } from './session/excelViews.js';
export type { ExcelHead, ExcelSheetHead, ExcelSheetLayout } from './session/excelDocument.js';
export type {
  ExcelConflictSource,
  ExcelMarkerState,
  ExcelSideState,
  ExcelWorktreeMatch,
} from './session/excelView.js';
// Excel のコンフリクトの採用（決定 34）
export { MAX_CONFLICT_CELLS } from './session/excelConflict.js';
export type {
  ExcelBlockReason,
  ExcelBlockedTarget,
  ExcelBothOrder,
  ExcelCellChoices,
  ExcelConflictSide,
  ExcelConflictTargets,
  ExcelResolveRequest,
} from './session/excelConflict.js';
export { removeOrphanedMedia } from './session/mediaPreview.js';
export type { MediaContent, MediaPreview, MediaState } from './session/mediaPreview.js';
// 重いファイルを作業スレッドで読む共通の流れ（決定 36）
export { localDocuments } from './document/localPort.js';
export { runDocumentWorker, workerDocuments } from './document/workerPort.js';
export type { OpenDocumentPort } from './document/protocol.js';
export { isExcelPath, isOpenableExcelPath, listExcelFiles, MAX_EXCEL_FILES } from './session/excelFiles.js';
export type { ExcelFileEntry, ExcelFileList } from './session/excelFiles.js';
export { zlibInflater } from './session/zlibInflater.js';
// main が excel 層を直接知らずに済むよう、DTO への写しに要るものだけを通す
export { DEFAULT_LIMITS as EXCEL_LIMITS } from '@feathertree/excel';
export type { CellDetail, CellStyle, RowDiff, RowPageEntry, SheetGeometry, StyleTable } from '@feathertree/excel';

// クローン（決定 9 / 対応表 #37〜#41）
export { CloneProgressTracker, parseProgressLine, planStages } from './clone/cloneProgress.js';
export type {
  CloneMode,
  CloneStage,
  CloneStageGroup,
  CloneStageState,
  CloneStep,
  FeedResult,
  ParsedProgress,
  StepOutcome,
} from './clone/cloneProgress.js';
export { cleanStderr, runClone } from './clone/cloneRunner.js';
export type {
  CloneProgressListener,
  CloneResultKind,
  CloneRunDeps,
  CloneRunRequest,
  CloneRunResult,
} from './clone/cloneRunner.js';
export {
  MAX_HINTS,
  cancelledHint,
  cloneHints,
  gitNotFoundHint,
  lfsMissingHint,
  sshEndpoint,
} from './policy/cloneHints.js';
export { redactUrl } from './policy/redactUrl.js';
export type { CloneHint, CloneHintContext, SshEndpoint } from './policy/cloneHints.js';
export {
  MAX_EXPLICIT_PATHS,
  filterEntries,
  pageEntries,
  resolveTarget,
} from './session/statusView.js';
export type {
  OperationTarget,
  StatusFilter,
  StatusGroup,
  StatusPage,
  StatusSummary,
} from './session/statusView.js';

export {
  ConflictUnsupportedError,
  NoSnapshotError,
  NotUnmergedError,
  SessionOperations,
  StaleDiffError,
  StaleStashError,
  TooManyPathsError,
} from './session/operations.js';
export type { ConflictSelection, HunkSelection, StashSelection } from './session/operations.js';
export type { OperationOutcome, StashOutcome } from './session/operations.js';

// hunk / 行単位の可否判定（対応表 #33 / #34）。
// main はボタンの出し分けのためにこれを DTO へ写す。git 層の関数をそのまま通す。
export { canBuildPatch } from '@feathertree/git';
// ブランチ削除（#16）の「未マージなので -d が断った」。main が確認（delete-unmerged-branch）に読み替える
export { BranchNotMergedError } from '@feathertree/git';
export type { PatchRefusal } from '@feathertree/git';

// コンフリクトの表示と採用。main は git 層に依存しないので、core が素通しする。
export type {
  ConflictChoice,
  ConflictFile,
  ConflictLine,
  ConflictLineKind,
  ConflictSection,
} from '@feathertree/git';

// stash（決定 31）。同じ理由で core が素通しする。
export type { StashEntry } from '@feathertree/git';

// アプリ終了時の後始末（docs/01-architecture.md 11 章）。
// main は @feathertree/git に依存していないので、core が素通しする。
export { killAllGitProcesses, runningGitCount } from '@feathertree/git';

// 更新通知（決定 29）。electron を知らない純関数だけをここに置く。
export { compareVersions, isNewer, parseReleaseTag } from './update/version.js';
export type { Version } from './update/version.js';
export { UPDATE_CHECK_INTERVAL_MS, evaluateLatestRelease, shouldCheck } from './update/updateCheckPolicy.js';
export type { LatestRelease } from './update/updateCheckPolicy.js';

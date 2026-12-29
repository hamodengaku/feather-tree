/*
 * renderer の状態層のテスト用の偽の橋（docs/08-refactor-plan.md 4.11「汎用の fake と settle()」）。
 *
 * 橋は契約から組む（`createBridge` に偽の下回りを渡す）ので、**本物と同じ形**になり、契約に呼び出しを足しても
 * ここを書き足さなくてよい。既定の応答が無い呼び出しは `{ ok: true, value: null }` を返す。
 *
 * 持つもの:
 *   - 呼び出しの記録（どの呼び出しが、どの入力で、何回）
 *   - 呼び出しごとの応答の差し替え（成功・失敗・確認つきで断る・待たせる・投げる）
 *   - 通知を届ける口（`emit`）と、確認の合言葉（`needs-confirmation` に token を添え、`confirm(token)` で続きを実行）
 *   - 小さな偽のリポジトリの模型（タブごと）。main の約束を写す:
 *       状態を変えうる呼び出しは、効果表（core の effects.ts）のとおりに断面の世代を進め、結果に `revs` を載せる。
 *       同じ世代を `sessionChanged` でも送る。**送るのは結果を返す直前**（main は列の仕事の終わりに通知してから応答する）。
 *       失敗でも状態が動く操作（マージの競合など）は、`fail` で失敗させると `onFailure` の断面だけを進めて通知する
 */
import {
  CONFIRM_CHANNEL,
  channelOf,
  eventChannelOf,
  type InputOf,
  type OutputOf,
  type PayloadOf,
} from '@feathertree/base-contract';
import {
  DEFAULT_INTERNAL,
  DEFAULT_LAYOUT,
  DEFAULT_PREFERENCES,
  DEFAULT_WORKSPACE,
  SLICES,
  mediaKindOf,
  type SliceName,
} from '@feathertree/domain';
import {
  contract,
  createBridge,
  type AppInfoDto,
  type Bridge,
  type BranchDto,
  type CloneOutcomeDto,
  type CommandLogEntryDto,
  type CommitFileChangeDto,
  type CommitSummaryDto,
  type ConflictFileDto,
  type ConflictSectionDto,
  type Contract,
  type EnvironmentDto,
  type ExcelConflictDto,
  type ExcelFileEntryDto,
  type ExcelRowDiffDto,
  type ExcelRowPageDto,
  type ExcelSheetLayoutDto,
  type ExcelViewDto,
  type FileDiffDto,
  type FileEntryDto,
  type FtErrorDto,
  type GitIdentityDto,
  type HeadInfoDto,
  type LayoutDto,
  type MediaPreviewDto,
  type OperationTargetDto,
  type PreferencesDto,
  type RepositorySettingsDto,
  type Result,
  type SessionDto,
  type StashEntryDto,
  type StashRefDto,
  type UnityAnimDto,
  type UnityAnimKeyDetailDto,
  type UnityFormatDto,
  type UnityNodeDetailDto,
  type UnityNodeDto,
  type UnityViewDto,
  type UnityViewPageDto,
  type UpdateStateDto,
} from '@feathertree/ipc';
import { deferred, flush, type Deferred } from '@feathertree/testkit/async';
import { TabActivity } from '../src/lib/tabActivity.js';
import { AppShell } from '../src/state/shell.svelte.js';

/* ---------------------------------------------------------------- 契約から導く名前と型 */

type Features = Contract['features'];

/** 呼び出しの名前（`worktree.stage` の形）。契約から導くので、打ち間違いは型で落ちる。 */
export type CallName = {
  [F in keyof Features & string]: `${F}.${keyof Features[F] & string}`;
}[keyof Features & string];

type EndpointAt<N extends string> = N extends `${infer F}.${infer M}`
  ? F extends keyof Features
    ? M extends keyof Features[F]
      ? Features[F][M]
      : never
    : never
  : never;

export type InputFor<N extends CallName> = InputOf<EndpointAt<N>>;
export type OutputFor<N extends CallName> = OutputOf<EndpointAt<N>>;
export type EventName = keyof Contract['events'] & string;
export type EventPayload<E extends EventName> = PayloadOf<Contract['events'][E]>;

/** 記録した呼び出し 1 件。`confirmed` は確認の合言葉で続きとして実行されたもの。 */
export interface Call {
  readonly name: CallName;
  readonly input: unknown;
  readonly confirmed: boolean;
}

/** 応答の直前に行うこと（通知の送出など）を積む。 */
type Later = (fn: () => void) => void;

export interface HandlerContext<N extends CallName> {
  readonly input: InputFor<N>;
  /** 既定の振る舞い（模型）で応答を作る。 */
  next(): Result<OutputFor<N>>;
  /** 応答を返す直前に行う。 */
  later(fn: () => void): void;
}

export type Handler<N extends CallName> = (
  ctx: HandlerContext<N>,
) => Result<OutputFor<N>> | Promise<Result<OutputFor<N>>>;

type DefaultHandlers = { [N in CallName]?: (input: InputFor<N>, later: Later) => Result<OutputFor<N>> };

const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const failure = (error: FtErrorDto): Result<never> => ({ ok: false, error });

/* ---------------------------------------------------------------- 効果表（core の effects.ts の写し。要る分だけ） */

interface Effect {
  readonly onSuccess: readonly SliceName[];
  readonly onFailure: readonly SliceName[];
}

const NONE: readonly SliceName[] = [];

const EFFECTS = {
  stage: { onSuccess: ['status'], onFailure: NONE },
  unstage: { onSuccess: ['status'], onFailure: NONE },
  stageHunks: { onSuccess: ['status'], onFailure: NONE },
  unstageHunks: { onSuccess: ['status'], onFailure: NONE },
  discard: { onSuccess: ['status'], onFailure: NONE },
  deleteUntracked: { onSuccess: ['status'], onFailure: NONE },
  commit: { onSuccess: ['status', 'branches', 'log'], onFailure: NONE },
  switchBranch: { onSuccess: ['status', 'log'], onFailure: NONE },
  switchToRemoteBranch: { onSuccess: ['status', 'branches', 'log'], onFailure: NONE },
  createBranch: { onSuccess: ['status', 'branches', 'log'], onFailure: NONE },
  deleteBranch: { onSuccess: ['branches', 'log'], onFailure: NONE },
  mergeBranch: { onSuccess: ['status', 'branches', 'log'], onFailure: ['status'] },
  abortMerge: { onSuccess: ['status'], onFailure: ['status'] },
  fetch: { onSuccess: ['status', 'branches', 'log'], onFailure: NONE },
  pull: { onSuccess: ['status', 'branches', 'log'], onFailure: ['status', 'branches', 'log'] },
  push: { onSuccess: ['status', 'branches', 'log'], onFailure: NONE },
  saveStash: { onSuccess: ['status', 'stashes'], onFailure: ['status', 'stashes'] },
  applyStash: { onSuccess: ['status'], onFailure: ['status'] },
  popStash: { onSuccess: ['status', 'stashes'], onFailure: ['status', 'stashes'] },
  dropStash: { onSuccess: ['stashes'], onFailure: NONE },
  writeWorktree: { onSuccess: ['worktree'], onFailure: ['worktree'] },
} as const satisfies Record<string, Effect>;

type OperationName = keyof typeof EFFECTS;

/** 呼び出しが、効果表のどの行にあたるか。状態を変えない呼び出しは null。 */
function operationOf(name: CallName, input: unknown, repo: FakeRepo): OperationName | null {
  const value = input as { readonly name?: string; readonly drop?: boolean };
  switch (name) {
    case 'worktree.stage':
      return 'stage';
    case 'worktree.unstage':
      return 'unstage';
    case 'worktree.stageHunks':
      return 'stageHunks';
    case 'worktree.unstageHunks':
      return 'unstageHunks';
    case 'worktree.discard':
      return 'discard';
    case 'worktree.deleteUntracked':
      return 'deleteUntracked';
    case 'worktree.commit':
      return 'commit';
    case 'branch.switch':
      return repo.isLocalBranch(value.name ?? '') ? 'switchBranch' : 'switchToRemoteBranch';
    case 'branch.create':
      return 'createBranch';
    case 'branch.delete':
      return 'deleteBranch';
    case 'branch.merge':
      return 'mergeBranch';
    case 'branch.abortMerge':
      return 'abortMerge';
    case 'remote.fetch':
      return 'fetch';
    case 'remote.pull':
      return 'pull';
    case 'remote.push':
      return 'push';
    case 'stash.save':
      return 'saveStash';
    case 'stash.apply':
      return value.drop === true ? 'popStash' : 'applyStash';
    case 'stash.drop':
      return 'dropStash';
    case 'diff.resolveConflict':
    case 'unity.resolveConflict':
    case 'excel.resolveConflict':
      return 'writeWorktree';
    default:
      return null;
  }
}

/* ---------------------------------------------------------------- 素材 */

export function entry(path: string, over: Partial<FileEntryDto> = {}): FileEntryDto {
  return { kind: 'ordinary', path, staged: '.', worktree: 'M', ...over };
}

export function commit(oid: string, over: Partial<CommitSummaryDto> = {}): CommitSummaryDto {
  return {
    oid,
    shortOid: oid.slice(0, 7),
    parents: [],
    authorName: '作者',
    authorEmail: 'author@example.com',
    authoredAt: '2026-09-10T12:00:00+09:00',
    committerName: '作者',
    committerEmail: 'author@example.com',
    committedAt: '2026-09-10T12:00:00+09:00',
    subject: `件名 ${oid}`,
    body: '',
    ...over,
  };
}

/** stash 1 件。番号と oid を別に持つのは実物と同じ（oid は契約の形＝16 進）。 */
export function stash(index: number, over: Partial<StashEntryDto> = {}): StashEntryDto {
  const oid = stashOid(index);
  return {
    index,
    ref: `stash@{${String(index)}}`,
    oid,
    shortOid: oid.slice(0, 7),
    authoredAt: '2026-09-20T12:00:00+09:00',
    message: `On main: 退避 ${String(index)}`,
    ...over,
  };
}

export function stashOid(index: number): string {
  return 'abcdef' + String(index).padStart(4, '0');
}

export function branch(shortName: string, over: Partial<BranchDto> = {}): BranchDto {
  return {
    refName: `refs/heads/${shortName}`,
    shortName,
    isRemote: false,
    isHead: false,
    oid: 'abc',
    upstream: null,
    ahead: 0,
    behind: 0,
    gone: false,
    committedAt: '2026-09-10T12:00:00+09:00',
    subject: 'ダミー',
    ...over,
  };
}

export function logEntry(seq: number, sessionId: string | null, args: string[] = ['status']): CommandLogEntryDto {
  return { seq, at: '2026-09-13T12:00:00.000Z', cwd: 'D:/repo', args, exitCode: 0, elapsedMs: 1, sessionId };
}

export const HEAD: HeadInfoDto = { oid: 'abc', branch: 'main', detached: false, upstream: null, ahead: 0, behind: 0 };

function withoutEntries(conflict: NonNullable<UnityViewDto['conflict']>) {
  const { ours, theirs, worktreeHasMarkers, resolvable, token, units } = conflict;
  return { ours, theirs, worktreeHasMarkers, resolvable, token, units };
}

export function mediaFor(path: string, over: Partial<MediaPreviewDto> = {}): MediaPreviewDto {
  return {
    path,
    kind: mediaKindOf(path) ?? 'image',
    state: 'ok',
    url: 'ft-media://preview/' + encodeURIComponent(path),
    bytes: 2048,
    width: 64,
    height: 32,
    detail: null,
    ...over,
  };
}

function diffFor(path: string): FileDiffDto {
  return { path, oldPath: null, binary: false, hunks: [], truncated: false, hunkStageable: true };
}

const DEFAULT_SECTION: ConflictSectionDto = {
  index: 0,
  startLine: 1,
  endLine: 5,
  ourLabel: 'HEAD',
  theirLabel: 'feature',
  baseLabel: null,
  ourCount: 1,
  theirCount: 1,
  lines: [],
  truncated: false,
};

const DEFAULT_UNITY_NODES: readonly UnityNodeDto[] = [
  {
    id: '100',
    parent: -1,
    depth: 0,
    kind: 'gameObject',
    classId: 1,
    name: 'Player',
    inherited: false,
    scriptSearchable: false,
    mark: 'changed',
    hasChangedDescendant: true,
  },
  {
    id: '101',
    parent: 0,
    depth: 1,
    kind: 'component',
    classId: 4,
    name: 'Transform',
    inherited: false,
    scriptSearchable: false,
    mark: 'changed',
    hasChangedDescendant: false,
  },
];

const DEFAULT_UNITY_ANIM: UnityAnimDto = {
  summary: {
    length: { before: '1', after: '1.2' },
    sampleRate: { before: '30', after: '30' },
    loop: { before: '1', after: '1' },
  },
  // main と同じ並び（イベント → パス → 種別。ルートのパス '' が先頭）
  curves: [
    { id: 'event', kind: 'event', path: '', attribute: '', mark: 'added', times: [0.5], marks: 'a' },
    { id: 'sprite', kind: 'pptr', path: '', attribute: 'm_Sprite', mark: 'same', times: [0], marks: 's' },
    { id: 'pos', kind: 'position', path: 'Root/Body', attribute: '', mark: 'changed', times: [0, 0.25, 0.5, 1], marks: 'scra' },
    { id: 'rot', kind: 'rotation', path: 'Root/Body', attribute: '', mark: 'same', times: [0, 1], marks: 'ss' },
    { id: 'tail', kind: 'scale', path: 'Root/Tail', attribute: '', mark: 'added', times: [0, 0.5], marks: 'aa' },
  ],
};

/* ---------------------------------------------------------------- タブ 1 枚ぶんの模型 */

/** main が 1 つのセッションについて持っているもの（の小さな模型）。テストから直接書き換えてよい。 */
export class FakeRepo {
  readonly id: string;
  staged: FileEntryDto[] = [];
  changes: FileEntryDto[] = [];
  branches: BranchDto[] = [];
  remotes: string[] = ['origin'];
  stashes: StashEntryDto[] = [];
  stashFiles: CommitFileChangeDto[] = [];
  commits: CommitSummaryDto[] = [];
  commitFiles: CommitFileChangeDto[] = [];
  head: HeadInfoDto = { ...HEAD };
  headMessage: string | null = ['HEAD の件名', '', 'HEAD の本文'].join(String.fromCharCode(10));
  conflictSections: readonly ConflictSectionDto[] = [DEFAULT_SECTION];
  /** 断面ごとの世代。進むことしかない。 */
  readonly revs: Record<SliceName, number> = { status: 1, branches: 1, remotes: 1, stashes: 1, log: 1, worktree: 1 };
  settings: RepositorySettingsDto = { sshKeyPath: null, branchExpanded: [] };
  identity: GitIdentityDto = {
    name: { value: 'Local Name', scope: 'local' },
    email: { value: 'local@example.invalid', scope: 'local' },
  };

  /* Unity（決定 32） */
  unityNodes: readonly UnityNodeDto[] = DEFAULT_UNITY_NODES;
  unityFormat: UnityFormatDto = 'yaml';
  unityStageable = true;
  unityRefusal: string | null = null;
  unityConflict: UnityViewDto['conflict'] = null;
  readonly unityDetails = new Map<string, UnityNodeDetailDto>();
  unityResolved = 3;
  /** `.anim`（`unityFormat = 'anim'` のときに出す）。 */
  unityAnim: UnityAnimDto | null = DEFAULT_UNITY_ANIM;
  /** `curveId + '@' + key` → キーの表。 */
  readonly unityKeyDetails = new Map<string, UnityAnimKeyDetailDto>();

  /* Excel（決定 33・34） */
  excelFiles: ExcelFileEntryDto[] = [
    { kind: 'ordinary', path: 'data/item.xlsx', staged: '.', worktree: 'M', openable: true },
    { kind: 'ordinary', path: 'data/legacy.xls', staged: '.', worktree: 'M', openable: false },
    { kind: 'untracked', path: 'data/new.xlsx', staged: '?', worktree: '?', openable: true },
  ];
  /** 次の getSheet / getRows / getCell を 1 回だけ diff-stale にする。 */
  excelStaleOnce = false;
  excelConflict: ExcelConflictDto | null = null;
  excelBlocked: readonly { row: number; col: number; reason: 'sheet-structure' | 'array-formula' | 'table-header' | 'unsafe-part' }[] = [];
  excelToken = '';
  #excelTokenSeq = 0;

  constructor(id: string) {
    this.id = id;
  }

  isLocalBranch(name: string): boolean {
    return this.branches.some((b) => !b.isRemote && b.shortName === name);
  }

  /** status の 'all'（1 パス 1 行）。ステージ済みと変更の両方にあるパスは 1 行にまとめる（実物と同じ）。 */
  allEntries(): FileEntryDto[] {
    const byPath = new Map<string, FileEntryDto>();
    for (const e of this.staged) byPath.set(e.path, e);
    for (const e of this.changes) {
      const staged = byPath.get(e.path);
      byPath.set(e.path, staged === undefined ? e : { ...staged, worktree: e.worktree });
    }
    return [...byPath.values()];
  }

  get counts() {
    return {
      staged: this.staged.length,
      unstaged: this.changes.filter((e) => e.kind === 'ordinary').length,
      untracked: this.changes.filter((e) => e.kind === 'untracked').length,
      unmerged: this.changes.filter((e) => e.kind === 'unmerged').length,
      total: this.allEntries().length,
    };
  }

  /** 対象の指定で、from から to へ動かす（to が null なら消す）。 */
  move(target: OperationTargetDto, from: FileEntryDto[], to: FileEntryDto[] | null): number {
    const moving =
      target.kind === 'paths' ? from.filter((e) => target.paths.includes(e.path)) : [...from];
    for (const e of moving) {
      from.splice(from.indexOf(e), 1);
      to?.push(e);
    }
    return moving.length;
  }

  unityViewFor(path: string, staged: boolean): UnityViewDto {
    const yaml = this.unityFormat === 'yaml';
    return {
      path,
      staged,
      format: this.unityFormat,
      nodes: yaml ? this.unityNodes : [],
      stageable: this.unityStageable,
      refusal: this.unityRefusal,
      changedNodeCount: yaml ? this.unityNodes.filter((n) => n.mark !== 'same').length : 0,
      conflict: this.unityConflict,
      anim: this.unityFormat === 'anim' ? this.unityAnim : null,
    };
  }

  excelViewFor(path: string): ExcelViewDto {
    this.#excelTokenSeq += 1;
    this.excelToken = 't' + String(this.#excelTokenSeq);
    const sheet = (index: number, name: string, changed: boolean) => ({
      index,
      oldName: name,
      newName: name,
      mark: changed ? ('changed' as const) : ('same' as const),
      renamed: false,
      kind: 'worksheet' as const,
      hidden: false,
      oldProblem: null,
      newProblem: null,
      changedRows: changed ? 1 : 0,
      addedRows: changed ? 1 : 0,
      removedRows: 0,
      changedCells: changed ? 3 : 0,
      positional: false,
      columnsTruncated: false,
    });
    const view: ExcelViewDto = {
      token: this.excelToken,
      path,
      headPath: path,
      old: { state: 'ok', bytes: 100, detail: null },
      new: { state: 'ok', bytes: 120, detail: null },
      sheets: [sheet(0, 'メモ', false), sheet(1, '売上', true)],
      vbaChanged: null,
      conflict: this.excelConflict,
    };
    // 未マージでセル単位に採れるとき: 売上シート（添字 1）の揃えた行 1 の B・C 列を衝突セルに、揃えた行 3 を行全体で決める所にする
    if (this.excelConflict?.cellResolvable !== true) return view;
    return {
      ...view,
      sheets: view.sheets.map((s) =>
        s.index === 1
          ? { ...s, conflict: { cells: [1, 1, 1, 2], rows: [3], blocked: [...this.excelBlocked] } }
          : { ...s, conflict: { cells: [], rows: [], blocked: [] } },
      ),
    };
  }

  /** 5 行 × 3 列。1 行目が変更、3 行目が追加。 */
  excelLayoutFor(sheet: number): ExcelSheetLayoutDto {
    return {
      token: this.excelToken,
      sheet,
      rowCount: 5,
      rowState: [0, 1, 0, 2, 0],
      rowHeight: [20, 20, 20, 20, 20],
      rowHidden: [0, 0, 0, 0, 0],
      colCount: 3,
      colWidth: [64, 64, 64],
      colHidden: [0, 0, 0],
      changedRows: sheet === 1 ? [1, 3] : [],
      frozen: null,
      old: { row: [0, 1, 2, -1, 3], merges: [], styles: [], defaultFontPt: 11, rowStyle: [-1, -1, -1, -1, -1], colStyle: [-1, -1, -1] },
      new: { row: [0, 1, 2, 3, 4], merges: [], styles: [], defaultFontPt: 11, rowStyle: [-1, -1, -1, -1, -1], colStyle: [-1, -1, -1] },
    };
  }

  excelRowsFor(sheet: number, start: number, count: number): ExcelRowPageDto {
    const layout = this.excelLayoutFor(sheet);
    const rows = [];
    for (let i = start; i < Math.min(layout.rowCount, start + count); i += 1) {
      const o = layout.old.row[i] ?? -1;
      const n = layout.new.row[i] ?? -1;
      const side = (row: number) => ({ row, cols: [0, 1], text: ['r' + String(row), String(row * 10)], kind: [2, 1], style: [0, 0] });
      rows.push({
        old: o >= 0 ? side(o) : null,
        new: n >= 0 ? side(n) : null,
        changedCols: layout.rowState[i] === 1 ? [1] : layout.rowState[i] === 2 ? [0, 1] : [],
      });
    }
    return { token: this.excelToken, sheet, start, rows };
  }

  excelRowDiffFor(path: string): ExcelRowDiffDto {
    return {
      token: this.excelToken,
      path,
      old: { state: 'ok', bytes: 100, detail: null },
      new: { state: 'ok', bytes: 120, detail: null },
      sheets: [
        {
          index: 1,
          oldName: '売上',
          newName: '売上',
          mark: 'changed',
          renamed: false,
          positional: false,
          hunks: [
            {
              columns: [0, 1],
              rows: [{ kind: 'changed', oldRow: 1, newRow: 1, old: ['剣', '1000'], new: ['剣', '1200'], changed: [1] }],
            },
          ],
        },
      ],
      truncated: false,
      vbaChanged: null,
    };
  }

  /** トークンの照合（main の requireExcel を模す）。 */
  excelStale(token: string): FtErrorDto | null {
    if (this.excelStaleOnce || token !== this.excelToken) {
      this.excelStaleOnce = false;
      return { kind: 'diff-stale', message: '表示中の Excel の比較が古くなっています。' };
    }
    return null;
  }
}

/* ---------------------------------------------------------------- 偽の橋 */

export class FakeApi {
  /** 契約から組んだ、本物と同じ形の橋。 */
  readonly api: Bridge;
  readonly calls: Call[] = [];
  /** `unity.getView` が小分けにした中身（番号順）。 */
  readonly #unityViews: UnityViewPageDto[][] = [];

  sessions: SessionDto[] = [
    { id: 's1', root: 'D:/repo-one', displayName: 'repo-one' },
    { id: 's2', root: 'D:/repo-two', displayName: 'repo-two' },
  ];
  activeId: string | null = 's1';
  /** フォルダ選択の結果。null ならキャンセル。 */
  pickResult: SessionDto | null = { id: 's3', root: 'D:/repo-three', displayName: 'repo-three' };
  preferences: PreferencesDto = { ...DEFAULT_PREFERENCES, theme: 'classic-dark', gitPath: 'C:/git/git.exe' };
  layout: LayoutDto = { ...DEFAULT_LAYOUT };
  environment: EnvironmentDto = {
    gitPath: 'C:/git/git.exe',
    gitSource: 'path',
    gitVersion: 'git version 2.40.0',
    sshPath: 'C:/Windows/System32/OpenSSH/ssh.exe',
    warning: null,
  };
  appInfo: AppInfoDto = {
    appVersion: '0.0.0',
    electronVersion: '44',
    chromeVersion: '144',
    nodeVersion: '24',
    userDataDir: 'D:/data',
    isPackaged: false,
  };
  updateState: UpdateStateDto = { outcome: 'unknown', version: null };
  commandLogEntries: CommandLogEntryDto[] = [];
  /** 設定画面のファイル選択（git.exe / SSH 鍵）の結果。null ならキャンセル。 */
  pickFileResult: string | null = null;
  clonePickResult: string | null = 'D:/work';
  cloneOutcome: CloneOutcomeDto = {
    result: 'succeeded',
    cancelled: false,
    session: { id: 's4', root: 'D:/work/cloned', displayName: 'cloned' },
    target: 'D:/work/cloned',
    stages: [],
    hints: [],
    followUps: [],
    log: 'FeatherTree クローンログ',
  };

  readonly #repos = new Map<string, FakeRepo>();
  readonly #names = new Map<string, CallName>();
  readonly #listeners = new Map<string, Set<(payload: unknown) => void>>();
  readonly #overrides = new Map<CallName, { readonly handler: Handler<CallName>; readonly once: boolean }[]>();
  readonly #throws = new Map<CallName, unknown>();
  readonly #confirmations = new Map<CallName, string>();
  readonly #tokens = new Map<string, { readonly name: CallName; readonly input: unknown }>();
  #tokenSeq = 0;
  #savedStashes = 0;
  readonly #gates = new Map<CallName, Deferred<void>[]>();
  readonly #held = new Map<CallName, Deferred<void>>();
  readonly #defaults: DefaultHandlers;

  constructor() {
    for (const feature of Object.keys(contract.features)) {
      const endpoints = contract.features[feature as keyof Features];
      for (const name of Object.keys(endpoints)) this.#names.set(channelOf(feature, name), `${feature}.${name}` as CallName);
    }
    this.#defaults = this.#buildDefaults();
    this.api = createBridge({
      invoke: (channel, input) => this.#invoke(channel, input),
      subscribe: (channel, listener) => {
        let set = this.#listeners.get(channel);
        if (set === undefined) {
          set = new Set();
          this.#listeners.set(channel, set);
        }
        set.add(listener);
        return () => set.delete(listener);
      },
    });
  }

  /* ------------------------------------------------ 模型 */

  /** そのセッションの模型。無ければ作る。 */
  repo(id: string): FakeRepo {
    let repo = this.#repos.get(id);
    if (repo === undefined) {
      repo = new FakeRepo(id);
      this.#repos.set(id, repo);
    }
    return repo;
  }

  /**
   * main が自発的に（ウィンドウ復帰・外部の操作の取り込みなどで）断面を進めたことにする。
   * 世代を進めて、すぐに `sessionChanged` を送る。
   */
  advance(sessionId: string, slices: readonly SliceName[]): void {
    const pending: (() => void)[] = [];
    this.#bump(this.repo(sessionId), slices, (fn) => pending.push(fn));
    for (const fn of pending) fn();
  }

  /** その世代を進め、応答の直前に通知を送る。status が進めば作業ツリーの世代も進む（main と同じ）。 */
  #bump(repo: FakeRepo, slices: readonly SliceName[], later: Later): void {
    if (slices.length === 0) return;
    const changed = new Set<SliceName>(slices);
    if (changed.has('status')) changed.add('worktree');
    for (const slice of changed) repo.revs[slice] += 1;
    const revs = { ...repo.revs };
    const list = SLICES.filter((s) => changed.has(s));
    later(() => this.emit('sessionChanged', { sessionId: repo.id, revs, changed: list }));
  }

  /** 効果表のとおりに世代を進める。 */
  #effect(name: CallName, input: unknown, outcome: keyof Effect, later: Later): void {
    const session = (input as { readonly session?: unknown } | null)?.session;
    if (typeof session !== 'string') return;
    const repo = this.repo(session);
    const op = operationOf(name, input, repo);
    if (op !== null) this.#bump(repo, EFFECTS[op][outcome], later);
  }

  /* ------------------------------------------------ 呼び出しの記録 */

  /** その呼び出しの回数（確認の続きとして実行された分も含む）。 */
  count(name: CallName): number {
    return this.calls.filter((c) => c.name === name).length;
  }

  /** その呼び出しの、最後の入力。 */
  last<N extends CallName>(name: N): InputFor<N> | undefined {
    return [...this.calls].reverse().find((c) => c.name === name)?.input as InputFor<N> | undefined;
  }

  /** その呼び出しの、すべての入力（古い順）。 */
  inputs<N extends CallName>(name: N): InputFor<N>[] {
    return this.calls.filter((c) => c.name === name).map((c) => c.input as InputFor<N>);
  }

  /** いまの記録の位置（`since` に渡す）。 */
  mark(): number {
    return this.calls.length;
  }

  /** その位置より後に記録した呼び出しの名前（古い順）。 */
  since(mark: number): CallName[] {
    return this.calls.slice(mark).map((c) => c.name);
  }

  /** 確認の合言葉で続きとして実行された呼び出しの名前。 */
  confirmed(): CallName[] {
    return this.calls.filter((c) => c.confirmed).map((c) => c.name);
  }

  /* ------------------------------------------------ 応答の差し替え */

  /** 応答を差し替える。`ctx.next()` で既定の振る舞いを呼べる。 */
  respond<N extends CallName>(name: N, handler: Handler<N>, options: { readonly once?: boolean } = {}): void {
    const list = this.#overrides.get(name) ?? [];
    list.push({ handler: handler as unknown as Handler<CallName>, once: options.once === true });
    this.#overrides.set(name, list);
  }

  /**
   * 失敗させる。効果表の `onFailure` に載っている断面は進めて通知する（失敗でも状態が動く操作）。
   * `mutate` で、失敗に伴う模型の変化（競合したファイルが一覧に出る、など）を足せる。
   */
  fail(
    name: CallName,
    error: FtErrorDto,
    options: { readonly once?: boolean; readonly mutate?: (repo: FakeRepo) => void } = {},
  ): void {
    this.respond(
      name,
      (ctx) => {
        const session = (ctx.input as { readonly session?: unknown } | null)?.session;
        if (typeof session === 'string') options.mutate?.(this.repo(session));
        this.#effect(name, ctx.input, 'onFailure', (fn) => ctx.later(fn));
        return failure(error);
      },
      options.once === undefined ? {} : { once: options.once },
    );
  }

  /** 呼び出しそのものを reject させる（IPC の失敗）。 */
  throwOn(name: CallName, error: unknown): void {
    this.#throws.set(name, error);
  }

  /** 差し替えをやめて既定の振る舞いに戻す。 */
  reset(name: CallName): void {
    this.#overrides.delete(name);
    this.#throws.delete(name);
    this.#confirmations.delete(name);
  }

  /** main が確認を求める呼び出しにする（合言葉つきで 'needs-confirmation' を返す）。 */
  requireConfirmation(name: CallName, action: string): void {
    this.#confirmations.set(name, action);
  }

  /** 以後のその呼び出しを、`release` まで返さない。 */
  hold(name: CallName): void {
    if (!this.#held.has(name)) this.#held.set(name, deferred<void>());
  }

  release(name: CallName): void {
    const held = this.#held.get(name);
    this.#held.delete(name);
    held?.resolve();
  }

  /** **次の 1 回だけ**、返った値の resolve まで応答を返さない（応答の順番を入れ替える）。 */
  gate(name: CallName): Deferred<void> {
    const gate = deferred<void>();
    const list = this.#gates.get(name) ?? [];
    list.push(gate);
    this.#gates.set(name, list);
    return gate;
  }

  /* ------------------------------------------------ 通知 */

  emit<E extends EventName>(name: E, payload: EventPayload<E>): void {
    for (const listener of [...(this.#listeners.get(eventChannelOf(name)) ?? [])]) listener(payload);
  }

  /* ------------------------------------------------ 下回り */

  async #invoke(channel: string, input: unknown): Promise<unknown> {
    if (channel === CONFIRM_CHANNEL) {
      const token = input as string;
      const stored = this.#tokens.get(token);
      // 合言葉は 1 回限り
      this.#tokens.delete(token);
      if (stored === undefined) return failure({ kind: 'not-found', message: '確認の合言葉が見つかりません' });
      return this.#dispatch(stored.name, stored.input, true);
    }
    const name = this.#names.get(channel);
    if (name === undefined) throw new Error('契約に無いチャネル: ' + channel);
    // 本物の IPC と同じく structured clone を通す（$state のプロキシを渡すとここで投げる）
    return this.#dispatch(name, structuredClone(input), false);
  }

  async #dispatch(name: CallName, input: unknown, confirmed: boolean): Promise<unknown> {
    this.calls.push({ name, input, confirmed });
    const gate = this.#gates.get(name)?.shift();
    const pending: (() => void)[] = [];
    const later: Later = (fn) => pending.push(fn);

    let result: Result<unknown>;
    const action = confirmed ? undefined : this.#confirmations.get(name);
    if (action !== undefined) {
      this.#tokenSeq += 1;
      const token = 'token-' + String(this.#tokenSeq);
      this.#tokens.set(token, { name, input });
      result = failure({
        kind: 'needs-confirmation',
        message: '確認が必要です',
        confirmation: { action, title: '確認', message: '本当に実行しますか', confirmLabel: '実行', recoverable: false, token },
      });
    } else if (this.#throws.has(name)) {
      await this.#wait(name, gate);
      throw this.#throws.get(name);
    } else {
      const list = this.#overrides.get(name) ?? [];
      const override = list[0];
      if (override?.once === true) list.shift();
      const ctx: HandlerContext<CallName> = {
        input: input as never,
        next: () => this.#model(name, input, later) as never,
        later,
      };
      result = override === undefined ? this.#model(name, input, later) : await override.handler(ctx);
    }

    await this.#wait(name, gate);
    for (const fn of pending) fn();
    return result;
  }

  async #wait(name: CallName, gate: Deferred<void> | undefined): Promise<void> {
    if (gate !== undefined) await gate.promise;
    for (let held = this.#held.get(name); held !== undefined; held = this.#held.get(name)) await held.promise;
  }

  #model(name: CallName, input: unknown, later: Later): Result<unknown> {
    const handler = this.#defaults[name] as ((input: unknown, later: Later) => Result<unknown>) | undefined;
    return handler === undefined ? ok(null) : handler(input, later);
  }

  /* ------------------------------------------------ 既定の振る舞い（模型） */

  #buildDefaults(): DefaultHandlers {
    const succeed = <T>(name: CallName, input: unknown, later: Later, value: T): Result<T> => {
      this.#effect(name, input, 'onSuccess', later);
      return ok(value);
    };
    const revsOf = (session: string) => ({ ...this.repo(session).revs });

    return {
      'app.getInfo': () => ok(this.appInfo),
      'app.getEnvironment': () => ok(this.environment),

      'settings.get': () => ok({ preferences: this.preferences, workspace: DEFAULT_WORKSPACE, internal: DEFAULT_INTERNAL }),
      'settings.update': ({ patch }) => {
        this.preferences = { ...this.preferences, ...(patch as Partial<PreferencesDto>) };
        return ok({ preferences: this.preferences, workspace: DEFAULT_WORKSPACE, internal: DEFAULT_INTERNAL });
      },
      'settings.pickFile': () => ok(this.pickFileResult),
      'settings.repository': ({ session }) => ok(this.repo(session).settings),
      'settings.setBranchExpanded': ({ session, expanded }) => {
        const repo = this.repo(session);
        repo.settings = { ...repo.settings, branchExpanded: [...expanded] };
        return ok(repo.settings);
      },
      'settings.getIdentity': ({ session }) => ok(this.repo(session).identity),
      'settings.setIdentity': ({ session, name, email }) => {
        const repo = this.repo(session);
        repo.identity = {
          name: name === null ? repo.identity.name : { value: name, scope: 'local' },
          email: email === null ? repo.identity.email : { value: email, scope: 'local' },
        };
        return ok(null);
      },
      'settings.setSshKey': ({ session, keyPath }) => {
        const repo = this.repo(session);
        repo.settings = { ...repo.settings, sshKeyPath: keyPath };
        return ok(repo.settings);
      },

      'layout.get': () => ok(this.layout),
      'layout.update': ({ patch }) => {
        this.layout = { ...this.layout, ...(patch as Partial<LayoutDto>) };
        return ok(this.layout);
      },

      'session.pickAndCreate': () => {
        const picked = this.pickResult;
        if (picked === null) return ok(null);
        if (!this.sessions.some((s) => s.id === picked.id)) this.sessions = [...this.sessions, picked];
        this.activeId = picked.id;
        return ok(picked);
      },
      'session.load': () => ok(null),
      'session.list': () => ok({ sessions: [...this.sessions], activeId: this.activeId }),
      'session.activate': ({ session }) => {
        this.activeId = session;
        return ok(null);
      },
      'session.close': ({ session }) => {
        this.sessions = this.sessions.filter((s) => s.id !== session);
        this.activeId = this.sessions[0]?.id ?? null;
        return ok(null);
      },
      'session.refresh': ({ session, scope }, later) => {
        const repo = this.repo(session);
        this.#bump(repo, scope === 'full' ? ['status', 'branches'] : ['status'], later);
        return ok({ id: session, revs: { ...repo.revs }, head: repo.head, counts: repo.counts });
      },
      'session.reorder': ({ order }) => {
        const byId = new Map(this.sessions.map((s) => [s.id, s]));
        this.sessions = order.map((id) => byId.get(id)).filter((s): s is SessionDto => s !== undefined);
        return ok(null);
      },

      'clone.pickDirectory': () => ok(this.clonePickResult),
      'clone.run': () => {
        const created = this.cloneOutcome.session;
        if (created !== null) {
          if (!this.sessions.some((s) => s.id === created.id)) this.sessions = [...this.sessions, created];
          this.activeId = created.id;
        }
        return ok(this.cloneOutcome);
      },
      'clone.cancel': () => ok(null),

      'status.getSummary': ({ session }) => {
        const repo = this.repo(session);
        return ok({ seq: repo.revs.status, counts: repo.counts, head: repo.head, hasSnapshot: true, revs: { ...repo.revs } });
      },
      'status.getPage': ({ session, offset, limit, filter }) => {
        const repo = this.repo(session);
        const group = filter?.group;
        const source = group === 'staged' ? repo.staged : group === 'all' ? repo.allEntries() : repo.changes;
        return ok({ seq: repo.revs.status, offset, entries: source.slice(offset, offset + limit), filteredTotal: source.length });
      },

      'worktree.stage': (input, later) => {
        const repo = this.repo(input.session);
        const affected = repo.move(input.target, repo.changes, repo.staged);
        return succeed('worktree.stage', input, later, { affected, revs: revsOf(input.session) });
      },
      'worktree.unstage': (input, later) => {
        const repo = this.repo(input.session);
        const affected = repo.move(input.target, repo.staged, repo.changes);
        return succeed('worktree.unstage', input, later, { affected, revs: revsOf(input.session) });
      },
      'worktree.stageHunks': (input, later) =>
        succeed('worktree.stageHunks', input, later, { affected: input.hunks.length, revs: revsOf(input.session) }),
      'worktree.unstageHunks': (input, later) =>
        succeed('worktree.unstageHunks', input, later, { affected: input.hunks.length, revs: revsOf(input.session) }),
      'worktree.discard': (input, later) => {
        const repo = this.repo(input.session);
        const affected = repo.move(input.target, repo.changes, null);
        return succeed('worktree.discard', input, later, { affected, revs: revsOf(input.session) });
      },
      'worktree.deleteUntracked': (input, later) => {
        const repo = this.repo(input.session);
        const untracked = repo.changes.filter((e) => e.kind === 'untracked');
        repo.changes = repo.changes.filter((e) => e.kind !== 'untracked');
        return succeed('worktree.deleteUntracked', input, later, { affected: untracked.length, revs: revsOf(input.session) });
      },
      'worktree.commit': (input, later) => {
        this.repo(input.session).staged = [];
        this.#effect('worktree.commit', input, 'onSuccess', later);
        return ok({ oid: 'newoid', revs: revsOf(input.session) });
      },

      'diff.get': ({ path }) => ok(diffFor(path)),
      'diff.getMedia': ({ path }) => ok(mediaFor(path)),
      'diff.releaseMedia': () => ok(null),
      'diff.getConflict': ({ session, path }): Result<ConflictFileDto | null> =>
        ok({ path, binary: false, malformed: false, sections: this.repo(session).conflictSections, truncated: false }),
      'diff.resolveConflict': (input, later) => {
        const repo = this.repo(input.session);
        repo.conflictSections = repo.conflictSections.filter((s) => s.index !== input.section.index);
        return succeed('diff.resolveConflict', input, later, { remaining: repo.conflictSections.length });
      },

      'unity.getView': ({ session, path, staged }) => {
        const { nodes, conflict, anim, ...head } = this.repo(session).unityViewFor(path, staged);
        const view = 'view-' + String(this.#unityViews.length);
        // ノードは 2 枚に分ける（継ぎ足しが要ることを、どのテストでも通す）
        const half = Math.ceil(nodes.length / 2);
        this.#unityViews.push([
          { nodes: nodes.slice(0, half), entries: conflict?.entries ?? [], curves: anim?.curves ?? [] },
          { nodes: nodes.slice(half), entries: [], curves: [] },
        ]);
        return ok({
          ...head,
          view,
          pages: 2,
          conflict: conflict === null ? null : withoutEntries(conflict),
          anim: anim === null ? null : { summary: anim.summary },
        });
      },
      'unity.getPage': ({ view, page }) =>
        ok(this.#unityViews[Number(view.slice('view-'.length))]?.[page] ?? { nodes: [], entries: [], curves: [] }),
      'unity.getNode': ({ session, nodeId }) => ok(this.repo(session).unityDetails.get(nodeId) ?? null),
      'unity.getKey': ({ session, curveId, key }) =>
        ok(this.repo(session).unityKeyDetails.get(curveId + '@' + String(key)) ?? null),
      'unity.indexScripts': ({ session }) => ok({ resolved: this.repo(session).unityResolved }),
      'unity.resolveConflict': (input, later) =>
        succeed('unity.resolveConflict', input, later, { revs: revsOf(input.session) }),

      'excel.listFiles': ({ session }) => ok({ entries: [...this.repo(session).excelFiles], truncated: false }),
      'excel.getView': ({ session, path }) => ok(this.repo(session).excelViewFor(path)),
      'excel.getSheet': ({ session, token, sheet }) => {
        const repo = this.repo(session);
        const stale = repo.excelStale(token);
        return stale === null ? ok(repo.excelLayoutFor(sheet)) : failure(stale);
      },
      'excel.getRows': ({ session, token, sheet, start, count }) => {
        const repo = this.repo(session);
        const stale = repo.excelStale(token);
        return stale === null ? ok(repo.excelRowsFor(sheet, start, count)) : failure(stale);
      },
      'excel.getCell': ({ session, token, row, col }) => {
        const stale = this.repo(session).excelStale(token);
        if (stale !== null) return failure(stale);
        const side = (address: string) => ({ address, raw: '1', display: '1', kind: 1, formula: null });
        return ok({ row, col, old: side('B2'), new: side('B2'), changed: row === 1 });
      },
      'excel.getRowDiff': ({ session, path }) => ok(this.repo(session).excelRowDiffFor(path)),
      'excel.resolveConflict': (input, later) =>
        succeed('excel.resolveConflict', input, later, { revs: revsOf(input.session) }),

      'log.getPage': ({ session, skip }) => ok(this.repo(session).commits.slice(skip, skip + this.preferences.logPageSize)),
      'log.headMessage': ({ session }) => ok(this.repo(session).headMessage),
      'log.commitFiles': ({ session }) => ok(this.repo(session).commitFiles),
      // 過去のコミットからはステージできない（main が必ず false を入れる）
      'log.commitDiff': ({ path }) => ok({ ...diffFor(path), hunkStageable: false }),

      'branch.list': ({ session }) => ok(this.repo(session).branches),
      'branch.switch': (input, later) => {
        const repo = this.repo(input.session);
        const remote = !repo.isLocalBranch(input.name);
        this.#effect('branch.switch', input, 'onSuccess', later);
        // リモートにだけあるブランチは、取り出してローカル枝が 1 本増える（#47）
        const local = remote ? input.name.replace(/^[^/]+[/]/, '') : input.name;
        if (remote && !repo.isLocalBranch(local)) repo.branches = [...repo.branches, branch(local, { upstream: input.name })];
        repo.head = { ...repo.head, branch: local, detached: false };
        return ok({ revs: { ...repo.revs } });
      },
      'branch.create': (input, later) => {
        const repo = this.repo(input.session);
        repo.branches = [...repo.branches.map((b) => ({ ...b, isHead: false })), branch(input.name, { isHead: true })];
        repo.head = { ...repo.head, branch: input.name, detached: false };
        return succeed('branch.create', input, later, { revs: revsOf(input.session) });
      },
      'branch.merge': (input, later) => succeed('branch.merge', input, later, { revs: revsOf(input.session) }),
      'branch.delete': (input, later) => {
        const repo = this.repo(input.session);
        repo.branches = repo.branches.filter((b) => b.isRemote || b.shortName !== input.name);
        return succeed('branch.delete', input, later, { revs: revsOf(input.session) });
      },
      'branch.abortMerge': (input, later) => succeed('branch.abortMerge', input, later, { revs: revsOf(input.session) }),

      'stash.list': ({ session }) => ok(this.repo(session).stashes),
      'stash.save': (input, later) => {
        const repo = this.repo(input.session);
        this.#savedStashes += 1;
        const oid = 'fedcba' + String(this.#savedStashes).padStart(4, '0');
        repo.stashes = [
          stash(0, { oid, shortOid: oid.slice(0, 7), message: `On main: ${input.message}` }),
          ...repo.stashes.map((s) => ({ ...s, index: s.index + 1, ref: `stash@{${String(s.index + 1)}}` })),
        ];
        // ステージの有無を問わず、一覧のすべてが退避される（#27）
        repo.staged = [];
        repo.changes = [];
        this.#effect('stash.save', input, 'onSuccess', later);
        return ok({ revs: revsOf(input.session), stashes: repo.stashes });
      },
      'stash.apply': (input, later) => {
        const repo = this.repo(input.session);
        if (input.drop) repo.stashes = withoutStash(repo.stashes, input.stash);
        this.#effect('stash.apply', input, 'onSuccess', later);
        return ok({ revs: revsOf(input.session), stashes: repo.stashes });
      },
      'stash.drop': (input, later) => {
        const repo = this.repo(input.session);
        repo.stashes = withoutStash(repo.stashes, input.stash);
        this.#effect('stash.drop', input, 'onSuccess', later);
        return ok({ revs: revsOf(input.session), stashes: repo.stashes });
      },
      'stash.files': ({ session }) => ok(this.repo(session).stashFiles),
      // stash からはステージできない
      'stash.diff': ({ path }) => ok({ ...diffFor(path), hunkStageable: false }),

      'remote.list': ({ session }) => ok(this.repo(session).remotes),
      'remote.fetch': (input, later) => succeed('remote.fetch', input, later, { revs: revsOf(input.session) }),
      'remote.pull': (input, later) => succeed('remote.pull', input, later, { revs: revsOf(input.session) }),
      'remote.push': (input, later) => succeed('remote.push', input, later, { revs: revsOf(input.session) }),

      'diagnostics.commandLog': ({ limit }) => ok(this.commandLogEntries.slice(0, limit)),

      'update.getState': () => ok(this.updateState),
      'update.checkNow': () => ok(this.updateState),
      'update.dismiss': () => {
        this.updateState = { outcome: 'up-to-date', version: null };
        return ok(null);
      },
    };
  }
}

/** 1 件抜いて番号を詰め直す（実物の git と同じく、drop / pop で番号がずれる）。 */
function withoutStash(stashes: readonly StashEntryDto[], target: StashRefDto): StashEntryDto[] {
  return stashes.filter((s) => s.oid !== target.oid).map((s, i) => ({ ...s, index: i, ref: `stash@{${String(i)}}` }));
}

/* ---------------------------------------------------------------- 起動の手順 */

/**
 * applyTheme が触る document だけを最小限用意する（jsdom は入れない）。
 */
export function installDocumentStub(): void {
  if (typeof (globalThis as { document?: unknown }).document !== 'undefined') return;
  Object.defineProperty(globalThis, 'document', {
    value: {
      documentElement: {
        style: {
          setProperty(): void {
            // テストでは適用結果を見ないので何もしない
          },
        },
      },
    },
    configurable: true,
    writable: true,
  });
}

/** 読み込み帯の時間の規則を 0 にしたもの（タイマーを残さず、出入りを同期的に確かめる。規則自体は tabActivity.test.ts）。 */
export function instantActivity(): TabActivity {
  return new TabActivity({ delayMs: 0, minMs: 0, graceMs: 0 });
}

/** 飛んでいる取得（通知から始まった読み直しなど）が落ち着くまで、イベントループを回す。 */
export function settle(): Promise<void> {
  return flush(3);
}

export interface Booted {
  readonly shell: AppShell;
  readonly fake: FakeApi;
}

/** 偽の橋を組み、状態層を起動する。`setup` で起動前の模型を整える。 */
export async function boot(
  setup?: (fake: FakeApi) => void,
  options: { readonly tabActivity?: TabActivity } = {},
): Promise<Booted> {
  installDocumentStub();
  const fake = new FakeApi();
  setup?.(fake);
  const shell = new AppShell(fake.api, { tabActivity: options.tabActivity ?? instantActivity() });
  await shell.initialize();
  await settle();
  return { shell, fake };
}

/** 決まった形の失敗。 */
export function gitFailed(message: string, detail?: string): FtErrorDto {
  return detail === undefined ? { kind: 'git-failed', message } : { kind: 'git-failed', message, detail };
}

/*
 * Excel の比較の、main 側の口（決定 33・36）。
 *
 * ここが決めるのは「どの版を、どの順に読むか」と「いつ手放すか」。開いて比べることと、開いたブックの保持は
 * 作業スレッドにあり、main は概要（`ExcelHead`）と、聞かれた分の受け渡しだけをする。
 */

import { DEFAULT_LIMITS, type CellDetail, type RowDiff, type RowPageEntry } from '@feathertree/excel';
import {
  GitCancelledError,
  GitCommandError,
  GitNotFoundError,
  classifyGitFailure,
  streamBlobFiltered,
  type BlobStreamed,
  type FilteredRevision,
  type GitContext,
  type StatusSnapshot,
} from '@feathertree/git';
import { DocumentError, type DocumentClient } from '../document/client.js';
import { DocumentHandle, DocumentHolder } from '../document/holder.js';
import type { ExcelSideRef, SlotName } from '../document/methods.js';
import type { OpenDocumentPort } from '../document/protocol.js';
import { commitSides, type CommitFileSource } from './commitFile.js';
import { carryKey, conflictToken, type ConflictIdentity } from './conflict/identity.js';
import type { OverwriteCheck } from './conflict/overwrite.js';
import type { ExcelConflictSide, ExcelResolveRequest } from './excelConflict.js';
import type { ComposePrepared, ExcelComposed, ExcelHead, ExcelSheetLayout } from './excelDocument.js';
import { isOpenableExcelPath } from './excelFiles.js';
import type { ExcelSideState } from './excelView.js';

/** ファイル 1 つの大きさの上限（決定 33）。 */
export const EXCEL_MAX_BYTES = DEFAULT_LIMITS.maxFileBytes;

/** 組み立てと採用に要るものだけ。`RepositorySession` がこれを満たす。 */
export interface ExcelViewSource {
  readonly root: string;
  readonly worktreeRev: number;
  readonly snapshot: StatusSnapshot | null;
  context(signal?: AbortSignal): GitContext;
  /**
   * git ではない作業（作業ツリーの直接読み）を実行ログに載せる包み。git の実行は文脈（context）の観測の口が
   * 記録するので、ここには通さない（通すと二重に載る）。
   */
  activity<T>(args: readonly string[], run: () => Promise<T>): Promise<T>;
}

/** 開いている比較 1 つ。未マージのときは old = 自分側、new = 相手側（決定 34）。 */
export class ExcelHandle extends DocumentHandle {
  readonly path: string;
  /** 変更前（HEAD か親コミット）を読んだパス（リネームなら元のパス）。 */
  readonly headPath: string;
  readonly head: ExcelHead;
  /** 作った順の番号。トークンに使う。 */
  readonly gen: number;

  constructor(
    at: { readonly path: string; readonly headPath: string; readonly worktreeRev: number | null; readonly gen: number },
    head: ExcelHead,
    client: DocumentClient | null,
  ) {
    super(at.worktreeRev, client);
    this.path = at.path;
    this.headPath = at.headPath;
    this.gen = at.gen;
    this.head = head;
  }

  async layout(sheet: number): Promise<ExcelSheetLayout | null> {
    return this.#opened().call('excel.layout', { sheet });
  }

  async rows(sheet: number, start: number, count: number): Promise<readonly RowPageEntry[]> {
    return this.#opened().call('excel.rows', { sheet, start, count });
  }

  async cell(sheet: number, row: number, col: number): Promise<CellDetail> {
    return this.#opened().call('excel.cell', { sheet, row, col });
  }

  /** 行単位の比較（差分モード）。 */
  async rowDiff(contextLines: number): Promise<RowDiff> {
    if (this.client === null) return { sheets: [], truncated: false, vbaChanged: this.head.vbaChanged };
    return this.client.call('excel.rowDiff', { contextLines });
  }

  /** 採用の計画を立てる。`fresh` は読み直した作業ツリー（マーカーの方式だけ）。 */
  async prepareCompose(request: ExcelResolveRequest, fresh: Uint8Array | null): Promise<ComposePrepared> {
    const client = this.#opened();
    if (fresh !== null) await client.send('worktree', fresh);
    return client.call('excel.prepareCompose', { request });
  }

  /** 対応表 #49。採る側の段を読み直して、作業スレッドへ渡す。 */
  sendStage(ctx: GitContext, side: ExcelConflictSide): Promise<BlobStreamed> {
    return sendBlob(this.#opened(), ctx, side, this.path, side);
  }

  async compose(): Promise<ExcelComposed> {
    return this.#opened().call('excel.compose', null);
  }

  #opened(): DocumentClient {
    if (this.client === null) throw new DocumentError('このファイルは開けていません。');
    return this.client;
  }
}

/** セッション 1 つぶんの比較。**1 件だけ**を持つ（document/holder.ts）。 */
export class ExcelViews {
  readonly #source: ExcelViewSource;
  readonly #holder: DocumentHolder<ExcelHandle>;
  #gen = 0;

  constructor(source: ExcelViewSource, openPort: OpenDocumentPort | undefined) {
    this.#source = source;
    this.#holder = new DocumentHolder(source, openPort);
  }

  /**
   * 鍵は**パスと作業ツリーの世代**。世代が進む（更新した・ウィンドウに戻った・作業ツリーへ書いた）と、
   * HEAD 側（#49）から読み直す。
   */
  open(path: string, signal?: AbortSignal): Promise<ExcelHandle> {
    const key = JSON.stringify([path, this.#source.worktreeRev]);
    return this.#holder.open(key, (own) => this.#build(path, own), signal);
  }

  /** コミットの中のファイルを、親と比べる（決定 38）。中身は変わらないので、鍵に作業ツリーの世代を入れない。 */
  openCommit(path: string, commit: CommitFileSource, signal?: AbortSignal): Promise<ExcelHandle> {
    const key = JSON.stringify(['commit', commit.oid, commit.origPath, path]);
    return this.#holder.open(key, (own) => this.#buildCommit(path, commit, own), signal);
  }

  /** トークンが今の比較を指していればそれを返す。作り直されていれば null（呼び出し側は diff-stale）。 */
  byToken(token: string): ExcelHandle | null {
    const handle = this.#holder.current;
    // 世代が進んだら、作業ツリーも HEAD も変わっているかもしれない。古い比較の行番号で答えない
    if (handle === null || !handle.isCurrent(this.#source.worktreeRev) || !handle.alive) return null;
    return excelToken(handle) === token ? handle : null;
  }

  /** 手放す。組み立ての途中（LFS のダウンロードを含む）でも止める。 */
  release(): void {
    this.#holder.release();
  }

  dropStale(): void {
    this.#holder.dropStale();
  }

  async #build(path: string, signal: AbortSignal): Promise<ExcelHandle> {
    const { worktreeRev, snapshot } = this.#source;
    const gen = (this.#gen += 1);
    const entry = snapshot?.entries.find((e) => e.path === path);
    // HEAD に無いと分かっている（未追跡・index で新規）なら #49 を打たない
    const headKnownAbsent = entry?.kind === 'untracked' || entry?.staged === 'A';

    // 開けない形式（.xls / .xlsb）は git を起動せずに案内だけを返す（決定 33「一覧に出すが案内のみ。git は 0」）
    if (!isOpenableExcelPath(path)) {
      const state = path.toLowerCase().endsWith('.xlsb') ? 'not-spreadsheet' : 'encrypted-or-legacy';
      return new ExcelHandle(
        { path, headPath: path, worktreeRev, gen },
        unopenedHead(state, !headKnownAbsent, entry?.worktree !== 'D'),
        null,
      );
    }

    const unmerged = entry?.kind === 'unmerged';
    const headPath = entry?.kind === 'renamed' && entry.origPath !== undefined ? entry.origPath : path;
    return this.#holder.withClient(signal, async (client) => {
      const reader = new SideReader(this.#source, client, path, signal);
      const head = unmerged ? await readUnmerged(reader) : await readNormal(reader, headKnownAbsent ? null : headPath);
      // 両側とも開けなければ、聞かれても答えることが無い（未マージは、ファイル単位の採用が残る）
      const empty = head.sheets.length === 0 && head.conflict === null;
      if (empty) void client.close();
      return new ExcelHandle({ path, headPath, worktreeRev, gen }, head, empty ? null : client);
    });
  }

  async #buildCommit(path: string, commit: CommitFileSource, signal: AbortSignal): Promise<ExcelHandle> {
    const sides = commitSides(commit, path);
    const at = { path, headPath: sides.old.path, worktreeRev: null, gen: (this.#gen += 1) };
    if (!isOpenableExcelPath(path)) return new ExcelHandle(at, unopenedHead('not-spreadsheet', true, true), null);
    return this.#holder.withClient(signal, async (client) => {
      const reader = new SideReader(this.#source, client, path, signal);
      const oldRef = await reader.git('old', sides.old.revision, sides.old.path);
      const newRef = await reader.git('new', sides.new.revision, sides.new.path);
      const head = await client.call('excel.compare', { path, old: oldRef, new: newRef });
      const empty = head.sheets.length === 0;
      if (empty) void client.close();
      return new ExcelHandle(at, head, empty ? null : client);
    });
  }
}

function unopenedHead(state: ExcelSideState, oldPresent: boolean, newPresent: boolean): ExcelHead {
  const side = (present: boolean): ExcelHead['old'] => ({ state: present ? state : 'absent', bytes: 0, detail: null });
  return { old: side(oldPresent), new: side(newPresent), sheets: [], vbaChanged: null, conflict: null };
}

/** LFS（や他の smudge フィルタ）の失敗か。文面の照合は git 層の execution/failure.ts（理由 `filter-or-lfs-trouble`）。 */
function isLfsFailure(stderr: string): boolean {
  return classifyGitFailure(stderr).includes('filter-or-lfs-trouble');
}

/** #49 の出力を、溜めずに作業スレッドへ渡す。 */
async function sendBlob(
  client: DocumentClient,
  ctx: GitContext,
  revision: FilteredRevision,
  path: string,
  slot: SlotName,
): Promise<BlobStreamed> {
  let read: BlobStreamed = { kind: 'absent' };
  await client.feed(
    async (push) => {
      read = await streamBlobFiltered(ctx, revision, path, { maxBytes: EXCEL_MAX_BYTES }, push);
      return read.kind === 'ok';
    },
    (stream) => client.call('bytes.receive', { slot, stream }),
  );
  return read;
}

/** 1 ファイルぶんの材料を、作業スレッドへ運ぶ。 */
class SideReader {
  readonly client: DocumentClient;
  readonly path: string;
  readonly #source: ExcelViewSource;
  readonly #ctx: GitContext;

  constructor(source: ExcelViewSource, client: DocumentClient, path: string, signal: AbortSignal) {
    this.client = client;
    this.path = path;
    this.#source = source;
    this.#ctx = source.context(signal);
  }

  /**
   * #49 で 1 つの版（HEAD・index の段・コミット）を読む。
   *
   * 中止と「git が無い」、作業スレッドの失敗だけは全体の失敗にする。それ以外（LFS の失敗・タイムアウト）は
   * その側の案内にして、もう片側は見せる（要件 E7「片側が駄目でも、もう片側は見せる」）。
   */
  async git(slot: SlotName, revision: FilteredRevision, path: string): Promise<ExcelSideRef> {
    try {
      const read = await sendBlob(this.client, this.#ctx, revision, path, slot);
      if (read.kind === 'ok') return { kind: 'slot', slot };
      if (read.kind === 'absent') return { kind: 'absent' };
      return { kind: 'failed', state: 'too-large', bytes: read.bytes, detail: null };
    } catch (err) {
      if (err instanceof GitCancelledError || err instanceof GitNotFoundError || err instanceof DocumentError) throw err;
      if (err instanceof GitCommandError && isLfsFailure(err.stderr)) {
        return { kind: 'failed', state: 'lfs-failed', bytes: 0, detail: err.stderr.trim() };
      }
      const detail = err instanceof GitCommandError ? err.stderr.trim() : err instanceof Error ? err.message : String(err);
      return { kind: 'failed', state: 'unavailable', bytes: 0, detail };
    }
  }

  /** 作業ツリーは、作業スレッドが直接読む（git は 0 プロセス）。他のアプリが掴んでいれば locked。 */
  worktree(slot: SlotName): Promise<ExcelSideRef> {
    return this.#source.activity(['read-worktree', this.path], () =>
      this.client.call('excel.readWorktree', { slot, cwd: this.#source.root, path: this.path, maxBytes: EXCEL_MAX_BYTES }),
    );
  }

  async conflictWorktree(): Promise<void> {
    await this.#source.activity(['read-worktree', this.path], () =>
      this.client.call('bytes.readConflictWorktree', { cwd: this.#source.root, path: this.path, maxBytes: EXCEL_MAX_BYTES }),
    );
  }
}

/** HEAD ↔ 作業ツリー。`headPath` が null なら、HEAD に無いと分かっている。 */
async function readNormal(reader: SideReader, headPath: string | null): Promise<ExcelHead> {
  const oldRef: ExcelSideRef = headPath === null ? { kind: 'absent' } : await reader.git('old', 'HEAD', headPath);
  const newRef = await reader.worktree('new');
  return reader.client.call('excel.compare', { path: reader.path, old: oldRef, new: newRef });
}

/** 未マージ（決定 34）。CSV のマーカーが読めればそれで比べ（git は 0）、読めなければ index の段を #49 で読む。 */
async function readUnmerged(reader: SideReader): Promise<ExcelHead> {
  await reader.conflictWorktree();
  const fromMarkers = await reader.client.call('excel.compareMarkers', { path: reader.path });
  if (fromMarkers !== null) return fromMarkers;
  const ours = await reader.git('ours', 'ours', reader.path);
  const theirs = await reader.git('theirs', 'theirs', reader.path);
  return reader.client.call('excel.compareStages', { path: reader.path, ours, theirs });
}

type HeadConflict = NonNullable<ExcelHead['conflict']>;

/** 未マージの比較の両側の指紋（conflict/identity.ts）。段の方式は段の指紋も持つ（書く直前に段を読み直して照合する）。 */
function excelConflictIdentity(conflict: HeadConflict): ConflictIdentity {
  return {
    worktree: conflict.fingerprint,
    stages: conflict.source === 'stages' ? conflict.stageHashes : null,
  };
}

/**
 * トークン（古い比較を検出するための鍵）。作業ツリーの世代と作った順の番号に、未マージなら両側の指紋を足す
 * （Unity と同じ作り方。conflict/identity.ts）。
 */
export function excelToken(view: ExcelHandle): string {
  const { conflict } = view.head;
  const generation = String(view.worktreeRev) + ':' + String(view.gen);
  return conflictToken(generation, conflict === null ? null : excelConflictIdentity(conflict));
}

/** 選択の持ち越しの鍵（DTO の `conflict.fingerprint`）。パス・source とこれが同じ間だけ、renderer は採り方を持ち越す。 */
export function excelCarryKey(conflict: HeadConflict): string {
  return carryKey(excelConflictIdentity(conflict));
}

/**
 * 上書きの確認の材料（conflict/overwrite.ts）。段の方式（ブック・マーカーの読めない CSV）だけ。
 * マーカーの方式はマーカーごと書き換えるので無確認（決定 34）。
 */
export function excelOverwriteCheck(view: ExcelHandle): OverwriteCheck | null {
  const { conflict } = view.head;
  if (conflict === null || conflict.source !== 'stages') return null;
  return { path: view.path, worktree: conflict.worktree, fingerprint: conflict.fingerprint };
}

/*
 * Unity モードのビューの、main 側の口（決定 32・36）。
 *
 * ここが決めるのは「どの版を、どの順に読むか」と「いつ手放すか」。解析と、解析したもの（100MB のシーンなど）は
 * 作業スレッドにあり、main は概要（`UnityHead`）と、聞かれた分の受け渡しだけをする。
 */

import { randomUUID } from 'node:crypto';
import { isAnimPath, isUnityPath } from '@feathertree/domain';
import type { ConflictSide } from '@feathertree/unity';
import {
  streamBlob,
  streamFileDiff,
  type BlobRevision,
  type GitContext,
  type StatusSnapshot,
} from '@feathertree/git';
import type { DocumentClient } from '../document/client.js';
import { DocumentHandle, DocumentHolder } from '../document/holder.js';
import type { SlotName } from '../document/methods.js';
import type { OpenDocumentPort } from '../document/protocol.js';
import { commitSides, type CommitFileSource } from './commitFile.js';
import { conflictToken } from './conflict/identity.js';
import type { OverwriteCheck } from './conflict/overwrite.js';
import {
  type UnityAnimKeyDetail,
  type UnityComposed,
  type UnityHead,
  type UnityNodeDetail,
  type UnityPage,
} from './unityView.js';

/** ビューを組み立てるのに要るものだけ。`RepositorySession` がこれを満たす。 */
export interface UnityViewSource {
  readonly root: string;
  readonly worktreeRev: number;
  /** 未マージかどうかを見るための status のスナップショット（git は打たない）。 */
  readonly snapshot: StatusSnapshot | null;
  /** hunk の適用と揃える diff の条件（`getDiffForPatch` と同じもの）。 */
  readonly patchDiffOptions: { readonly contextLines: number; readonly maxLines: number };
  context(signal?: AbortSignal): GitContext;
  /**
   * git ではない作業（作業ツリーの直接読み）を実行ログに載せる包み。git の実行は文脈（context）の観測の口が
   * 記録するので、ここには通さない（通すと二重に載る）。
   */
  activity<T>(args: readonly string[], run: () => Promise<T>): Promise<T>;
}

/** guid の索引。ビューには名前が焼き付くので、版が変わったら作り直す。 */
export interface UnityNames {
  readonly version: number;
  readonly names: ReadonlyMap<string, string>;
}

/** 解析しなくても分かる概要（対象外・未マージの `.anim`）。 */
function plainHead(format: UnityHead['format'], refusal: UnityHead['refusal']): UnityHead {
  return { format, refusal, stageable: false, changedNodeCount: 0, pages: 0, conflict: null, anim: null };
}

/** 開いているファイル 1 つ。 */
export class UnityHandle extends DocumentHandle {
  /** 小分けの続きを求めるときの番号。作り直すと替わる。 */
  readonly id = randomUUID();
  readonly path: string;
  readonly staged: boolean;
  readonly head: UnityHead;

  constructor(path: string, staged: boolean, worktreeRev: number | null, head: UnityHead, client: DocumentClient | null) {
    super(worktreeRev, client);
    this.path = path;
    this.staged = staged;
    this.head = head;
  }

  async page(index: number): Promise<UnityPage> {
    return this.client === null ? { nodes: [], entries: [], curves: [] } : this.client.call('unity.page', { page: index });
  }

  async node(nodeId: string): Promise<UnityNodeDetail | null> {
    return this.client === null ? null : this.client.call('unity.node', { nodeId });
  }

  async key(curveId: string, key: number): Promise<UnityAnimKeyDetail | null> {
    return this.client === null ? null : this.client.call('unity.key', { curveId, key });
  }

  async compose(choices: ReadonlyMap<string, ConflictSide>): Promise<UnityComposed> {
    if (this.client === null) return { ok: false, message: 'このファイルは GameObject 単位では解消できません。' };
    return this.client.call('unity.compose', { choices });
  }
}

/** セッション 1 つぶんのビュー。**1 件だけ**を持つ（document/holder.ts）。 */
export class UnityViews {
  readonly #source: UnityViewSource;
  readonly #holder: DocumentHolder<UnityHandle>;

  constructor(source: UnityViewSource, openPort: OpenDocumentPort | undefined) {
    this.#source = source;
    this.#holder = new DocumentHolder(source, openPort);
  }

  /**
   * 鍵は**パス・ステージ側・作業ツリーの世代・索引の版**。世代が進む（＝何かをステージした、更新した、
   * 作業ツリーへ書いた）と作り直すので、古い座標のまま当てることが起きない。
   */
  open(path: string, staged: boolean, names: UnityNames, signal?: AbortSignal): Promise<UnityHandle> {
    const key = JSON.stringify([path, staged, this.#source.worktreeRev, names.version]);
    return this.#holder.open(key, (own) => this.#build(path, staged, names, own), signal);
  }

  /** コミットの中のファイルを、親と比べる（決定 38）。中身は変わらないので、鍵に作業ツリーの世代を入れない。 */
  openCommit(path: string, commit: CommitFileSource, names: UnityNames, signal?: AbortSignal): Promise<UnityHandle> {
    const key = JSON.stringify(['commit', commit.oid, commit.origPath, path, names.version]);
    return this.#holder.open(key, (own) => this.#buildCommit(path, commit, names, own), signal);
  }

  /** 番号から引く。手放していれば null。 */
  byId(id: string): UnityHandle | null {
    const handle = this.#holder.current;
    return handle?.id === id ? handle : null;
  }

  /** トークンが今の未マージのビューを指していればそれを返す。作り直されていれば null（呼び出し側は diff-stale）。 */
  byToken(path: string, token: string): UnityHandle | null {
    const handle = this.#holder.current;
    if (handle === null || handle.path !== path || !handle.isCurrent(this.#source.worktreeRev)) return null;
    return unityConflictToken(handle) === token ? handle : null;
  }

  /** 手放す。読み取りと解析の途中でも止める。 */
  release(): void {
    this.#holder.release();
  }

  /** 世代が進んで使えなくなったものを手放す。 */
  dropStale(): void {
    this.#holder.dropStale();
  }

  async #build(path: string, staged: boolean, names: UnityNames, signal: AbortSignal): Promise<UnityHandle> {
    const { worktreeRev, snapshot } = this.#source;
    const handle = (head: UnityHead, client: DocumentClient | null): UnityHandle =>
      new UnityHandle(path, staged, worktreeRev, head, client);

    if (!isUnityPath(path)) return handle(plainHead('not-prefab', null), null);
    const anim = isAnimPath(path);
    // 未マージは status の「変更」側にしか出ない（staged 側の一覧には載らない）
    const entry = snapshot?.entries.find((e) => e.path === path);
    const unmerged = !staged && entry?.kind === 'unmerged';
    // 未マージの .anim はこのモードでは解消しない（案内だけ。決定 32 の 2026-11-26 追記）。git は打たない
    if (unmerged && anim) return handle(plainHead('anim', 'conflict'), null);

    return this.#holder.withClient(signal, async (client) => {
      const reader = new SideReader(this.#source, client, path, signal);
      const head = unmerged
        ? await readUnmerged(reader, names.names)
        : await readNormal(reader, staged, { anim, untracked: !staged && entry?.kind === 'untracked', names: names.names });
      // 展開できないものは、聞かれても答えることが無い
      const empty = head.format === 'binary';
      if (empty) void client.close();
      return handle(head, empty ? null : client);
    });
  }

  async #buildCommit(
    path: string,
    commit: CommitFileSource,
    names: UnityNames,
    signal: AbortSignal,
  ): Promise<UnityHandle> {
    if (!isUnityPath(path)) return new UnityHandle(path, false, null, plainHead('not-prefab', null), null);
    return this.#holder.withClient(signal, async (client) => {
      const head = await readCommit(new SideReader(this.#source, client, path, signal), commit, {
        anim: isAnimPath(path),
        names: names.names,
      });
      const empty = head.format === 'binary';
      if (empty) void client.close();
      return new UnityHandle(path, false, null, head, empty ? null : client);
    });
  }
}

/** 1 ファイルぶんの材料を、作業スレッドへ運ぶ。 */
class SideReader {
  readonly client: DocumentClient;
  readonly #source: UnityViewSource;
  readonly #path: string;
  readonly #ctx: GitContext;

  constructor(source: UnityViewSource, client: DocumentClient, path: string, signal: AbortSignal) {
    this.client = client;
    this.#source = source;
    this.#path = path;
    this.#ctx = source.context(signal);
  }

  get path(): string {
    return this.#path;
  }

  get maxDiffLines(): number {
    return this.#source.patchDiffOptions.maxLines;
  }

  /** 対応表 #48。 */
  async blob(slot: SlotName, revision: BlobRevision, path = this.#path): Promise<void> {
    await this.client.feed(
      (push) => streamBlob(this.#ctx, revision, path, push),
      (stream) => this.client.call('bytes.receive', { slot, stream }),
    );
  }

  /** 対応表 #18 / #19。**apply が読み直すのと同じ条件**（`getDiffForPatch`）で打つ。 */
  async diff(staged: boolean): Promise<void> {
    await this.client.feed(
      async (push) => {
        const { contextLines } = this.#source.patchDiffOptions;
        await streamFileDiff(this.#ctx, this.#path, staged ? 'staged' : 'unstaged', contextLines, push);
        return true;
      },
      (stream) => this.client.call('bytes.receive', { slot: 'diff', stream }),
    );
  }

  /** 作業ツリーは、作業スレッドが直接読む（git は 0 プロセス）。 */
  async worktree(): Promise<void> {
    await this.#source.activity(['read-worktree', this.#path], () =>
      this.client.call('bytes.readWorktree', { slot: 'new', cwd: this.#source.root, path: this.#path }),
    );
  }

  async conflictWorktree(): Promise<void> {
    await this.#source.activity(['read-worktree', this.#path], () =>
      this.client.call('bytes.readConflictWorktree', { cwd: this.#source.root, path: this.#path }),
    );
  }
}

/**
 * 未ステージ: 旧 = index の blob / 新 = 作業ツリー（git 0 プロセス）
 * ステージ済み: 旧 = HEAD の blob / 新 = index の blob
 */
async function readNormal(
  reader: SideReader,
  staged: boolean,
  options: { readonly anim: boolean; readonly untracked: boolean; readonly names: ReadonlyMap<string, string> },
): Promise<UnityHead> {
  await reader.blob('old', staged ? 'HEAD' : 'index');
  if (staged) await reader.blob('new', 'index');
  else await reader.worktree();
  const { needsDiff } = await reader.client.call('unity.parse', { ...options, maxDiffLines: reader.maxDiffLines });
  if (needsDiff) await reader.diff(staged);
  return reader.client.call('unity.finish', null);
}

/**
 * コミット: 旧 = 親の blob / 新 = そのコミットの blob（決定 38）。
 * 読み取り専用なので、ステージの座標を引く diff は打たない（ビューはステージ不可のまま仕上がる）。
 */
async function readCommit(
  reader: SideReader,
  commit: CommitFileSource,
  options: { readonly anim: boolean; readonly names: ReadonlyMap<string, string> },
): Promise<UnityHead> {
  const sides = commitSides(commit, reader.path);
  await reader.blob('old', sides.old.revision, sides.old.path);
  await reader.blob('new', sides.new.revision, sides.new.path);
  await reader.client.call('unity.parse', { ...options, untracked: false, maxDiffLines: reader.maxDiffLines });
  return reader.client.call('unity.finish', null);
}

/**
 * 未マージ。stage 0 が無いので `:<path>` は読めない（読むと「無い」に倒れ、全ノードが追加に見える）。
 * `git diff` は結合 diff（`diff --cc`）で座標が取れないので打たない（ステージ不可）。
 */
async function readUnmerged(reader: SideReader, names: ReadonlyMap<string, string>): Promise<UnityHead> {
  await reader.blob('old', 'ours');
  await reader.blob('new', 'theirs');
  await reader.conflictWorktree();
  const { needsBase } = await reader.client.call('unity.parseConflict', { names });
  if (needsBase) await reader.blob('base', 'base');
  return reader.client.call('unity.finish', null);
}

/**
 * 未マージビューの合言葉。renderer はこれを書き出しの要求に添え、main は今のキャッシュと照合する。
 * 作業ツリーの世代と指紋の組なので、どちらが動いても別物になる。
 */
export function unityConflictToken(handle: UnityHandle): string {
  // 段は読み直して照合しない（段が動けば status を取り直すので、作業ツリーの世代が進む）。conflict/identity.ts
  return conflictToken(String(handle.worktreeRev), { worktree: handle.head.conflict?.fingerprint ?? '-', stages: null });
}

/** 上書きの確認の材料（段の方式。conflict/overwrite.ts）。未マージでなければ null。 */
export function unityOverwriteCheck(handle: UnityHandle): OverwriteCheck | null {
  const conflict = handle.head.conflict;
  if (conflict === null) return null;
  return { path: handle.path, worktree: conflict.worktree, fingerprint: conflict.fingerprint };
}

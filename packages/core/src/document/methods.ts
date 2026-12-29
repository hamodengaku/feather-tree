import { inspectMedia, type MediaInspectInput, type MediaInspection } from '../media/inspect.js';
import type { ConflictSide } from '@feathertree/unity';
import type { CellDetail, RowDiff, RowPageEntry } from '@feathertree/excel';
import { WorktreeFileLockedError, readWorktreeBytes, readWorktreeFile } from '@feathertree/git';
import { readConflictWorktree, type ConflictWorktree } from '../session/conflict/worktree.js';
import type { ExcelConflictSide, ExcelResolveRequest } from '../session/excelConflict.js';
import {
  ExcelDocument,
  type ComposePrepared,
  type ExcelComposed,
  type ExcelHead,
  type ExcelSheetLayout,
} from '../session/excelDocument.js';
import {
  compareMarkers,
  compareSides,
  compareStages,
  type ExcelComparison,
  type ExcelMarkerState,
  type ExcelSideInput,
} from '../session/excelView.js';
import {
  UnityDocument,
  type UnityAnimKeyDetail,
  type UnityComposed,
  type UnityHead,
  type UnityNodeDetail,
  type UnityPage,
} from '../session/unityView.js';
import type { MethodContext } from './context.js';

/** 読み込んだバイト列を置いておく名前。解析に渡したら消える。 */
export type SlotName = 'old' | 'new' | 'base' | 'diff' | 'worktree' | 'ours' | 'theirs';

/** Excel の片側の材料。バイト列そのものの代わりに、置いてある名前で渡す。 */
export type ExcelSideRef = { readonly kind: 'slot'; readonly slot: SlotName } | Exclude<ExcelSideInput, { kind: 'bytes' }>;

export interface WorktreeFileInput {
  readonly cwd: string;
  readonly path: string;
}

/**
 * 作業スレッドでできることの一覧（決定 36）。形式を足すときは、ここに 1 行と処理を足す。
 * 入力と出力は構造化複製できる値だけにする。
 */
export interface DocumentMethods {
  /** 流し込まれる git の出力を、最後まで受け取って置く。 */
  readonly 'bytes.receive': { readonly input: { readonly slot: SlotName; readonly stream: number }; readonly output: null };
  /** 作業ツリーのファイルを読んで置く。無ければ「無い」として置く。 */
  readonly 'bytes.readWorktree': { readonly input: WorktreeFileInput & { readonly slot: SlotName }; readonly output: null };
  /** 未マージのファイルの作業ツリーを、指紋つきで読んで置く。 */
  readonly 'bytes.readConflictWorktree': {
    readonly input: WorktreeFileInput & { readonly maxBytes?: number };
    readonly output: null;
  };

  /** 画像・音声の形式と寸法を確かめる。流し込みなら一時ファイルへ書き出す（決定 37）。 */
  readonly 'media.inspect': { readonly input: MediaInspectInput; readonly output: MediaInspection };

  /** `old` と `new` を解析する（決定 32）。`needsDiff` なら、`diff` を置いてから `unity.finish` を呼ぶ。 */
  readonly 'unity.parse': {
    readonly input: {
      readonly anim: boolean;
      readonly untracked: boolean;
      readonly maxDiffLines: number;
      /** guid → スクリプト名 / Prefab 名。 */
      readonly names: ReadonlyMap<string, string>;
    };
    readonly output: { readonly needsDiff: boolean };
  };
  /** 未マージ: `old`（自分側）・`new`（相手側）・`worktree` を解析する。`needsBase` なら `base` を置いてから `unity.finish`。 */
  readonly 'unity.parseConflict': {
    readonly input: { readonly names: ReadonlyMap<string, string> };
    readonly output: { readonly needsBase: boolean };
  };
  /** 置いてある `diff` / `base` で仕上げて、概要を返す。 */
  readonly 'unity.finish': { readonly input: null; readonly output: UnityHead };
  readonly 'unity.page': { readonly input: { readonly page: number }; readonly output: UnityPage };
  readonly 'unity.node': { readonly input: { readonly nodeId: string }; readonly output: UnityNodeDetail | null };
  readonly 'unity.key': {
    readonly input: { readonly curveId: string; readonly key: number };
    readonly output: UnityAnimKeyDetail | null;
  };
  readonly 'unity.compose': {
    readonly input: { readonly choices: ReadonlyMap<string, ConflictSide> };
    readonly output: UnityComposed;
  };

  /** 作業ツリーのブックを読んで置く。読めない理由（大きすぎる・使用中）は、その側の状態として返す。 */
  readonly 'excel.readWorktree': {
    readonly input: WorktreeFileInput & { readonly slot: SlotName; readonly maxBytes: number };
    readonly output: ExcelSideRef;
  };
  /** HEAD 版と作業ツリー版を開いて比べる（決定 33）。 */
  readonly 'excel.compare': {
    readonly input: { readonly path: string; readonly old: ExcelSideRef; readonly new: ExcelSideRef };
    readonly output: ExcelHead;
  };
  /** 未マージ: 読んである作業ツリーのマーカーで比べる。解けなければ null で、続けて `excel.compareStages` を呼ぶ。 */
  readonly 'excel.compareMarkers': { readonly input: { readonly path: string }; readonly output: ExcelHead | null };
  readonly 'excel.compareStages': {
    readonly input: { readonly path: string; readonly ours: ExcelSideRef; readonly theirs: ExcelSideRef };
    readonly output: ExcelHead;
  };
  readonly 'excel.layout': { readonly input: { readonly sheet: number }; readonly output: ExcelSheetLayout | null };
  readonly 'excel.rows': {
    readonly input: { readonly sheet: number; readonly start: number; readonly count: number };
    readonly output: readonly RowPageEntry[];
  };
  readonly 'excel.cell': {
    readonly input: { readonly sheet: number; readonly row: number; readonly col: number };
    readonly output: CellDetail;
  };
  readonly 'excel.rowDiff': { readonly input: { readonly contextLines: number }; readonly output: RowDiff };
  /** 採用の計画（決定 34）。マーカーの方式なら、読み直した作業ツリーを `worktree` に置いてから呼ぶ。 */
  readonly 'excel.prepareCompose': { readonly input: { readonly request: ExcelResolveRequest }; readonly output: ComposePrepared };
  /** 計画が求めた段を `ours` / `theirs` に置いてから呼ぶ。 */
  readonly 'excel.compose': { readonly input: null; readonly output: ExcelComposed };
}

export type MethodTable = {
  readonly [M in keyof DocumentMethods]: (input: DocumentMethods[M]['input']) => Promise<DocumentMethods[M]['output']>;
};

export function createMethods(ctx: MethodContext): MethodTable {
  const slots = new Map<SlotName, Buffer | null>();
  let worktree: ConflictWorktree | null = null;
  let unity: UnityDocument | null = null;
  let excel: ExcelDocument | null = null;
  let markers: ExcelMarkerState = 'none';

  /** 置いてあるものを取り出す。**取り出したら手放す**（解析した後まで元のバイト列を抱えない）。 */
  const take = (slot: SlotName): Buffer | null => {
    const bytes = slots.get(slot) ?? null;
    slots.delete(slot);
    return bytes;
  };
  const opened = (): UnityDocument => {
    if (unity === null) throw new Error('まだ解析していません。');
    return unity;
  };

  const openedExcel = (): ExcelDocument => {
    if (excel === null) throw new Error('まだ開いていません。');
    return excel;
  };
  const conflictWorktree = (): ConflictWorktree => {
    if (worktree === null) throw new Error('作業ツリーをまだ読んでいません。');
    return worktree;
  };
  const sideOf = (ref: ExcelSideRef): ExcelSideInput => {
    if (ref.kind !== 'slot') return ref;
    const bytes = take(ref.slot);
    return bytes === null ? { kind: 'absent' } : { kind: 'bytes', bytes };
  };
  const holdExcel = (view: ExcelComparison): ExcelHead => {
    // 比べ終えたら、元の作業ツリーのバイト列は要らない
    worktree = null;
    excel = new ExcelDocument(view);
    return excel.head();
  };

  return {
    'bytes.receive': async ({ slot, stream }) => {
      slots.set(slot, await ctx.readAll(stream));
      return null;
    },
    'bytes.readWorktree': async ({ slot, cwd, path }) => {
      const read = await readWorktreeFile({ cwd }, path);
      if (read.kind === 'not-a-file') throw read.cause;
      slots.set(slot, read.kind === 'ok' ? read.bytes : null);
      return null;
    },
    'bytes.readConflictWorktree': async ({ cwd, path, maxBytes }) => {
      // 指紋の作り方を、書く直前の読み直しと同じにする（conflict/worktree.ts）
      worktree = await readConflictWorktree({ context: () => ({ cwd }), activity: (_args, run) => run() }, path, '', {
        ...(maxBytes === undefined ? {} : { maxBytes }),
      });
      return null;
    },

    'media.inspect': (input) => inspectMedia(input, ctx),

    'unity.parse': ({ names, ...options }) => {
      const parsed = UnityDocument.parse({
        ...options,
        old: take('old'),
        new: take('new'),
        resolveGuid: (guid) => names.get(guid) ?? null,
      });
      unity = parsed.document;
      return Promise.resolve({ needsDiff: parsed.needsDiff });
    },
    'unity.parseConflict': ({ names }) => {
      const parsed = UnityDocument.parseConflict({
        ours: take('old'),
        theirs: take('new'),
        worktree: conflictWorktree(),
        resolveGuid: (guid) => names.get(guid) ?? null,
      });
      worktree = null;
      unity = parsed.document;
      return Promise.resolve({ needsBase: parsed.needsBase });
    },
    'unity.finish': () => {
      const document = opened();
      if (slots.has('base')) document.finishConflict(take('base'));
      const diff = take('diff');
      if (diff !== null) document.finish(diff);
      return Promise.resolve(document.head());
    },
    'unity.page': ({ page }) => Promise.resolve(opened().page(page)),
    'unity.node': ({ nodeId }) => Promise.resolve(opened().node(nodeId)),
    'unity.key': ({ curveId, key }) => Promise.resolve(opened().key(curveId, key)),
    'unity.compose': ({ choices }) => Promise.resolve(opened().compose(choices)),

    'excel.readWorktree': async ({ slot, cwd, path, maxBytes }) => {
      try {
        const read = await readWorktreeBytes({ cwd }, path, { maxBytes });
        if (read === null) return { kind: 'absent' };
        if (read.kind === 'too-large') return { kind: 'failed', state: 'too-large', bytes: read.bytes, detail: null };
        slots.set(slot, read.bytes);
        return { kind: 'slot', slot };
      } catch (err) {
        if (!(err instanceof WorktreeFileLockedError)) throw err;
        return { kind: 'failed', state: 'locked', bytes: 0, detail: err.message };
      }
    },
    'excel.compare': (input) => Promise.resolve(holdExcel(compareSides(input.path, sideOf(input.old), sideOf(input.new)))),
    'excel.compareMarkers': ({ path }) => {
      const found = compareMarkers(path, conflictWorktree());
      markers = found.markers;
      return Promise.resolve(found.view === null ? null : holdExcel(found.view));
    },
    'excel.compareStages': ({ path, ours, theirs }) =>
      Promise.resolve(holdExcel(compareStages(path, conflictWorktree(), markers, sideOf(ours), sideOf(theirs)))),
    'excel.layout': ({ sheet }) => Promise.resolve(openedExcel().layout(sheet)),
    'excel.rows': ({ sheet, start, count }) => Promise.resolve(openedExcel().rows(sheet, start, count)),
    'excel.cell': ({ sheet, row, col }) => Promise.resolve(openedExcel().cell(sheet, row, col)),
    'excel.rowDiff': ({ contextLines }) => Promise.resolve(openedExcel().rowDiff(contextLines)),
    'excel.prepareCompose': ({ request }) => Promise.resolve(openedExcel().prepareCompose(request, take('worktree'))),
    'excel.compose': () => {
      const stages = new Map<ExcelConflictSide, Uint8Array>();
      for (const side of ['ours', 'theirs'] as const) {
        const bytes = take(side);
        if (bytes !== null) stages.set(side, bytes);
      }
      return Promise.resolve(openedExcel().compose(stages));
    },
  };
}

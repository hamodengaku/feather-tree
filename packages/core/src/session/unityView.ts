/*
 * Unity モードの「1 ファイルぶんの見え方」を組み立てる（決定 32）。**作業スレッドの中で動く**（決定 36）。
 *
 * 材料（全文のバイト列・diff の出力）を受け取って、解析し、持ち、聞かれた分だけ答える。git は起動しない。
 * どの版をどの順に読むかは main 側（unityViews.ts）が決める。
 *
 *   1. 旧側・新側の**全文**を解析する（`parse`）
 *   2. **apply が読み直すのと同じ条件の diff** と照合する（`finish`。A-2 / F-6）
 *   3. ヒエラルキー・ドープシートの行を、小分けで返す（`page`）
 *
 * 未マージ（コンフリクト中）のファイルだけは、旧 = 自分側（`:2:`）・新 = 相手側（`:3:`）を比べる
 * （`parseConflict`）。ステージはできない。
 *
 * 表（プロパティの一覧）はここでは作らない。**利用者が選んだ 1 ノードのぶんだけ**
 * `rowsFor` で作る（決定 32 / F-1。全ノードぶん作ると 50MB のシーンで破綻する）。
 */

import {
  buildAddedFileDiff,
  canBuildPatch,
  type FileDiff,
  hasConflictMarkers,
  looksBinary,
  parseUnifiedDiff,
  type PatchRefusal,
  scanConflictMarkers,
} from '@feathertree/git';
import {
  type AnimMark,
  buildLineIndex,
  buildRows,
  buildSideTree,
  type ClipSide,
  type ClipSummary,
  companionKeys,
  companionRows,
  type ConflictPlan,
  composeResolution,
  type ComposeProblem,
  type ConflictSide,
  type GuidResolver,
  isUnityYaml,
  keyRows,
  type LineIndex,
  linesOfRange,
  mergeClips,
  type MergedClip,
  type MergedCurve,
  type MergedNode,
  mergeTrees,
  parseUnityFile,
  planConflict,
  type PropertyRow,
  readAnimClip,
  selectionForLines,
  selectionForRow,
  selectionForRows,
  type HunkPick,
  type UnityFile,
  verifyAlignment,
} from '@feathertree/unity';
import type { WorktreeMatch } from './conflict/overwrite.js';
import type { ConflictWorktree } from './conflict/worktree.js';

/** Unity モードが解釈できるファイル。1 か所で決める（増やすときはここだけ）。 */
const UNITY_EXTENSIONS = ['.prefab', '.unity', '.anim'] as const;

/** `.anim`（AnimationClip）。ヒエラルキーではなくドープシートで見せる（決定 32 の 2026-11-26 追記）。 */
const ANIM_EXTENSION = '.anim';

export type UnityFormat =
  /** テキストの Unity YAML（Prefab / シーン）。展開できる。 */
  | 'yaml'
  /**
   * テキストの `.anim`。`anim` にクリップの突き合わせが入る。
   * 未マージのときは `anim` が null で `refusal` が `conflict`（このモードでは解消しない。案内だけ）。
   */
  | 'anim'
  /** バイナリシリアライズ、LFS のポインタ、壊れた先頭。「展開できません」を出す。 */
  | 'binary'
  /** `.prefab` / `.unity` / `.anim` ではない。案内だけを出す。 */
  | 'not-prefab';

/**
 * ステージができない理由。`PatchRefusal`（git 層の判定）に 2 つ足す。
 *  - `alignment` … 全文と diff が食い違う（改行変換 / LFS フィルタ。F-6）
 *  - `no-diff`   … diff が取れなかった（変更が無い、など）
 *  - `conflict`  … 未マージ。自分側と相手側を見せているだけで、index に当てる座標が無い
 */
export type UnityRefusal = PatchRefusal | 'alignment' | 'no-diff' | 'conflict';

/**
 * 未マージのときの付帯情報。旧側 = 自分側、新側 = 相手側。
 * 削除との衝突では片方の段が欠ける（`absent`）。
 */
export interface UnityConflict {
  readonly ours: 'present' | 'absent';
  readonly theirs: 'present' | 'absent';
  /** 作業ツリーにマーカーが残っているか（まだ解消されていない印）。作業ツリーが無ければ false。 */
  readonly worktreeHasMarkers: boolean;
  /**
   * 作業ツリーの中身が何と同じか。書き出しで上書きしてよいかの判断に使う（conflict/overwrite.ts。
   * `neither` / `unknown` は手で編集した可能性があるので、前回の自分の書き出しでなければ確認を挟む）。
   */
  readonly worktree: WorktreeMatch;
  /**
   * 作ったときの作業ツリーの指紋（バイト列の sha1。conflict/worktree.ts）。書き出しの直前に読み直して照合する。
   * 無ければ `absent`、読めなければ `unknown`。
   */
  readonly fingerprint: string;
  /**
   * GameObject 単位の解消の計画。両側とも YAML で読めたときだけ非 null
   * （片側で削除された・バイナリなら、このモードでは解消できない）。
   */
  readonly plan: ConflictPlan | null;
  /** 共通祖先（`:1:`）。両側で足したファイルなら null。 */
  readonly baseFile: UnityFile | null;
}

/** 組み上がったもの。作業スレッドの中だけで持つ（main へは出さない）。 */
export interface UnityView {
  readonly format: UnityFormat;
  readonly nodes: readonly MergedNode[];
  readonly stageable: boolean;
  readonly refusal: UnityRefusal | null;
  /** 未マージのときだけ非 null。 */
  readonly conflict: UnityConflict | null;
  /** `.anim` の突き合わせ（`format === 'anim'` で読めたときだけ非 null）。 */
  readonly anim: MergedClip | null;
  readonly oldFile: UnityFile | null;
  readonly newFile: UnityFile | null;
  readonly lineIndex: LineIndex | null;
}

/** 表の 1 行と、それを押したときに main へ渡す座標。 */
export interface UnityRow {
  readonly row: PropertyRow;
  /** ステージできないなら null（未変更行、または理由ありでボタンを出さない）。 */
  readonly selection: readonly HunkPick[] | null;
  /** その 1 行を押すと**一緒に入ってしまう**他の変更行の数（git の粒度は行まで）。 */
  readonly alsoStages: number;
}

export function isUnityPath(path: string): boolean {
  const lower = path.toLowerCase();
  return UNITY_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function isAnimPath(path: string): boolean {
  return path.toLowerCase().endsWith(ANIM_EXTENSION);
}

/** 選んだキー 1 つの表と、「1 キーだけステージ」の座標。 */
export interface UnityAnimKeyDetail {
  readonly timeText: string;
  readonly rows: readonly PropertyRow[];
  /** ステージできないなら null（変わっていないキー、または理由ありで口を出さない）。 */
  readonly selection: readonly HunkPick[] | null;
  /** 一緒に入るエディタ用カーブのキーのうち、変わっているものの数。 */
  readonly alsoStages: number;
}

/* ---------------------------------------------------------------- main とやり取りするもの */

/** 最初に返す概要。ヒエラルキー・カーブ・未マージの内訳は `UnityPage` で小分けに返す。 */
export interface UnityHead {
  readonly format: UnityFormat;
  readonly stageable: boolean;
  readonly refusal: UnityRefusal | null;
  readonly changedNodeCount: number;
  /** `page` の枚数。 */
  readonly pages: number;
  readonly conflict:
    | (Omit<UnityConflict, 'plan' | 'baseFile'> & {
        /** GameObject 単位で解消できるか。 */
        readonly resolvable: boolean;
        /** 利用者が側を選ぶ単位。 */
        readonly units: readonly string[];
      })
    | null;
  readonly anim: { readonly summary: ClipSummary } | null;
}

export interface UnityConflictEntry {
  readonly id: string;
  readonly unit: string;
  /** 自動で決まった側。衝突なら null。 */
  readonly auto: ConflictSide | null;
}

/** ドープシートの 1 行。**キーは時刻と印だけ**（中身は `key` で 1 つずつ）。 */
export interface UnityCurve {
  readonly id: string;
  readonly kind: MergedCurve['kind'];
  readonly path: string;
  readonly attribute: string;
  readonly mark: AnimMark;
  readonly times: readonly (number | null)[];
  /** 1 文字 1 キー（数十万キーでも複製が軽いように）。 */
  readonly marks: string;
}

/** 小分けの 1 枚。並びの順に継ぎ足せば全体になる。 */
export interface UnityPage {
  readonly nodes: readonly MergedNode[];
  readonly entries: readonly UnityConflictEntry[];
  readonly curves: readonly UnityCurve[];
}

/** 選んだ 1 ノードの表と、ノード全体の座標（「コンポーネントをステージ」）。 */
export interface UnityNodeDetail {
  readonly rows: readonly UnityRow[];
  readonly selection: readonly HunkPick[] | null;
}

export type UnityComposed =
  | { readonly ok: true; readonly bytes: Uint8Array }
  /** 書き出せない。`message` は利用者に見せる文面。 */
  | { readonly ok: false; readonly message: string };

/**
 * 1 枚に載せる数。main はこの 1 枚を受け取って渡す間だけ止まる（受け入れ条件は 50ms 以内。決定 36）。
 */
const PAGE_ITEMS = 4000;
const PAGE_KEYS = 40_000;

export interface UnityParseInput {
  readonly anim: boolean;
  /** 未追跡。git の diff が無いので、新側から全行追加の diff を組む。 */
  readonly untracked: boolean;
  /** その版に無ければ null。 */
  readonly old: Buffer | null;
  readonly new: Buffer | null;
  readonly maxDiffLines: number;
  readonly resolveGuid: GuidResolver;
}

export interface UnityParseConflictInput {
  readonly ours: Buffer | null;
  readonly theirs: Buffer | null;
  readonly worktree: ConflictWorktree;
  readonly resolveGuid: GuidResolver;
}

const EMPTY_VIEW: UnityView = {
  format: 'binary',
  nodes: [],
  stageable: false,
  refusal: 'binary',
  conflict: null,
  anim: null,
  oldFile: null,
  newFile: null,
  lineIndex: null,
};

/** 解析したファイル 1 つ。作業スレッドが 1 つだけ持つ。 */
export class UnityDocument {
  #view: UnityView;
  readonly #maxDiffLines: number;
  #pages: readonly (() => UnityPage)[] = [];

  private constructor(view: UnityView, maxDiffLines = 0) {
    this.#view = view;
    this.#maxDiffLines = maxDiffLines;
  }

  get view(): UnityView {
    return this.#view;
  }

  /** 全文を解析する。`needsDiff` が真なら、続けて `finish` に diff を渡す（真でなければ、もう出来上がっている）。 */
  static parse(input: UnityParseInput): { readonly document: UnityDocument; readonly needsDiff: boolean } {
    const oldText = textOf(input.old);
    const newText = textOf(input.new);
    // 片側が空（新規ファイル・削除）なのは正常。**両側とも中身があるのに
    // Unity の YAML に見えない**ときだけ「展開できない」に倒す
    if (oldText === null || newText === null || !looksUnity(oldText) || !looksUnity(newText)) {
      return { document: new UnityDocument(EMPTY_VIEW), needsDiff: false };
    }

    const oldFile = parseUnityFile(oldText);
    const newFile = parseUnityFile(newText);
    // .anim はヒエラルキーを組まず、クリップを突き合わせる。Prefab / シーンはクリップを読まない
    const shape = input.anim
      ? { format: 'anim' as const, nodes: [], anim: mergeClips(clipSide(oldFile, oldText), clipSide(newFile, newText)) }
      : {
          format: 'yaml' as const,
          nodes: mergeTrees(buildSideTree(oldFile, input.resolveGuid), buildSideTree(newFile, input.resolveGuid)),
          anim: null,
        };
    const document = new UnityDocument({ ...EMPTY_VIEW, ...shape, refusal: 'no-diff', oldFile, newFile }, input.maxDiffLines);
    if (input.untracked) {
      document.#applyDiff(buildAddedFileDiff('', newText, { maxLines: input.maxDiffLines }));
      return { document, needsDiff: false };
    }
    return { document, needsDiff: true };
  }

  /**
   * 座標の出どころは apply が読み直すのと同じ diff（A-3）。
   * 取れなくても**表示は出す**——読む機能は行の対応と関係が無い（A-5）。
   */
  finish(diffOutput: Buffer): void {
    const diff = parseUnifiedDiff(diffOutput.toString('utf8'), { maxLines: this.#maxDiffLines })[0];
    if (diff !== undefined) this.#applyDiff(diff);
  }

  #applyDiff(diff: FileDiff): void {
    const { oldFile, newFile } = this.#view;
    if (oldFile === null || newFile === null) return;
    const refusal = canBuildPatch(diff);
    if (refusal !== null) {
      this.#view = { ...this.#view, refusal };
      return;
    }
    // 全文と diff の照合。ここが落ちると「押した行とは別の場所が index に入る」（A-2）
    if (!verifyAlignment(oldFile, diff, 'old') || !verifyAlignment(newFile, diff, 'new')) {
      this.#view = { ...this.#view, refusal: 'alignment' };
      return;
    }
    this.#view = { ...this.#view, stageable: true, refusal: null, lineIndex: buildLineIndex(diff) };
  }

  /**
   * 未マージのビュー。旧 = 自分側（`:2:`）、新 = 相手側（`:3:`）。
   *
   * 作業ツリーはマーカー入りで YAML として読めない。マーカーの有無と指紋（書き出しの直前の照合）のためだけに見る。
   * `needsBase` が真なら、続けて `finishConflict` に共通祖先を渡す。
   */
  static parseConflict(input: UnityParseConflictInput): { readonly document: UnityDocument; readonly needsBase: boolean } {
    const { ours, theirs, worktree } = input;
    // マーカーの走査は git 層の 1 か所。ここは結果を見るだけ
    const markers =
      worktree.bytes !== null && !looksBinary(worktree.bytes) && hasConflictMarkers(scanConflictMarkers(worktree.bytes));
    const conflict: UnityConflict = {
      ours: ours === null ? 'absent' : 'present',
      theirs: theirs === null ? 'absent' : 'present',
      worktreeHasMarkers: markers,
      worktree: worktreeState(worktree, markers, ours, theirs),
      fingerprint: worktree.fingerprint,
      plan: null,
      baseFile: null,
    };
    const oldText = textOf(ours);
    const newText = textOf(theirs);
    if (oldText === null || newText === null || !looksUnity(oldText) || !looksUnity(newText)) {
      return { document: new UnityDocument({ ...EMPTY_VIEW, conflict }), needsBase: false };
    }

    const oldFile = parseUnityFile(oldText);
    const newFile = parseUnityFile(newText);
    const nodes = mergeTrees(buildSideTree(oldFile, input.resolveGuid), buildSideTree(newFile, input.resolveGuid));
    const view: UnityView = { ...EMPTY_VIEW, conflict, format: 'yaml', nodes, refusal: 'conflict', oldFile, newFile };
    // GameObject 単位の解消は両側がそろっているときだけ（片側で削除された衝突は、ファイルを残すか消すかの話になる）
    return { document: new UnityDocument(view), needsBase: ours !== null && theirs !== null };
  }

  finishConflict(base: Buffer | null): void {
    const { conflict, oldFile, newFile } = this.#view;
    if (conflict === null || oldFile === null || newFile === null) return;
    const baseText = base === null ? null : textOf(base);
    // 祖先が読めない（バイナリ・YAML でない）なら、祖先は無いものとして全部を衝突に倒す（取り違えるより安全）
    const baseFile = baseText !== null && isUnityYaml(baseText) ? parseUnityFile(baseText) : null;
    const plan = planConflict(baseFile, oldFile, newFile);
    this.#view = { ...this.#view, conflict: { ...conflict, plan, baseFile } };
  }

  /** 概要。ここで小分けの切り方も決める。 */
  head(): UnityHead {
    const view = this.#view;
    this.#pages = pagesOf(view);
    const conflict = view.conflict;
    return {
      format: view.format,
      stageable: view.stageable,
      refusal: view.refusal,
      changedNodeCount: view.nodes.reduce((n, node) => (node.mark === 'same' ? n : n + 1), 0),
      pages: this.#pages.length,
      conflict:
        conflict === null
          ? null
          : {
              ours: conflict.ours,
              theirs: conflict.theirs,
              worktreeHasMarkers: conflict.worktreeHasMarkers,
              worktree: conflict.worktree,
              fingerprint: conflict.fingerprint,
              resolvable: conflict.plan !== null,
              units: conflict.plan?.conflictUnits ?? [],
            },
      anim: view.anim === null ? null : { summary: view.anim.summary },
    };
  }

  page(index: number): UnityPage {
    return this.#pages[index]?.() ?? EMPTY_PAGE;
  }

  node(nodeId: string): UnityNodeDetail | null {
    const rows = rowsFor(this.#view, nodeId);
    return rows.length === 0 ? null : { rows, selection: selectionForNode(this.#view, nodeId) };
  }

  key(curveId: string, keyIndex: number): UnityAnimKeyDetail | null {
    return animKeyFor(this.#view, curveId, keyIndex);
  }

  /** 選んだ側で、書き出す中身を組み立てる。選び残し・参照の欠けがあれば断る。 */
  compose(choices: ReadonlyMap<string, ConflictSide>): UnityComposed {
    const { conflict, oldFile, newFile } = this.#view;
    const plan = conflict?.plan ?? null;
    if (plan === null || oldFile === null || newFile === null) {
      return { ok: false, message: 'このファイルは GameObject 単位では解消できません。' };
    }
    const result = composeResolution(oldFile, newFile, plan, choices);
    if (!result.ok) return { ok: false, message: problemMessage(this.#view, result.problems) };
    // Unity の YAML は UTF-8。組み立ては段の全文（#48 で UTF-8 として読んだもの）から写すので、同じ符号で戻す
    return { ok: true, bytes: Buffer.from(result.text, 'utf8') };
  }
}

const EMPTY_PAGE: UnityPage = { nodes: [], entries: [], curves: [] };

function pagesOf(view: UnityView): (() => UnityPage)[] {
  const out: (() => UnityPage)[] = [];
  for (let i = 0; i < view.nodes.length; i += PAGE_ITEMS) {
    out.push(() => ({ ...EMPTY_PAGE, nodes: view.nodes.slice(i, i + PAGE_ITEMS) }));
  }

  // 違うノードだけ。どの単位に属し、自動でどちらに決まったか
  const plan = view.conflict?.plan ?? null;
  const entries: UnityConflictEntry[] = [];
  if (plan !== null) {
    for (const [anchor, resolution] of plan.docs) {
      entries.push({ id: anchor, unit: plan.unitOf.get(anchor) ?? anchor, auto: resolution === 'conflict' ? null : resolution });
    }
  }
  for (let i = 0; i < entries.length; i += PAGE_ITEMS) {
    out.push(() => ({ ...EMPTY_PAGE, entries: entries.slice(i, i + PAGE_ITEMS) }));
  }

  // カーブは本数ではなくキーの数で切る（1 本に数千キーあることも、数百本に数個ずつのこともある）
  const curves = view.anim?.curves ?? [];
  let start = 0;
  let keys = 0;
  curves.forEach((curve, i) => {
    keys += curve.keys.length;
    if (keys < PAGE_KEYS && i - start < PAGE_ITEMS && i !== curves.length - 1) return;
    const from = start;
    out.push(() => ({ ...EMPTY_PAGE, curves: curves.slice(from, i + 1).map(toCurve) }));
    start = i + 1;
    keys = 0;
  });
  return out;
}

const MARK_CHAR: Readonly<Record<AnimMark, string>> = { same: 's', changed: 'c', added: 'a', removed: 'r' };

function toCurve(curve: MergedCurve): UnityCurve {
  return {
    id: curve.id,
    kind: curve.kind,
    path: curve.path,
    attribute: curve.attribute,
    mark: curve.mark,
    times: curve.keys.map((k) => (Number.isFinite(k.time) ? k.time : null)),
    marks: curve.keys.map((k) => MARK_CHAR[k.mark]).join(''),
  };
}

/** 書き出せない理由を、GameObject の名前で言う。 */
function problemMessage(view: UnityView, problems: readonly ComposeProblem[]): string {
  const nameOf = (id: string): string => view.nodes.find((n) => n.id === id)?.name ?? id;
  const unchosen = problems.filter((p) => p.kind === 'unchosen');
  if (unchosen.length > 0) {
    return `自分側・相手側のどちらもまだ採用していない GameObject が ${String(unchosen.length)} 件あります。`;
  }
  const names = [...new Set(problems.map((p) => nameOf(p.unit)))].slice(0, 5).map((n) => `「${n}」`);
  return (
    `${names.join('')}が参照している親・持ち主・コンポーネントが、適用結果から無くなります。` +
    '親子関係にある GameObject は同じ側を採用してください。'
  );
}

/** 片側のクリップ。中身が空（その版に無い）なら null。AnimationClip が見つからなければ空のクリップとして扱う。 */
function clipSide(file: UnityFile, text: string): ClipSide | null {
  if (text.length === 0) return null;
  const clip = readAnimClip(file) ?? {
    sampleRate: null,
    startTime: null,
    stopTime: null,
    loopTime: null,
    curves: [],
    editorCurves: [],
  };
  return { file, clip };
}

/**
 * 選んだキー 1 つの表と座標（`.anim`）。キーの中身は**ここで初めて**開く（`rowsFor` と同じ考え方）。
 *
 * 「1 キーだけステージ」の座標は、そのキーの行と、同じパス・同じ時刻のエディタ用カーブのキーの行の和集合
 * （決定 32 の 2026-11-26 追記）。変わっていないキーには座標を出さない。
 */
export function animKeyFor(view: UnityView, curveId: string, keyIndex: number): UnityAnimKeyDetail | null {
  const clip = view.anim;
  if (clip === null) return null;
  const curve = clip.curves.find((c) => c.id === curveId);
  const key = curve?.keys[keyIndex];
  if (curve === undefined || key === undefined) return null;

  const rows = keyRows(view.oldFile, key.old, view.newFile, key.new);
  const index = view.stageable ? view.lineIndex : null;
  if (index === null || key.mark === 'same') return { timeText: key.timeText, rows, selection: null, alsoStages: 0 };

  const companions = companionKeys(clip, curve, key);
  const oldLines: number[] = [];
  const newLines: number[] = [];
  for (const k of [key, ...companions]) {
    if (k.old !== null) oldLines.push(...linesOfRange(k.old.startLine, k.old.endLine));
    if (k.new !== null) newLines.push(...linesOfRange(k.new.startLine, k.new.endLine));
  }
  return {
    timeText: key.timeText,
    rows,
    selection: selectionForLines(index, oldLines, newLines),
    alsoStages: companions.filter((k) => k.mark !== 'same').length,
  };
}

/**
 * 選んだ 1 ノードの表。**ここで初めて**本体のパースとフローの分解が走る（F-1）。
 *
 * 結果は保持しない。1 ドキュメントは数十行なので毎回作ってよく、
 * 保持すると V8 の sliced string が元の 100MB を掴み続ける。
 */
export function rowsFor(view: UnityView, nodeId: string): readonly UnityRow[] {
  const oldDoc = view.oldFile?.byAnchor.get(nodeId) ?? null;
  const newDoc = view.newFile?.byAnchor.get(nodeId) ?? null;
  if (oldDoc === null && newDoc === null) return [];

  const rows = buildRows(view.oldFile, oldDoc, view.newFile, newDoc);
  const index = view.stageable ? view.lineIndex : null;

  return rows.map((row) => {
    if (index === null) return { row, selection: null, alsoStages: 0 };
    const selection = selectionForRow(index, row);
    if (selection === null) return { row, selection: null, alsoStages: 0 };
    return { row, selection, alsoStages: companionRows(index, rows, row).length };
  });
}

/** ノード 1 つぶんの選択（「コンポーネントをステージ」）。 */
export function selectionForNode(view: UnityView, nodeId: string): readonly HunkPick[] | null {
  if (!view.stageable || view.lineIndex === null) return null;
  const oldDoc = view.oldFile?.byAnchor.get(nodeId) ?? null;
  const newDoc = view.newFile?.byAnchor.get(nodeId) ?? null;
  if (oldDoc === null && newDoc === null) return null;
  return selectionForRows(view.lineIndex, buildRows(view.oldFile, oldDoc, view.newFile, newDoc));
}

function worktreeState(
  worktree: ConflictWorktree,
  markers: boolean,
  ours: Buffer | null,
  theirs: Buffer | null,
): WorktreeMatch {
  if (worktree.state === 'absent') return 'absent';
  if (worktree.bytes === null) return 'unknown';
  if (markers) return 'markers';
  // バイナリは「どれとも違う」に倒す（中身を見ていないので、同じと言い切らない）
  if (looksBinary(worktree.bytes)) return 'neither';
  if (ours?.equals(worktree.bytes) === true) return 'ours';
  if (theirs?.equals(worktree.bytes) === true) return 'theirs';
  return 'neither';
}

/** 全文。その版に無ければ空（旧側・新側が空として扱う）、バイナリ（先頭に NUL）なら null。 */
function textOf(bytes: Buffer | null): string | null {
  if (bytes === null) return '';
  return looksBinary(bytes) ? null : bytes.toString('utf8');
}

/** 中身が空なら「その版に無い」なので許す。あるなら Unity の YAML でなければならない。 */
function looksUnity(text: string): boolean {
  return text.length === 0 || isUnityYaml(text);
}

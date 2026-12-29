import { commitPushTarget, mediaKindOf } from '@feathertree/domain';
import type {
  ConflictChoiceDto,
  ConflictFileDto,
  ConflictSectionDto,
  DiffSideDto,
  ExcelRowDiffDto,
  FileDiffDto,
  FileEntryDto,
  FtErrorDto,
  HunkSelectionDto,
  MediaPreviewDto,
  OperationTargetDto,
  Result,
  StatusGroupDto,
  StatusPageDto,
  StatusSummaryDto,
} from '@feathertree/ipc';
import { copyText } from '../lib/clipboard.js';
import { isRowDiffPath } from '../lib/excelPath.js';
import { fileNameOf, fullPathOf } from '../lib/pathText.js';
import { Resource } from '../lib/resource.svelte.js';
import { EMPTY_SELECTION, nextSelectionAfterRemoval, type SelectionState } from '../lib/selection.js';
import type { RepoPort, SelectedFile } from './ports.js';

export type { SelectedFile } from './ports.js';

/** 1 セクションが一度に取得する件数。仮想化しているので画面分 + 余裕で足りる。 */
const PAGE_LIMIT = 200;

export interface Section {
  entries: (FileEntryDto | undefined)[];
  total: number;
}

/**
 * 差分ペインに出す中身。**形は 1 つの判別共用体**（以前は 3 つの欄を排他に保つ約束を、書き込む箇所ごとに守っていた）。
 *
 * - `text`       … 通常の diff（差分が無ければ `diff` は null）
 * - `conflict`   … 未マージのファイルのマーカー。`git diff` は未マージに結合 diff しか出さず、
 *                  マーカーの中身が読めないので、作業ツリーを直接読む（決定 30）
 * - `excel-rows` … Excel / CSV の行単位の比較（決定 33）。HEAD ↔ 作業ツリーで、ステージ済み／未ステージを区別しない
 * - `media`      … 画像・音声の変更後の中身（決定 37）
 */
export type DiffContent =
  | { readonly kind: 'text'; readonly diff: FileDiffDto | null }
  | { readonly kind: 'conflict'; readonly conflict: ConflictFileDto | null }
  | { readonly kind: 'excel-rows'; readonly rows: ExcelRowDiffDto }
  | { readonly kind: 'media'; readonly media: MediaPreviewDto };

/** 変更一覧の 1 回ぶんの取得結果（概要と、3 つの一覧の先頭ページ）。揃えて取り、揃えて写す。 */
interface StatusSnapshot {
  readonly summary: StatusSummaryDto;
  readonly staged: StatusPageDto;
  readonly changes: StatusPageDto;
  readonly all: StatusPageDto;
}

const sectionOf = (page: StatusPageDto): Section => ({ entries: [...page.entries], total: page.filteredTotal });

interface ContentKey {
  readonly path: string;
  readonly side: DiffSideDto;
  readonly kind: DiffContent['kind'];
}

function emptySection(): Section {
  return { entries: [], total: 0 };
}

/** その side の行が並ぶ一覧のグループ。 */
function groupOf(side: DiffSideDto): 'staged' | 'changes' | 'all' {
  if (side === 'staged') return 'staged';
  return side === 'unstaged' ? 'changes' : 'all';
}

/**
 * 作業ツリー（変更一覧・選択・差分ペインの中身・コミット欄）。差分 / Stash 保存 / Unity の 3 モードの土台。
 *
 * 重要な制約:
 *  - 一覧は常にページングで取得し、全件を renderer に持たない
 *  - 一覧は main のスナップショットを切り出すだけで、git は走らない
 */
export class WorktreeStore {
  readonly #repo: RepoPort;

  constructor(repo: RepoPort) {
    this.#repo = repo;
    this.content = new Resource<ContentKey, DiffContent>({
      fetch: (key) => this.#fetchContent(key),
      /*
       * 取得の失敗は見せない（履歴に残すだけ）——選択に伴う読み取りなので、操作を始めた覚えが
       * 無いところでパネルが開く。差分ペインは `diffError` で「取れなかった」ことを出す。
       */
      onError: (error) => this.#repo.shell.log(error, this.#repo.id),
    });
    this.#status = new Resource<'status', StatusSnapshot>({
      fetch: () => this.#fetchStatus(),
      // 概要は main が今持っている世代を載せてくる。求めたときより進んでいたら、その世代のものとして覚える
      stampOf: (snapshot) => String(snapshot.summary.revs.status),
    });
  }

  /* ---------------------------------------------------------------- 変更一覧 */

  summary = $state<StatusSummaryDto | null>(null);
  staged = $state<Section>(emptySection());
  changes = $state<Section>(emptySection());
  /** 変更のあるパスすべてを 1 回ずつ（Stash 保存モードの一覧）。 */
  all = $state<Section>(emptySection());

  /**
   * 変更一覧の取得。**世代の比較と「後から始めた取得だけを採る」は `Resource` に任せる**
   * （ここでは世代を比べない。同じ規則を 2 か所に書くと、片方だけ直して食い違う）。
   */
  readonly #status: Resource<'status', StatusSnapshot>;
  /** 画面に写し終えた取得結果。同じ結果を 2 度写さない（追加ページで伸ばした一覧を巻き戻さないため）。 */
  #applied: StatusSnapshot | null = null;
  /**
   * 追加ページを要求中のグループ。loadMore の重複要求を捨てるのに使う。
   * **反応的にしない。** loadMore は仮想リストの $effect から同期的に呼ばれるので、反応的だと
   * その効果の依存になり、応答（失敗を含む）のたびに効果が走り直して取り直しを繰り返す。
   */
  readonly #pagesInFlight: string[] = [];

  /**
   * 変更一覧を、status の世代に合わせる。合っていれば何もしない。
   *
   * 3 つの一覧をいつも揃えて取る。どれも main のスナップショットを切り出すだけで git は動かず、
   * モードを切り替えた瞬間に取り直しを待たせずに済む（'all' は Stash 保存モードでだけ見える）。
   */
  async syncStatus(): Promise<void> {
    const repo = this.#repo;
    if (repo.id === null) return;
    // モードを替えたときもここを通る（`RepoStore.sync`）。下段の一覧が入れ替わったら、その複数選択は捨てる
    this.#alignMultiSelection();
    await this.#status.ensure('status', String(repo.revs.status));
    this.#applyStatus();
  }

  /**
   * 概要と 3 つの一覧の先頭ページを揃えて取る。どれかが取れなければ全体を失敗にする
   * （世代の食い違った組を出さない。次の `syncStatus` で取り直す）。
   */
  async #fetchStatus(): Promise<Result<StatusSnapshot>> {
    const session = this.#repo.sessionId;
    const { api } = this.#repo.shell;
    const page = (group: 'staged' | 'changes' | 'all') =>
      api.status.getPage({ session, offset: 0, limit: PAGE_LIMIT, filter: { group } });
    const [summary, staged, changes, all] = await Promise.all([
      api.status.getSummary({ session }),
      page('staged'),
      page('changes'),
      page('all'),
    ]);
    if (!summary.ok) return summary;
    if (!staged.ok) return staged;
    if (!changes.ok) return changes;
    if (!all.ok) return all;
    return { ok: true, value: { summary: summary.value, staged: staged.value, changes: changes.value, all: all.value } };
  }

  /** 取れた結果を、画面の状態へ写す。取れなかったとき・もう写したものは何もしない（前の一覧を出し続ける）。 */
  #applyStatus(): void {
    const snapshot = this.#status.value;
    if (snapshot === null || snapshot === this.#applied) return;
    this.#applied = snapshot;

    this.summary = snapshot.summary;
    // main が今持っている世代。通知を取りこぼしていても、ここで追いつく
    this.#repo.adoptRevs(snapshot.summary.revs);
    this.#replaceSection('staged', sectionOf(snapshot.staged));
    this.#replaceSection('changes', sectionOf(snapshot.changes));
    this.#replaceSection('all', sectionOf(snapshot.all));

    // 選んでいたファイルが一覧から消えていたら、選択も、それを見ていたものも畳む
    const selected = this.selected;
    if (selected !== null && !this.#stillPresent(selected)) this.#clearSelection();
  }

  /**
   * 仮想リストのスクロールに応じて追加のページを取る。
   *
   * **同じグループで要求中なら新しい要求は捨てる。** スクロール中は描画範囲が毎フレーム変わるので、
   * 捨てないと offset の違う要求が重なって飛ぶ。捨てた範囲は、応答で entries が変わったときに
   * 仮想リストが改めて要求する。
   */
  async loadMore(group: StatusGroupDto, offset: number): Promise<void> {
    const session = this.#repo.id;
    if (session === null) return;
    if (group !== 'staged' && group !== 'changes' && group !== 'all') return;
    const before = this.#section(group);
    if (offset >= before.total || before.entries[offset] !== undefined) return;

    if (this.#pagesInFlight.includes(group)) return;
    this.#pagesInFlight.push(group);
    const applied = this.#applied;
    const page = await this.#repo.shell.api.status
      .getPage({ session, offset, limit: PAGE_LIMIT, filter: { group } })
      .finally(() => this.#pagesInFlight.splice(this.#pagesInFlight.indexOf(group), 1));
    // 待っている間に一覧が取り直されていたら、前の一覧のページは重ねない
    if (!page.ok || applied !== this.#applied) return;

    const merged = [...this.#section(group).entries];
    page.value.entries.forEach((entry, i) => {
      merged[page.value.offset + i] = entry;
    });
    this.#replaceSection(group, { entries: merged, total: page.value.filteredTotal });
  }

  #section(group: 'staged' | 'changes' | 'all'): Section {
    if (group === 'staged') return this.staged;
    return group === 'changes' ? this.changes : this.all;
  }

  /** 一覧を差し替える。件数が変わったら、その一覧の複数選択を捨てる（消えたパスを指したまま残さない）。 */
  #replaceSection(group: 'staged' | 'changes' | 'all', next: Section): void {
    const totalChanged = this.#section(group).total !== next.total;
    if (group === 'staged') this.staged = next;
    else if (group === 'changes') this.changes = next;
    else this.all = next;
    if (!totalChanged) return;
    if (group === 'staged') this.#stagedMulti = EMPTY_SELECTION;
    else if (this.#lowerMulti.group === group) this.#lowerMulti = { group, state: EMPTY_SELECTION };
  }

  /* ---------------------------------------------------------------- 複数選択 */

  /*
   * 一覧の複数選択（Ctrl / Shift クリック。右クリックメニューの対象）。**部品ではなくここに持つ**
   * （docs/08-refactor-plan.md 4.5）。作業ツリーペインはモードを替えると破棄されうるが、戻ったときに選択が残る。
   *
   * ステージ済みと下段（変更 ／ Stash 保存モードでは 1 パス 1 行の一覧）は別々に持つ（一覧を跨いだ選択はしない）。
   * 下段の選択は**どの一覧のものか**を添えて持ち、下段の一覧が入れ替わったら捨てる。
   */
  #stagedMulti = $state<SelectionState>(EMPTY_SELECTION);
  #lowerMulti = $state<{ readonly group: 'changes' | 'all'; readonly state: SelectionState }>({
    group: 'changes',
    state: EMPTY_SELECTION,
  });

  /** その side の行が並ぶ一覧の、複数選択。 */
  multiSelection(side: DiffSideDto): SelectionState {
    if (side === 'staged') return this.#stagedMulti;
    const lower = this.#lowerMulti;
    return lower.group === groupOf(side) ? lower.state : EMPTY_SELECTION;
  }

  setMultiSelection(side: DiffSideDto, next: SelectionState): void {
    if (side === 'staged') {
      this.#stagedMulti = next;
      return;
    }
    this.#lowerMulti = { group: side === 'combined' ? 'all' : 'changes', state: next };
  }

  /** 下段の一覧が今のモードのものと違えば（Stash 保存モードとの行き来）、その複数選択を捨てる。 */
  #alignMultiSelection(): void {
    const lists = this.#repo.shell.mode.lists;
    // 作業ツリーの一覧を出さないモードでは、戻ったときのために残しておく
    if (lists === 'none') return;
    const group = lists === 'combined' ? 'all' : 'changes';
    if (this.#lowerMulti.group !== group) this.#lowerMulti = { group, state: EMPTY_SELECTION };
  }

  /**
   * 選択中のファイルが、まだ一覧にあるか。
   *
   * **手元にあるのは読み込み済みのページだけ**なので、「見つからない = 消えた」と断定してよいのは
   * 全件が手元にあるときだけ。断定を急ぐと、201 件目以降を選んでいる利用者は更新のたびに選択が外れる。
   * 迷ったら**選択を保つ**側に倒す。
   */
  #stillPresent(file: SelectedFile): boolean {
    const section = this.#section(groupOf(file.side));
    if (section.entries.some((e) => e?.path === file.path)) return true;
    // 追加読み込みは疎な配列を作るので、length ではなく実体の数を数える
    const loaded = section.entries.reduce<number>((n, e) => (e === undefined ? n : n + 1), 0);
    return loaded < section.total;
  }

  /* ---------------------------------------------------------------- 選択 */

  /** 選んでいるファイルのパス。**どの一覧の行として見せるかは、モードから決まる**（`selected`）。 */
  #path = $state<string | null>(null);
  /** 2 つの一覧（ステージ済み／変更）のどちらで選んだか。1 パス 1 行の一覧で選んだなら null。 */
  #pickedSide = $state<'staged' | 'unstaged' | null>(null);

  /**
   * 選んでいるファイル。パスはそのままに、**今のモードの一覧の行として**返す。
   *
   * Stash 保存モードの一覧は 1 パス 1 行（`combined`）、ほかはステージ済み／変更の 2 つ。
   * 2 つの一覧では、選んだ側の行として返す。1 パス 1 行の一覧で選んだファイルを 2 つの一覧で見るときは、
   * 未ステージの変更がある（または未追跡・未マージの）ファイルなら変更の側、ステージ済みだけなら
   * ステージ済みの側に置く（`all` の行の状態で決める）。
   */
  get selected(): SelectedFile | null {
    const path = this.#path;
    if (path === null) return null;
    if (this.#repo.shell.mode.lists === 'combined') return { path, side: 'combined' };
    if (this.#pickedSide !== null) return { path, side: this.#pickedSide };
    const entry = this.all.entries.find((e) => e?.path === path);
    const stagedOnly =
      entry !== undefined && (entry.kind === 'ordinary' || entry.kind === 'renamed') && entry.worktree === '.';
    return { path, side: stagedOnly ? 'staged' : 'unstaged' };
  }

  /**
   * ファイル一覧で行を選ぶ。**既に出しているファイルなら取り直さない**（同じ内容で置き換えると
   * スクロール位置が先頭に戻り、ちらついて見える）。取り直すかどうかは、今のモードの中身の持ち主が決める。
   */
  async select(file: SelectedFile): Promise<void> {
    this.#path = file.path;
    this.#pickedSide = file.side === 'combined' ? null : file.side;
    await this.#repo.shell.mode.sync(this.#repo);
  }

  #clearSelection(): void {
    this.#path = null;
    this.#pickedSide = null;
    this.releaseMedia();
    this.content.clear();
    this.#repo.unity.clear();
  }

  /* ---------------------------------------------------------------- 差分ペインの中身 */

  /** 選んでいるファイルの中身。取り方は `DiffContent` の種類ごとに違う。 */
  readonly content: Resource<ContentKey, DiffContent>;

  /** 選んでいるファイルが、どの形で見せるものか。一覧のエントリとパスから決まる。 */
  get #contentKey(): ContentKey | null {
    const file = this.selected;
    if (file === null) return null;
    return { path: file.path, side: file.side, kind: this.#kindOf(file) };
  }

  #kindOf(file: SelectedFile): DiffContent['kind'] {
    /*
     * 未マージは「変更」側と Stash 保存モードの一覧にしか現れないので、ステージ済み側は見るまでもない。
     * まだページを取っていない位置の行は undefined なので、その場合は通常の diff として扱う（取り直せば直る）。
     */
    if (
      file.side !== 'staged' &&
      this.#section(groupOf(file.side)).entries.some((e) => e?.path === file.path && e.kind === 'unmerged')
    ) {
      return 'conflict';
    }
    if (mediaKindOf(file.path) !== null) return 'media';
    return isRowDiffPath(file.path) ? 'excel-rows' : 'text';
  }

  async #fetchContent(key: ContentKey): Promise<Result<DiffContent>> {
    const { api } = this.#repo.shell;
    const session = this.#repo.sessionId;
    if (key.kind === 'conflict') {
      const result = await api.diff.getConflict({ session, path: key.path });
      return result.ok ? { ok: true, value: { kind: 'conflict', conflict: result.value } } : result;
    }
    if (key.kind === 'excel-rows') {
      // `diff.get` は打たない。Excel は ZIP なので、git の diff はバイナリ（LFS ならポインタの差分）しか出さない
      const result = await api.excel.getRowDiff({ session, path: key.path });
      return result.ok ? { ok: true, value: { kind: 'excel-rows', rows: result.value } } : result;
    }
    if (key.kind === 'media') {
      // `diff.get` は打たない。画像・音声の差分はバイナリ（LFS ならポインタの差分）しか出さない
      this.#holdsMedia = true;
      const result = await api.diff.getMedia({ session, path: key.path, side: key.side });
      return result.ok ? { ok: true, value: { kind: 'media', media: result.value } } : result;
    }
    const result = await api.diff.get({ session, path: key.path, side: key.side });
    return result.ok ? { ok: true, value: { kind: 'text', diff: result.value } } : result;
  }

  /**
   * 差分ペインの中身を、選択と世代に合わせる（差分モード・Stash 保存モードが呼ぶ）。
   * ほかのモードでファイルを選んでも、ここは呼ばれない（見えていないもののために git を起動しない）。
   * 中身はファイルを読んで作るので、鍵の世代は「作業ツリーの世代」（status を取り直しても、アプリが書いても進む）。
   */
  syncContent(): Promise<void> {
    const key = this.#contentKey;
    // 画像・音声どうしの切り替えは main が前の読み取りを止める。それ以外へ移るときは、ここから止めさせる
    if (key?.kind !== 'media') this.releaseMedia();
    return this.content.ensure(key, String(this.#repo.revs.worktree));
  }

  /** main に画像・音声を頼んだままか（読み取り中か、表示中か）。 */
  #holdsMedia = false;

  /**
   * 画像・音声のプレビューを手放す（決定 37）。main は走っている読み取り（LFS のダウンロードを含む）を止め、
   * 一時ファイルを消す。ほかのファイル・ほかのモード・ほかのタブへ移るときに呼ぶ。
   * 手放すと URL が使えなくなるので、出しているものも捨てる（戻ってきたら取り直す）。
   */
  releaseMedia(): void {
    if (!this.#holdsMedia) return;
    this.#holdsMedia = false;
    this.content.clear();
    const session = this.#repo.id;
    if (session !== null) void this.#repo.shell.api.diff.releaseMedia({ session });
  }

  /**
   * 差分ペインに出ている中身が、選択中のファイル（とその見せ方）のものか。
   *
   * 偽のとき差分ペインは中身を出さずに「読み込み中…」にする。ほかのモードで別のファイルを選んでから戻ると、
   * 前のファイルの中身が残っている。それを 1 フレームでも見せると、見出しと本文が食い違う。
   */
  get diffIsCurrent(): boolean {
    return this.content.shows(this.#contentKey);
  }

  /** 出している中身（選択中のファイルのものであるときだけ）。 */
  get #shown(): DiffContent | null {
    return this.diffIsCurrent ? this.content.value : null;
  }

  get diff(): FileDiffDto | null {
    const shown = this.#shown;
    return shown?.kind === 'text' ? shown.diff : null;
  }

  get conflict(): ConflictFileDto | null {
    const shown = this.#shown;
    return shown?.kind === 'conflict' ? shown.conflict : null;
  }

  get excelRowDiff(): ExcelRowDiffDto | null {
    const shown = this.#shown;
    return shown?.kind === 'excel-rows' ? shown.rows : null;
  }

  get media(): MediaPreviewDto | null {
    const shown = this.#shown;
    return shown?.kind === 'media' ? shown.media : null;
  }

  /** 画像・音声を取れなかった理由。行の差分と違い「差分はありません」では意味が通らないので、分けて出す。 */
  get mediaError(): FtErrorDto | null {
    return this.#contentKey?.kind === 'media' ? this.diffError : null;
  }

  /** 選択中のファイルが未マージか（差分ペインの出し分け）。 */
  get selectedUnmerged(): boolean {
    return this.#contentKey?.kind === 'conflict';
  }

  get diffLoading(): boolean {
    return this.content.loading;
  }

  /**
   * 取得に失敗したときの理由。成功なら null。失敗を「差分なし」と同じ見え方にしない
   * （取れなかったことと、差分がゼロであることを区別する）。
   */
  get diffError(): FtErrorDto | null {
    return this.diffIsCurrent ? this.content.error : null;
  }

  /* ---------------------------------------------------------------- ステージ・破棄 */

  get #api() {
    return this.#repo.shell.api;
  }

  stage(target: OperationTargetDto): Promise<boolean> {
    const move = this.#selectionPastTarget(target, false);
    return this.#repo.operate(() => this.#api.worktree.stage({ session: this.#repo.sessionId, target }), {
      onSuccess: move,
    });
  }

  unstage(target: OperationTargetDto): Promise<boolean> {
    const move = this.#selectionPastTarget(target, true);
    return this.#repo.operate(() => this.#api.worktree.unstage({ session: this.#repo.sessionId, target }), {
      onSuccess: move,
    });
  }

  /**
   * ステージ／アンステージしたファイルは一覧から消えるので、その 1 行下（無ければ 1 行上）へ選択を移す。
   * 連続して処理するときに手が止まらないようにする。
   *
   * 移動先を決められるのは一覧が変わる**前**だけなので、ここで決めておき、実際に動かすのは操作が成功してから。
   * 先に動かすと、失敗したときにカーソルだけが進む。移動後の中身は、続けて走る読み直しが取る。
   * 全件操作（すべてステージ／すべて戻す）は移動先が無いので選択を解除する。
   *
   * @param staged 操作元がステージ済み側か。
   */
  #selectionPastTarget(target: OperationTargetDto, staged: boolean): () => void {
    const side: DiffSideDto = staged ? 'staged' : 'unstaged';
    const selected = this.selected;
    if (selected === null || selected.side !== side) return () => undefined;

    if (target.kind !== 'paths') return () => this.#clearSelection();

    const section = staged ? this.staged : this.changes;
    const next = nextSelectionAfterRemoval(section.entries, target.paths);
    return () => {
      if (next === null) {
        this.#clearSelection();
        return;
      }
      this.#path = next;
      this.#pickedSide = staged ? 'staged' : 'unstaged';
    };
  }

  /**
   * ファイル一覧の行をダブルクリックしたときの、ステージ⇄アンステージの切替。
   * Stash 保存モードの一覧（combined）はプレビューで、ステージの相手にならない（決定 31）。
   */
  async toggleStage(file: SelectedFile): Promise<void> {
    if (file.side === 'combined') return;
    const target: OperationTargetDto = { kind: 'paths', paths: [file.path] };
    if (file.side === 'staged') await this.unstage(target);
    else await this.stage(target);
  }

  /**
   * hunk / 行単位のステージ（対応表 #33）。確認不要。
   * 同じファイルを見ながら残りを処理できるよう、選択は動かさない。
   */
  async stageHunks(hunks: readonly HunkSelectionDto[]): Promise<void> {
    const path = this.selected?.path;
    if (path === undefined || hunks.length === 0) return;
    await this.#repo.operate(() =>
      this.#api.worktree.stageHunks({ session: this.#repo.sessionId, path, hunks: plainHunks(hunks) }),
    );
  }

  /** hunk / 行単位のアンステージ（対応表 #34）。 */
  async unstageHunks(hunks: readonly HunkSelectionDto[]): Promise<void> {
    const path = this.selected?.path;
    if (path === undefined || hunks.length === 0) return;
    await this.#repo.operate(() =>
      this.#api.worktree.unstageHunks({ session: this.#repo.sessionId, path, hunks: plainHunks(hunks) }),
    );
  }

  /** 破棄（対応表 #7 / #9）。不可逆なので main が確認を求める。 */
  async discard(target: OperationTargetDto): Promise<void> {
    await this.#repo.operate(() => this.#api.worktree.discard({ session: this.#repo.sessionId, target }));
  }

  async deleteUntracked(target: OperationTargetDto): Promise<void> {
    await this.#repo.operate(() => this.#api.worktree.deleteUntracked({ session: this.#repo.sessionId, target }));
  }

  /**
   * コンフリクト 1 件を採用する。git は動かない。
   *
   * 送るのは座標と採り方だけ。本文は main が読み直した側から作る（hunk のステージと同じ）。
   * 書き戻すと作業ツリーの世代が進むので、マーカーが 1 つ減った表示に読み直される。
   */
  async resolveConflict(section: ConflictSectionDto, choice: ConflictChoiceDto): Promise<void> {
    const path = this.selected?.path;
    if (path === undefined) return;
    await this.#repo.operate(() =>
      this.#api.diff.resolveConflict({
        session: this.#repo.sessionId,
        path,
        section: {
          index: section.index,
          startLine: section.startLine,
          endLine: section.endLine,
          ourCount: section.ourCount,
          theirCount: section.theirCount,
        },
        choice,
      }),
    );
  }

  /* ---------------------------------------------------------------- コミット欄 */

  commitMessage = $state('');
  amend = $state(false);
  /**
   * amend のチェックで流し込んだ HEAD のメッセージ（#50）。
   * チェックを外したとき、流し込んだまま手を付けていなければ欄を空に戻すための控え。
   */
  #amendPrefill: string | null = null;

  get canCommit(): boolean {
    if (this.#repo.shell.busy || this.#repo.id === null) return false;
    if (this.commitMessage.trim().length === 0) return false;
    return this.amend || (this.summary?.counts.staged ?? 0) > 0;
  }

  /** amend できるか。コミットが 1 つも無いリポジトリでは直前のコミットが無い。 */
  get canAmend(): boolean {
    return (this.summary?.head?.oid ?? null) !== null;
  }

  /** 「同時にプッシュ」を選べるか（amend 中・detached・リモート無しでは選べない）。 */
  get canPushWithCommit(): boolean {
    const refs = this.#repo.refs;
    return !this.amend && refs.currentBranch !== null && refs.remotes.length > 0;
  }

  /**
   * 「コミット&プッシュ」を押せるか。amend とは組み合わせない
   * （プッシュ済みを書き換えると非 fast-forward で必ず拒否される）。
   */
  get canCommitAndPush(): boolean {
    return this.canCommit && this.canPushWithCommit;
  }

  /** コミットボタンがプッシュまで行うか。チェックが入っていても選べない状況なら行わない。 */
  get commitPushes(): boolean {
    return this.#repo.shell.pushWithCommit && this.canPushWithCommit;
  }

  /** コミットボタン。「同時にプッシュ」が効いていればコミット&プッシュ（確認つき）。 */
  async submitCommit(): Promise<void> {
    if (this.commitPushes) await this.requestCommitAndPush();
    else await this.commit();
  }

  /**
   * コミット（対応表 #10 / #11）。成功したらコミット欄を空にする。
   * ブランチ一覧と履歴の読み直しは書かない（main が世代を進めるので、見せているものだけが読み直される）。
   *
   * @returns コミットできたら true（確認待ちで止まった・失敗したら false）。
   */
  commit(): Promise<boolean> {
    const message = this.commitMessage;
    const amend = this.amend;
    return this.#repo.operate(
      () => this.#api.worktree.commit({ session: this.#repo.sessionId, message, amend }),
      {
        onSuccess: () => {
          this.commitMessage = '';
          this.amend = false;
          this.#amendPrefill = null;
        },
      },
    );
  }

  /**
   * amend のチェックの切り替え。
   *
   * 入れたとき欄が空なら HEAD のメッセージ全文（#50）を流し込む。既に何か書いてあれば上書きしない
   * （書きかけを消さない）。外したとき、流し込んだまま手を付けていなければ空に戻す。
   */
  async setAmend(on: boolean): Promise<void> {
    this.amend = on;
    if (!on) {
      if (this.#amendPrefill !== null && this.commitMessage === this.#amendPrefill) this.commitMessage = '';
      this.#amendPrefill = null;
      return;
    }
    const session = this.#repo.id;
    if (session === null || this.commitMessage.trim().length > 0) return;
    const result = await this.#api.log.headMessage({ session });
    // 待っている間にチェック・欄が変わっていたら何もしない
    if (!this.amend || this.commitMessage.trim().length > 0) return;
    if (!this.#repo.shell.check(result, session) || result.value === null) return;
    this.commitMessage = result.value;
    this.#amendPrefill = result.value;
  }

  /** 「コミット&プッシュ」ボタン。設定により確認ダイアログを挟む。 */
  async requestCommitAndPush(): Promise<void> {
    if (!this.canCommitAndPush) return;
    if (this.#repo.shell.preferences?.confirmCommitAndPush ?? true) {
      this.#repo.shell.commitPushConfirmOpen = true;
      return;
    }
    await this.commitAndPush();
  }

  /** 確認ダイアログの「実行」。dontShowAgain ならアプリ全体の設定を切ってから実行する。 */
  async acceptCommitAndPush(dontShowAgain: boolean): Promise<void> {
    this.#repo.shell.commitPushConfirmOpen = false;
    if (dontShowAgain) await this.#repo.shell.setConfirmCommitAndPush(false);
    await this.commitAndPush();
  }

  cancelCommitAndPush(): void {
    this.#repo.shell.commitPushConfirmOpen = false;
  }

  /**
   * コミットしてからプッシュする。中身は既存の 2 操作を続けて呼ぶだけ（IPC も 2 回）。
   * コミットが失敗したらプッシュしない。行き先が決まらなければプッシュダイアログを開いて選ばせる
   * （コミットは済んでいる）。行き先の決め方は domain の `commitPushTarget`（プッシュダイアログと同じ規則）。
   */
  async commitAndPush(): Promise<void> {
    if (!this.canCommitAndPush) return;
    if (!(await this.commit())) return;

    // コミットの後の読み直しで、ブランチ一覧（上流）は新しくなっている
    const refs = this.#repo.refs;
    const target = commitPushTarget(refs.currentBranch, refs.branches, refs.remotes);
    if (target === null) {
      this.#repo.shell.openPushDialog();
      return;
    }
    await refs.push(target.remote, target.branch, target.setUpstream);
  }

  /* ---------------------------------------------------------------- OS との橋渡し（git は動かない） */

  /**
   * OS 既定のアプリでファイルを開く。リポジトリの状態は変わらないので、読み直しは起きない。
   * 実行されうる拡張子（脆弱性診断 §5）は main が確認を求めてくる。判定自体はここでは行わない。
   */
  async openFile(path: string): Promise<void> {
    await this.#repo.operate(() => this.#api.shell.openPath({ session: this.#repo.sessionId, path }), {
      // キャンセルする代わりに、実行せずエクスプローラで確認したい利用者のための代替行動
      secondary: { label: 'フォルダで表示', onClick: () => void this.showInFolder(path) },
    });
  }

  /** エクスプローラでそのファイルを選択した状態で開く。 */
  async showInFolder(path: string): Promise<void> {
    await this.#repo.operate(() => this.#api.shell.showInFolder({ session: this.#repo.sessionId, path }));
  }

  /** リポジトリを外部ターミナルで開く（決定 26）。どこを開くかは main が決める。 */
  async openTerminal(): Promise<void> {
    await this.#repo.operate(() => this.#api.shell.openTerminal({ session: this.#repo.sessionId }));
  }

  /**
   * 右クリックメニューの「ファイル名をコピー」「フルパスをコピー」。
   * path はリポジトリルート相対（git の表記）。git は起動しない。
   */
  async copyPath(path: string, form: 'name' | 'full'): Promise<void> {
    const root = this.#repo.session?.root ?? null;
    if (form === 'full' && root === null) return;
    const text = form === 'name' || root === null ? fileNameOf(path) : fullPathOf(root, path);
    if (!(await copyText(text))) {
      this.#repo.shell.report({ kind: 'internal', message: 'クリップボードにコピーできませんでした。' }, this.#repo.id);
    }
  }

  dispose(): void {
    this.#status.clear();
    this.content.clear();
  }
}

/**
 * hunk の指定を、IPC（structured clone）を通る素のオブジェクトへ組み直す。
 * 画面の状態（`$state` のプロキシ）から来た配列は、そのままでは通らない。
 */
function plainHunks(hunks: readonly HunkSelectionDto[]): HunkSelectionDto[] {
  return hunks.map((h) => ({
    index: h.index,
    header: h.header,
    lineCount: h.lineCount,
    lines: h.lines === null ? null : Array.from(h.lines),
  }));
}

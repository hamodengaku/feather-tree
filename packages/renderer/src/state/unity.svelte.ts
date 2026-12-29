import type {
  FtErrorDto,
  HunkSelectionDto,
  UnityAnimCurveDto,
  UnityAnimKeyDetailDto,
  UnityNodeDetailDto,
  UnityNodeDto,
  UnityViewDto,
} from '@feathertree/ipc';
import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import { Resource } from '../lib/resource.svelte.js';
import { loadUnityView } from '../lib/unityPages.js';
import { initialUnityExpansion } from '../lib/unityTree.js';
import type { RepoPort } from './ports.js';

interface ViewKey {
  readonly path: string;
  readonly staged: boolean;
  /** あれば作業ツリーではなく、そのコミットと親を比べる（決定 38。`staged` は見ない）。 */
  readonly commit?: { readonly oid: string; readonly origPath: string | null };
}

/** どのファイルを見せるか。作業ツリーの選択か、コミットの中の選択（決定 38）。 */
export interface UnitySource {
  readonly file: () => ViewKey | null;
  /** 中身の世代。進んだら取り直す。 */
  readonly stamp: () => string;
  /** いまこの画面が出ているか。 */
  readonly visible: () => boolean;
}

/** 作業ツリーの一覧で選んでいるファイル。一覧はステージ済み／変更の 2 つなので combined は来ない。 */
function worktreeSource(repo: RepoPort): UnitySource {
  return {
    file: () => {
      const file = repo.tree.selected;
      return file === null ? null : { path: file.path, staged: file.side === 'staged' };
    },
    stamp: () => String(repo.revs.worktree),
    visible: () => repo.shell.viewMode === 'unity',
  };
}

interface NodeKey extends ViewKey {
  readonly nodeId: string;
}

/** `.anim` の選んだキー（カーブとその中の添字）。 */
export interface AnimKeyRef {
  readonly curveId: string;
  readonly key: number;
}

interface KeyKey extends ViewKey, AnimKeyRef {}

/** ドープシートの横の縮尺（1 秒あたりの px）の範囲と既定。 */
export const ANIM_ZOOM_MIN = 40;
export const ANIM_ZOOM_MAX = 4000;
export const ANIM_ZOOM_DEFAULT = 240;

/**
 * Unity 差分モード（決定 32）。`.anim` はヒエラルキーの代わりにドープシート（2026-11-26 追記）。
 *
 * **モードが見えているときだけ取る。** ほかのモードでいる限り、Prefab の全文取得（対応表 #48）も diff も
 * 1 度も実行しない。ヒエラルキー全体（ビュー）と、選んだノードのプロパティ表は別々に取る
 * （全ノードの全行を 1 回で送ると、画面が数秒止まる）。
 */
export class UnityStore {
  readonly #repo: RepoPort;
  readonly #source: UnitySource;
  /** ヒエラルキー全体。鍵はファイルとステージ側、世代は作業ツリーの世代と索引の版。 */
  readonly #view: Resource<ViewKey, UnityViewDto>;
  /** 選択中のノードの表。 */
  readonly #node: Resource<NodeKey, UnityNodeDetailDto | null>;
  /** `.anim` の選択中のキーの表（決定 32 の 2026-11-26 追記）。 */
  readonly #key: Resource<KeyKey, UnityAnimKeyDetailDto | null>;

  selectedNode = $state<string | null>(null);
  /** `.anim` の選択中のキー。 */
  selectedKey = $state<AnimKeyRef | null>(null);
  /** `.anim` のドープシートで畳んでいるパス。**初期は空＝全部開く。** */
  readonly collapsedPaths = new SvelteSet<string>();
  /**
   * ドープシートの横の縮尺（1 秒あたりの px）。列幅と同じく、アプリを開いている間だけ覚える
   * （設定ファイルには書かない）。
   */
  animZoom = $state(ANIM_ZOOM_DEFAULT);
  /**
   * 展開中の GameObject（id の集合）。初期は「変更のある節までの経路」だけ。
   * SvelteSet なので中身を書き換えるだけで画面が追従する（作り直さない）。
   */
  readonly expanded = new SvelteSet<string>();
  /**
   * コンポーネントを見せている GameObject / PrefabInstance（id の集合）。
   * **初期は空＝コンポーネントはすべて畳む。** 名前をクリックしたものだけ開く。
   * 子の GameObject の開閉（expanded）とは別に持つ。
   */
  readonly componentsShown = new SvelteSet<string>();
  /** guid の索引を作っている最中か（要件 11）。 */
  scriptsIndexing = $state(false);
  /** 索引で名前を引けるようになった guid の数。null なら未実施。 */
  scriptsResolved = $state<number | null>(null);
  /** 索引を作り直した回数。ビューには名前が焼き付くので、世代の印に含める。 */
  #indexVersion = $state(0);
  /** 索引づくりの失敗。ビューの取得の失敗とは別に持つ。 */
  #indexError = $state<FtErrorDto | null>(null);
  /**
   * 未マージの GameObject 単位の解消で、利用者が選んだ側（単位の id → ours / theirs）。
   * **書き出した後の取り直しでも消さない**（同じファイルを見ている間は持ち続ける）。
   * 別のファイルへ移った・未マージでなくなったら捨てる。
   */
  readonly choices = new SvelteMap<string, 'ours' | 'theirs'>();
  #choicesPath: string | null = null;
  /**
   * 差分ペインの列幅（px）。3 列目（変更後／相手側）は残り全部。
   * アプリを開いている間だけ覚える（設定ファイルには書かない）。
   */
  keyColumnWidth = $state(180);
  oldColumnWidth = $state(220);

  constructor(repo: RepoPort, source: UnitySource = worktreeSource(repo)) {
    this.#repo = repo;
    this.#source = source;
    const { api } = repo.shell;
    this.#view = new Resource({
      fetch: (key, signal) => loadUnityView(api, { session: repo.sessionId, ...key }, signal),
    });
    this.#node = new Resource({
      fetch: (key) => api.unity.getNode({ session: repo.sessionId, ...key }),
    });
    this.#key = new Resource({
      fetch: (key) => api.unity.getKey({ session: repo.sessionId, ...key }),
    });
  }

  get #viewKey(): ViewKey | null {
    return this.#source.file();
  }

  /** 見せるファイルを選んでいるか。 */
  get hasFile(): boolean {
    return this.#viewKey !== null;
  }

  get #stamp(): string {
    return this.#source.stamp() + ':' + String(this.#indexVersion);
  }

  /** 出しているヒエラルキー（選択中のファイルのものであるときだけ）。 */
  get view(): UnityViewDto | null {
    return this.#view.shows(this.#viewKey) ? this.#view.value : null;
  }

  get loading(): boolean {
    return this.#view.loading;
  }

  get #nodeKey(): NodeKey | null {
    const file = this.view === null ? null : this.#viewKey;
    const nodeId = this.selectedNode;
    return file === null || nodeId === null ? null : { ...file, nodeId };
  }

  /** 選択中のノードの表。 */
  get node(): UnityNodeDetailDto | null {
    return this.#node.shows(this.#nodeKey) ? this.#node.value : null;
  }

  get nodeLoading(): boolean {
    return this.#node.loading;
  }

  get #keyKey(): KeyKey | null {
    const file = (this.view?.anim ?? null) === null ? null : this.#viewKey;
    const ref = this.selectedKey;
    return file === null || ref === null ? null : { ...file, curveId: ref.curveId, key: ref.key };
  }

  /** `.anim` の選択中のキーの表。 */
  get key(): UnityAnimKeyDetailDto | null {
    return this.#key.shows(this.#keyKey) ? this.#key.value : null;
  }

  get keyLoading(): boolean {
    return this.#key.loading;
  }

  get error(): FtErrorDto | null {
    return (
      this.#indexError ??
      (this.#view.shows(this.#viewKey) ? this.#view.error : null) ??
      this.#node.error ??
      this.#key.error
    );
  }

  /**
   * ビューを、選択と世代に合わせる（Unity モードが呼ぶ）。
   *
   * 新しいビューが届いたら、開閉と選択を整える。同じ未マージファイルの取り直し（書き出しの後など）は、
   * 開閉と選択をそのまま残す——選んでいる途中で木が畳まれ直すと、どこまで選んだか見失う。
   */
  async sync(): Promise<void> {
    if (this.#repo.id === null) return;
    const key = this.#viewKey;
    if (key === null) {
      this.clear();
      return;
    }
    const before = this.#view.value;
    await this.#view.ensure(key, this.#stamp);
    const after = this.view;
    if (after === null) return;
    if (after !== before) await this.#arrange(before, after);
    else if (after.anim !== null) await this.#key.ensure(this.#keyKey, this.#stamp);
    else await this.#node.ensure(this.#nodeKey, this.#stamp);
  }

  async #arrange(previous: UnityViewDto | null, view: UnityViewDto): Promise<void> {
    if (view.format === 'anim') {
      await this.#arrangeAnim(previous, view);
      return;
    }
    this.selectedKey = null;
    this.#keepChoices(view);
    const keptNode = this.selectedNode;
    const sameConflict =
      previous !== null && previous.path === view.path && previous.conflict !== null && view.conflict !== null;
    if (sameConflict && keptNode !== null && view.nodes.some((n) => n.id === keptNode)) {
      await this.#node.ensure(this.#nodeKey, this.#stamp);
      return;
    }

    this.componentsShown.clear();
    this.expanded.clear();
    for (const id of initialUnityExpansion(view.nodes)) this.expanded.add(id);
    // 最初に目がいくノード（最初の変更）を選んでおく。何も変わっていなければ先頭
    const first = view.nodes.find((n) => n.mark !== 'same') ?? view.nodes[0] ?? null;
    // 選んだのがコンポーネントなら、その持ち主のコンポーネントだけは開いておく
    // （表に出ている行がヒエラルキーのどこにも見えない、を避ける。他は畳んだまま）
    if (first !== null && first.kind === 'component' && first.parent >= 0) {
      const owner = view.nodes[first.parent];
      if (owner !== undefined) this.componentsShown.add(owner.id);
    }
    this.selectedNode = first?.id ?? null;
    await this.#node.ensure(this.#nodeKey, this.#stamp);
  }

  /**
   * `.anim` のビューが届いたとき。同じファイルの取り直し（ステージの直後など）なら、選んでいるキーと
   * 畳みをそのまま残す（そのキーがまだあれば）。別のファイルなら、最初の変わったキーを選び直す。
   */
  async #arrangeAnim(previous: UnityViewDto | null, view: UnityViewDto): Promise<void> {
    this.#keepChoices(view);
    this.selectedNode = null;
    const anim = view.anim;
    const samePath = previous !== null && previous.path === view.path && previous.anim !== null;
    const kept = this.selectedKey;
    const stillThere =
      kept !== null && anim !== null && (anim.curves.find((c) => c.id === kept.curveId)?.times.length ?? 0) > kept.key;
    if (!samePath) this.collapsedPaths.clear();
    if (!(samePath && stillThere)) this.selectedKey = anim === null ? null : firstChangedKey(anim.curves);
    await this.#key.ensure(this.#keyKey, this.#stamp);
  }

  /** ドープシートでキーを選ぶ。表はここで初めて取りに行く。 */
  async selectKey(curveId: string, key: number): Promise<void> {
    if (this.#repo.id === null || this.view?.anim == null) return;
    this.selectedKey = { curveId, key };
    await this.#key.ensure(this.#keyKey, this.#stamp);
  }

  /** ドープシートのパスの畳みを切り替える。選択は動かさない。 */
  togglePath(path: string): void {
    if (this.collapsedPaths.has(path)) this.collapsedPaths.delete(path);
    else this.collapsedPaths.add(path);
  }

  /** ドープシートの横の縮尺を変える（範囲に収める）。 */
  setAnimZoom(pxPerSecond: number): void {
    this.animZoom = Math.min(ANIM_ZOOM_MAX, Math.max(ANIM_ZOOM_MIN, Math.round(pxPerSecond)));
  }

  /** 選択を、新しいビューの単位に合わせて残す／捨てる。 */
  #keepChoices(view: UnityViewDto): void {
    const conflict = view.conflict;
    if (conflict === null || this.#choicesPath !== view.path) {
      this.choices.clear();
      this.#choicesPath = conflict === null ? null : view.path;
      return;
    }
    for (const unit of [...this.choices.keys()]) {
      if (!conflict.units.includes(unit)) this.choices.delete(unit);
    }
  }

  /** ヒエラルキーでノードを選ぶ。表はここで初めて取りに行く。 */
  async selectNode(nodeId: string): Promise<void> {
    if (this.#repo.id === null || this.view === null) return;
    this.selectedNode = nodeId;
    await this.#node.ensure(this.#nodeKey, this.#stamp);
  }

  /**
   * ヒエラルキーの行をクリックしたとき。
   *
   * GameObject / PrefabInstance なら**コンポーネントを開く**。既に選んでいる行をもう一度押したら
   * 畳む（開きっぱなしで縦に伸び続けないように）。コンポーネントの行は選ぶだけ。
   */
  async clickNode(nodeId: string, kind: UnityNodeDto['kind']): Promise<void> {
    if (kind !== 'component') {
      if (!this.componentsShown.has(nodeId)) this.componentsShown.add(nodeId);
      else if (this.selectedNode === nodeId) this.componentsShown.delete(nodeId);
    }
    await this.selectNode(nodeId);
  }

  /** コンポーネントの折り畳み（立方体の右の twisty）を切り替える。選択は動かさない。 */
  toggleComponents(nodeId: string): void {
    if (this.componentsShown.has(nodeId)) this.componentsShown.delete(nodeId);
    else this.componentsShown.add(nodeId);
  }

  /** GameObject の折り畳みを切り替える。 */
  toggleNode(nodeId: string): void {
    if (this.expanded.has(nodeId)) this.expanded.delete(nodeId);
    else this.expanded.add(nodeId);
  }

  /**
   * 「1 パラメータだけステージ」／「コンポーネントをステージ」。
   *
   * 座標は main が計算して DTO に載せてくれているので、ここは**既存の hunk のステージにそのまま流すだけ**。
   * 新しい口は増やさない（パッチ本体を renderer から送らない決定はそのまま保たれる）。
   * ビューの取り直しは書かない（index が動けば世代が進み、見ているビューが取り直される）。
   */
  async applySelection(selection: readonly HunkSelectionDto[] | null): Promise<void> {
    if (selection === null || selection.length === 0) return;
    const staged = this.view?.staged ?? false;
    await (staged ? this.#repo.tree.unstageHunks(selection) : this.#repo.tree.stageHunks(selection));
  }

  /**
   * guid からスクリプト名 / Prefab 名を引けるようにする（要件 11）。
   *
   * **利用者が押したときだけ走る。** 数千の `.meta` を読むので、ファイルを選ぶたびに自動で走らせてよい処理ではない。
   * 済んだら索引の版を進めるので、ビューが名前の入った状態に取り直される。
   */
  async indexScripts(): Promise<void> {
    const session = this.#repo.id;
    if (session === null || this.scriptsIndexing) return;
    this.scriptsIndexing = true;
    this.#indexError = null;
    try {
      const result = await this.#repo.shell.api.unity.indexScripts({ session });
      if (!result.ok) {
        this.#indexError = result.error;
        return;
      }
      this.scriptsResolved = result.value.resolved;
      this.#indexVersion += 1;
      if (this.#repo.active && this.#source.visible()) await this.sync();
    } finally {
      this.scriptsIndexing = false;
    }
  }

  /** ヒエラルキーの ours / theirs ボタン。同じ側をもう一度押したら選択を外す。 */
  chooseUnit(unit: string, side: 'ours' | 'theirs'): void {
    if (this.choices.get(unit) === side) this.choices.delete(unit);
    else this.choices.set(unit, side);
  }

  /**
   * 「適用」。選んだ側で組み立てた結果を作業ツリーへ書く（index には触れない）。
   * 手で編集した作業ツリーを上書きするときは main が確認を求めてくる。
   * 書くと作業ツリーの世代が進むので、ビューが作り直される。
   */
  async writeResolution(): Promise<void> {
    const view = this.view;
    const conflict = view?.conflict ?? null;
    if (view === null || conflict === null) return;
    const choices = [...this.choices].map(([unit, side]) => ({ unit, side }));
    await this.#repo.operate(() =>
      this.#repo.shell.api.unity.resolveConflict({
        session: this.#repo.sessionId,
        path: view.path,
        token: conflict.token,
        choices,
      }),
    );
  }

  /** 選んでいるファイルが無くなったとき。ビューと選択を畳む（開閉・採り方も捨てる）。 */
  clear(): void {
    this.#view.clear();
    this.#node.clear();
    this.#key.clear();
    this.selectedNode = null;
    this.selectedKey = null;
  }

  /** Unity モードを離れたときに持ち物を手放す（100MB のシーンを掴み続けない）。 */
  release(): void {
    this.choices.clear();
    this.#choicesPath = null;
    this.clear();
    this.#indexError = null;
    this.expanded.clear();
    this.componentsShown.clear();
    this.collapsedPaths.clear();
  }
}

/** 最初に目がいくキー（最初の変わったキー）。何も変わっていなければ先頭のカーブの先頭のキー。 */
function firstChangedKey(curves: readonly UnityAnimCurveDto[]): AnimKeyRef | null {
  for (const curve of curves) {
    for (let i = 0; i < curve.marks.length; i += 1) {
      if (curve.marks[i] !== 's') return { curveId: curve.id, key: i };
    }
  }
  const first = curves.find((c) => c.times.length > 0);
  return first === undefined ? null : { curveId: first.id, key: 0 };
}

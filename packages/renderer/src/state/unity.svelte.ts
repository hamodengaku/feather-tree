import type {
  FtErrorDto,
  HunkSelectionDto,
  UnityNodeDetailDto,
  UnityNodeDto,
  UnityViewDto,
} from '@feathertree/ipc';
import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import { Resource } from '../lib/resource.svelte.js';
import { initialUnityExpansion } from '../lib/unityTree.js';
import type { RepoPort } from './ports.js';

interface ViewKey {
  readonly path: string;
  readonly staged: boolean;
}

interface NodeKey extends ViewKey {
  readonly nodeId: string;
}

/**
 * Unity Prefab 差分モード（決定 32）。
 *
 * **モードが見えているときだけ取る。** ほかのモードでいる限り、Prefab の全文取得（対応表 #48）も diff も
 * 1 度も実行しない。ヒエラルキー全体（ビュー）と、選んだノードのプロパティ表は別々に取る
 * （全ノードの全行を 1 回で送ると、画面が数秒止まる）。
 */
export class UnityStore {
  readonly #repo: RepoPort;
  /** ヒエラルキー全体。鍵はファイルとステージ側、世代は作業ツリーの世代と索引の版。 */
  readonly #view: Resource<ViewKey, UnityViewDto>;
  /** 選択中のノードの表。 */
  readonly #node: Resource<NodeKey, UnityNodeDetailDto | null>;

  selectedNode = $state<string | null>(null);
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

  constructor(repo: RepoPort) {
    this.#repo = repo;
    const { api } = repo.shell;
    this.#view = new Resource({
      fetch: ({ path, staged }) => api.unity.getView({ session: repo.sessionId, path, staged }),
    });
    this.#node = new Resource({
      fetch: ({ path, staged, nodeId }) => api.unity.getNode({ session: repo.sessionId, path, staged, nodeId }),
    });
  }

  /** 選んでいるファイルの、Unity モードでの鍵。一覧はステージ済み／変更の 2 つなので combined は来ない。 */
  get #viewKey(): ViewKey | null {
    const file = this.#repo.tree.selected;
    return file === null ? null : { path: file.path, staged: file.side === 'staged' };
  }

  get #stamp(): string {
    return String(this.#repo.revs.worktree) + ':' + String(this.#indexVersion);
  }

  /** 出しているヒエラルキー（選択中のファイルのものであるときだけ）。 */
  get view(): UnityViewDto | null {
    return this.#view.shows(this.#viewKey) ? this.#view.value : null;
  }

  get loading(): boolean {
    return this.#view.loading;
  }

  get #nodeKey(): NodeKey | null {
    const view = this.view;
    const nodeId = this.selectedNode;
    return view === null || nodeId === null ? null : { path: view.path, staged: view.staged, nodeId };
  }

  /** 選択中のノードの表。 */
  get node(): UnityNodeDetailDto | null {
    return this.#node.shows(this.#nodeKey) ? this.#node.value : null;
  }

  get nodeLoading(): boolean {
    return this.#node.loading;
  }

  get error(): FtErrorDto | null {
    return this.#indexError ?? (this.#view.shows(this.#viewKey) ? this.#view.error : null) ?? this.#node.error;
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
    else await this.#node.ensure(this.#nodeKey, this.#stamp);
  }

  async #arrange(previous: UnityViewDto | null, view: UnityViewDto): Promise<void> {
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
      if (this.#repo.active && this.#repo.shell.viewMode === 'unity') await this.sync();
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
    this.selectedNode = null;
  }

  /** Unity モードを離れたときに持ち物を手放す（100MB のシーンを掴み続けない）。 */
  release(): void {
    this.choices.clear();
    this.#choicesPath = null;
    this.clear();
    this.#indexError = null;
    this.expanded.clear();
    this.componentsShown.clear();
  }
}

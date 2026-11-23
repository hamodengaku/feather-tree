import { validateStashMessage } from '@feathertree/domain';
import type { Result, StashEntryDto, StashRefDto, StashResultDto } from '@feathertree/ipc';
import { Resource } from '../lib/resource.svelte.js';
import { ChangeSet } from './changeSet.svelte.js';
import type { RepoPort } from './ports.js';

const EMPTY: readonly StashEntryDto[] = [];

/**
 * stash（決定 31。対応表 #27〜#31、#45、#46）。
 *
 * **一覧は、Stash 解放モードが見えているときだけ取る**（main は一覧を持たないので、読むたびに git が走る）。
 * stash を動かす操作の結果には取り直した一覧が載っているので、それはそのまま取り込む（もう 1 回打たない）。
 */
export class StashStore {
  readonly #repo: RepoPort;
  /** stash スタック（新しい順）。世代は `stashes`。 */
  readonly #list: Resource<'all', readonly StashEntryDto[]>;

  /** 選択中の stash の oid。番号は drop / pop でずれるので oid で持つ。 */
  selected = $state<string | null>(null);
  /** 選んだ stash の変更ファイルと、その中の 1 ファイルの diff。 */
  readonly detail: ChangeSet<StashRefDto>;
  /** Stash 保存モードのメッセージ欄。コミットメッセージとは別に持つ（用途が違う）。 */
  message = $state('');
  /** 次の `sync` で、世代が同じでも取り直す（「更新」を押したとき）。 */
  #forceReload = false;

  constructor(repo: RepoPort) {
    this.#repo = repo;
    const { api } = repo.shell;
    this.#list = new Resource({
      fetch: () => api.stash.list({ session: repo.sessionId }),
      onError: (error) => repo.shell.report(error, repo.id),
    });
    this.detail = new ChangeSet<StashRefDto>({
      keyOf: (stash) => stash.oid,
      files: (stash) => api.stash.files({ session: repo.sessionId, stash }),
      diff: (stash, path) => api.stash.diff({ session: repo.sessionId, stash, path }),
      onError: (error) => repo.shell.report(error, repo.id),
    });
  }

  get stashes(): readonly StashEntryDto[] {
    return this.#list.value ?? EMPTY;
  }

  /**
   * 一覧を一度でも取ったか。件数では代用できない——**stash が 0 件なのは普通の状態**なので、
   * 件数で判定すると解放モードを開くたびに git が走り直す。
   */
  get loaded(): boolean {
    return this.#list.shows('all');
  }

  get loading(): boolean {
    return this.#list.loading;
  }

  /** 選択中の stash。一覧から引き直すので、pop / drop で消えたら null になる。 */
  get selectedEntry(): StashEntryDto | null {
    if (this.selected === null) return null;
    return this.stashes.find((s) => s.oid === this.selected) ?? null;
  }

  /** 一覧を世代に合わせる（Stash 解放モードが呼ぶ）。 */
  async sync(): Promise<void> {
    if (this.#repo.id === null) return;
    const stamp = String(this.#repo.revs.stashes);
    if (this.#forceReload) {
      this.#forceReload = false;
      await this.#list.reload('all', stamp);
    } else {
      await this.#list.ensure('all', stamp);
    }
    this.#reconcileSelection();
  }

  /** 次に見せるときに取り直させる。 */
  invalidate(): void {
    this.#forceReload = true;
  }

  /** 一覧を取り直す（対応表 #28）。 */
  async reload(): Promise<void> {
    this.invalidate();
    await this.sync();
  }

  /**
   * 操作の結果に載っていた一覧を取り込む（取りに行かない）。
   * **選択していた stash が消えていたら選択も畳む**——pop / drop の後は、選んでいた 1 件がそもそも無くなる。
   */
  #adopt(result: StashResultDto): void {
    this.#list.adopt('all', [...result.stashes], String(result.revs.stashes));
    this.#reconcileSelection();
  }

  #reconcileSelection(): void {
    if (this.selected === null) return;
    if (this.stashes.some((s) => s.oid === this.selected)) return;
    this.selected = null;
    this.detail.clear();
  }

  /** stash を選ぶ。その変更ファイル一覧（#45）を 1 回だけ取る。 */
  async select(oid: string): Promise<void> {
    if (this.#repo.id === null || this.selected === oid) return;
    const entry = this.stashes.find((s) => s.oid === oid);
    if (entry === undefined) return;
    this.selected = oid;
    await this.detail.show({ index: entry.index, oid: entry.oid });
  }

  /**
   * stash に保存できるか。作業ツリーに変更（追跡済み・未追跡を問わない）がある＋メッセージが保存できる形。
   *
   * **0 件で押させないのはここが唯一の防壁。** 退避するものが無いと git は exit 0 のまま stash を作らないので、
   * 押させると「保存できた」ように見えて何も起きない。メッセージは main が保存の直前に使うのと同じ関数で見る。
   */
  get canSave(): boolean {
    if (this.#repo.shell.busy || this.#repo.id === null) return false;
    if (!validateStashMessage(this.message).ok) return false;
    return (this.#repo.tree.summary?.counts.total ?? 0) > 0;
  }

  /**
   * 対応表 #27: 追跡済みの変更と未追跡ファイルをすべて stash に保存する。
   * 失敗しても、main が status の世代を進めて知らせてくるので、画面は実際の状態に合う。
   */
  async save(): Promise<void> {
    if (!this.canSave) return;
    const message = this.message;
    await this.#operate(() => this.#repo.shell.api.stash.save({ session: this.#repo.sessionId, message }), () => {
      this.message = '';
    });
  }

  /**
   * 対応表 #29 / #30: stash をブランチへ展開する。確認不要。
   * `drop` が真なら pop（展開して消す）、偽なら apply（展開して残す）。
   * **戻ってくる変更は未ステージ扱い**（`--index` を付けないため。決定 31）。
   */
  async apply(stash: StashRefDto, drop: boolean): Promise<void> {
    await this.#operate(() => this.#repo.shell.api.stash.apply({ session: this.#repo.sessionId, stash: plain(stash), drop }));
  }

  /** 対応表 #31: stash を破棄。**不可逆なので確認が要る**（判定は main）。 */
  async drop(stash: StashRefDto): Promise<void> {
    await this.#operate(() => this.#repo.shell.api.stash.drop({ session: this.#repo.sessionId, stash: plain(stash) }));
  }

  /** stash を動かす操作。結果に載っている一覧を、読み直しの前に取り込む。 */
  #operate(call: () => Promise<Result<StashResultDto>>, onSuccess?: () => void): Promise<boolean> {
    return this.#repo.operate(call, {
      onSuccess: (result) => {
        onSuccess?.();
        this.#adopt(result);
      },
    });
  }

  dispose(): void {
    this.#list.clear();
    this.detail.clear();
  }
}

/** `$state` のプロキシを剥がす（プロキシは IPC の structured clone を通らない）。 */
function plain(stash: StashRefDto): StashRefDto {
  return { index: stash.index, oid: stash.oid };
}

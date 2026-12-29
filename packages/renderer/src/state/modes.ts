import type { LayoutDto } from '@feathertree/ipc';
import type { RepoPort } from './ports.js';

export type ViewMode = LayoutDto['viewMode'];

/**
 * モードの登録表（docs/08-refactor-plan.md 4.5）。**モードを足すのは、ここの 1 行と機能のフォルダ 1 つ。**
 *
 * 以前は、モードごとの違い（どの一覧を使うか・入るとき何をするか・離れるとき何を手放すか・何を取りに行くか）が
 * 状態層・`App.svelte`・縦帯に `viewMode === 'xxx'` の分岐として散っていた。違いはここに集める。
 */
export interface ModeDefinition {
  readonly id: ViewMode;
  /** 縦帯のボタンのツールチップ。 */
  readonly title: string;
  /**
   * ペイン領域の作り。
   *  - `worktree` … 作業ツリーペイン ｜ 右のペイン（差分 / Unity）。3 モードが同じ土台を使う（決定 31 / 32）
   *  - `stacked`  … 上下 2 分割（一覧 ／ 詳細）
   *  - `excel`    … ブランチペインの位置に Excel ファイル一覧、残り全部にグリッド（決定 33）
   */
  readonly frame: 'worktree' | 'stacked' | 'excel';
  /**
   * 作業ツリーの一覧の作り。選んだファイルの「どの一覧の行か」はここから決まる。
   *  - `two`      … ステージ済み ／ 変更 の 2 つ
   *  - `combined` … 1 パス 1 行（Stash 保存モード。跨がると「別々のものが退避される」と誤認させる）
   *  - `none`     … 作業ツリーの一覧を出さない
   */
  readonly lists: 'two' | 'combined' | 'none';
  /** 入るときに一緒に書くレイアウト（Unity モードはブランチペインを畳む。決定 32）。 */
  readonly enterLayout?: Partial<LayoutDto>;
  /**
   * そのモードが出している中身を、必要なら取りに行く。世代が進んだとき・選択が変わったとき・モードに入ったとき・
   * タブを切り替えたときに呼ばれる。**見えていないもののために git を起動しない**ので、ほかのモードの中身は取らない。
   */
  sync(repo: RepoPort): Promise<void>;
  /** そのモードを離れるときに、抱えている重いものを手放す。 */
  leave?(repo: RepoPort): void;
  /**
   * main が抱えているものを手放す合図が要るか（Unity のビュー・Excel の比較）。
   * `usesExcelComparison` は、差分モードが Excel の行単位の比較にも同じ比較を使うため（決定 33）。
   */
  readonly holds?: 'unity';
  readonly usesExcelComparison?: boolean;
}

export const MODES: readonly ModeDefinition[] = [
  {
    id: 'diff',
    title: '差分モード（作業ツリーの変更を見る）',
    frame: 'worktree',
    lists: 'two',
    usesExcelComparison: true,
    sync: (repo) => repo.tree.syncContent(),
    leave: (repo) => repo.tree.releaseMedia(),
  },
  {
    id: 'log',
    title: 'コミットログモード（履歴とコミットの詳細を見る）',
    frame: 'stacked',
    lists: 'none',
    sync: (repo) => repo.log.sync(),
    // Unity / Excel として見ていたもの（決定 38）。main の側もここで手放す
    leave: (repo) => repo.log.release(),
  },
  {
    id: 'stash',
    title: 'Stash 保存モード（変更と未追跡ファイルをすべて退避する）',
    frame: 'worktree',
    lists: 'combined',
    sync: (repo) => repo.tree.syncContent(),
    leave: (repo) => repo.tree.releaseMedia(),
  },
  {
    id: 'stash-list',
    title: 'Stash 解放モード（退避した差分を見る・ブランチに展開する）',
    frame: 'stacked',
    lists: 'none',
    sync: (repo) => repo.stash.sync(),
  },
  {
    id: 'unity',
    title: 'Unity 差分モード（Prefab / シーンをコンポーネント単位で、アニメーションをキー単位で見る）',
    frame: 'worktree',
    lists: 'two',
    enterLayout: { branchPaneCollapsed: true },
    holds: 'unity',
    sync: (repo) => repo.unity.sync(),
    leave: (repo) => repo.unity.release(),
  },
  {
    id: 'excel',
    title: 'Excel 差分モード（HEAD と作業ツリーのブックを左右に並べて見る）',
    frame: 'excel',
    lists: 'none',
    usesExcelComparison: true,
    sync: (repo) => repo.excel.sync(),
    leave: (repo) => repo.excel.release(),
  },
];

const BY_ID = new Map(MODES.map((mode) => [mode.id, mode]));

export function modeOf(id: ViewMode): ModeDefinition {
  const found = BY_ID.get(id);
  if (found === undefined) throw new Error('知らないモード: ' + id);
  return found;
}

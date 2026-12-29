<script lang="ts">
  import { shell } from './state/index.js';
  import BranchPane from './panes/BranchPane.svelte';
  import WorkingTreePane from './panes/WorkingTreePane.svelte';
  import DiffPane from './panes/DiffPane.svelte';
  import UnityPane from './panes/UnityPane.svelte';
  import ExcelPane from './panes/ExcelPane.svelte';
  import ExcelFileListPane from './panes/ExcelFileListPane.svelte';
  import CommitLogPane from './panes/CommitLogPane.svelte';
  import CommitDetailPane from './panes/CommitDetailPane.svelte';
  import StashListPane from './panes/StashListPane.svelte';
  import StashDetailPane from './panes/StashDetailPane.svelte';
  import ConfirmDialog from './components/ConfirmDialog.svelte';
  import CommandLogPanel from './components/CommandLogPanel.svelte';
  import SplitPane from './components/SplitPane.svelte';
  import { PaneSize, layoutSize } from './lib/paneSize.svelte.js';
  import AppIcon from './components/AppIcon.svelte';
  import ActivityBar from './components/ActivityBar.svelte';
  import TabBar from './components/TabBar.svelte';
  import Toolbar from './components/Toolbar.svelte';
  import OptionsDialog from './components/OptionsDialog.svelte';
  import CreateBranchDialog from './components/CreateBranchDialog.svelte';
  import PushDialog from './components/PushDialog.svelte';
  import CommitPushConfirmDialog from './components/CommitPushConfirmDialog.svelte';
  import FocusRefreshDialog from './components/FocusRefreshDialog.svelte';
  import MottoDialog from './components/MottoDialog.svelte';
  import OpenRepositoryMenu from './components/OpenRepositoryMenu.svelte';
  import CloneDialog from './components/CloneDialog.svelte';
  import CloneConfirmDialog from './components/CloneConfirmDialog.svelte';

  void shell.initialize();

  const gitMissing = $derived(shell.environment !== null && shell.environment.gitPath === null);

  /**
   * ペイン領域の作り（決定 27 / 31 / 32 / 33）。モードごとの作りはモードの登録表（state/modes.ts）の `frame`:
   *   worktree … 差分 / Stash 保存 / Unity。左右 2 分割。**作業ツリーペインは同じ実体を使う**
   *               （替わるのは第 3 トラック＝差分ペイン ↔ Unity ペインだけ）
   *   stacked  … コミットログ / Stash 解放。上下 2 分割（一覧 / 詳細）。列の作りは同じなので gridColumns は 1 つで足りる
   *   excel    … ブランチペインの位置に Excel ファイル一覧、残り全部に Excel ペイン（決定 33）。
   *               作業ツリーペインは出さない（読むだけのビューア）。**ブランチペインも描画しない**
   *               （展開の状態などは状態層が持っているので、破棄しても失われない）
   *
   * **ブランチペインは Excel 差分モード以外で共通**で、左に居続ける（幅も折り畳み状態も同じ設定）。
   *
   * 列の定義（gridColumns）より前に置いてあるのは、そちらが参照するため。
   */
  const frame = $derived(shell.mode.frame);
  const viewMode = $derived(shell.viewMode);
  const excelListCollapsed = $derived(shell.layout?.excelFileListCollapsed ?? false);
  const excelListSize = layoutSize(shell, 'excelFileListWidth');
  const excelListWidth = $derived(excelListSize.value);

  // ---------------------------------------------------------------- center/diff の比率レイアウト

  let panesWidth = $state(0);
  const leftSize = layoutSize(shell, 'branchPaneWidth');

  const leftCollapsed = $derived(shell.layout?.branchPaneCollapsed ?? false);
  /**
   * 折り畳み時はブランチペインごと出さない（幅ゼロ）。
   * 畳んだペインを呼び戻す口は縦帯（ActivityBar）が常に持っているので、
   * ここに帯を残す必要が無い。
   */
  const leftWidth = $derived(leftCollapsed ? 0 : leftSize.value);
  /** 折り畳み時はブランチ/中央の分割線ごと出さないので、その分の 6px も無い。 */
  const leftSplitterWidth = $derived(leftCollapsed ? 0 : 6);

  const ratio = $derived(shell.layout?.centerRatio ?? 0.5);
  /** center + diff の合計トラック幅（左ペイン・その分割線・center/diff の分割線を除く）。 */
  const availableCD = $derived(Math.max(1, panesWidth - leftWidth - leftSplitterWidth - 6));

  /**
   * 作業ツリーペインの幅。**寸法の表のキーではなく比率で持つ**（ウィンドウの伸縮に連動させるため）。
   * ドラッグ中だけ px で見せ、離したら合計幅で割った比率を保存する。
   * 範囲は「作業ツリー 160px 以上・差分 200px 以上」（下の grid の minmax と揃える）。
   */
  const centerSize = new PaneSize({
    read: () => Math.round(ratio * availableCD),
    save: (px) => void shell.setCenterRatio(px / availableCD),
    min: () => 160,
    max: () => Math.max(160, availableCD - 200),
    axis: 'x',
  });

  /**
   * ペイン領域の列。**全モードで 1 つの grid**。
   *
   * 左側（ブランチペイン + 分割線）の扱いは Excel 差分モード以外で同じで、右側だけが替わる。
   * 上下に割るモード（コミットログ / Stash 解放）の右側は 1 トラック
   * （中を上下に割るのは .log-split / .stash-split の仕事）。
   * Excel 差分モードではブランチペインを描画しないので、左側の列も無い。
   *
   * 差分モードの右側は、通常時は fr 単位で比率だけを指定し、ウィンドウ伸縮に応じた
   * ブラウザ側の再配分に任せる（center/diff がブランチペイン幅を保ったまま連動して伸縮し、
   * diff は minmax で消えない）。ドラッグ中だけ px 値に切り替え、
   * 分割線（SplitPane）の col-resize の感触を保つ。
   */
  const gridColumns = $derived.by(() => {
    if (frame === 'excel') {
      return excelListCollapsed ? 'minmax(0, 1fr)' : `${String(excelListWidth)}px 6px minmax(0, 1fr)`;
    }
    const right =
      frame === 'stacked'
        ? 'minmax(0, 1fr)'
        : centerSize.dragging
          ? `${centerSize.value}px 6px minmax(200px, 1fr)`
          : `minmax(160px, ${ratio}fr) 6px minmax(200px, ${1 - ratio}fr)`;
    return leftCollapsed ? right : `${leftWidth}px 6px ${right}`;
  });

  // 既存ユーザーの移行: centerWidth（レガシー px）を、実測幅から比率へ一度だけ変換する。
  // 変換の瞬間は同じ px 値から計算するため見た目のジャンプは起きない。
  $effect(() => {
    const layout = shell.layout;
    if (layout === null || layout.centerRatio !== null) return;
    if (panesWidth === 0) return;
    void shell.setCenterRatio(layout.centerWidth / availableCD);
  });

  // ---------------------------------------------------------------- コミットログモードの上下分割

  const detailSize = layoutSize(shell, 'logDetailHeight');
  const logRows = $derived(`minmax(80px, 1fr) 6px ${String(detailSize.value)}px`);

  // ---------------------------------------------------------------- Stash 解放モードの上下分割

  /**
   * コミットログモードと同じ形だが、**高さは別に持つ**（決定 31）。
   * 読むものの量が違うので、片方で決めた高さがもう片方へ伝染すると
   * モードを行き来するたびに直すことになる。
   */
  const stashDetailSize = layoutSize(shell, 'stashDetailHeight');
  const stashRows = $derived(`minmax(80px, 1fr) 6px ${String(stashDetailSize.value)}px`);
</script>

<div class="shell">
  <!--
    アプリヘッダ（決定 24）。上が「タブ段」、下が「ツールバー段」。
    タブ段はウィンドウのドラッグ領域を兼ねる（中の対話要素の no-drag は TabBar.svelte の注記）。
  -->
  <header class="app-header">
    <TabBar />
    <Toolbar />
  </header>

  <!--
    アプリヘッダより下は、左に縦帯（常設）、右に本体。
    警告帯・実行ログパネルも本体側に入れる（縦帯はそれらより下まで通す）。
  -->
  <div class="body">
    <ActivityBar optionsOpen={shell.optionsOpen} onopenoptions={() => shell.openOptions()} />

    <div class="body-main">
      {#if shell.environment?.warning != null}
        <div class="banner">{shell.environment.warning}</div>
      {/if}

      {#if gitMissing}
        <div class="center">
          <div class="notice">
            <h1>git が見つかりません</h1>
            <p>FeatherTree は Git for Windows の git.exe を利用します。</p>
            <p class="mono">https://git-scm.com/download/win</p>
            <p>導入後にアプリを再起動するか、設定で git.exe のパスを指定してください。</p>
          </div>
        </div>
      {:else if shell.sessions.length === 0}
        <div class="center">
          <div class="notice">
            <AppIcon size={64} />
            <h1>FeatherTree</h1>
            <!-- 「巨人の肩の上に乗る矮人」。git とこのアプリが何の上に立っているかの銘 -->
            <button class="motto" lang="la" title="出典を見る" onclick={() => shell.openMotto()}>
              nani gigantum humeris insidentes
            </button>
            <button aria-haspopup="menu" onclick={(e) => shell.showOpenRepositoryMenuBelow(e.currentTarget)}>リポジトリを開く</button>
          </div>
        </div>
      {:else}
        <!--
          ペイン領域（決定 27 / 31 / 33）。**全モードで 1 つの grid**。

          ブランチペインをモード分岐の外に出してあるのは、Excel 差分モード以外では
          **同じインスタンスを生かし続ける**ため（切り替えのたびに破棄・再生成するとスクロール位置が飛ぶ）。
          展開の状態・「現在ブランチへの経路をシード済みか」の記録は状態層が持っているので、
          Excel 差分モードで破棄しても失われない（lib/branchTree.ts の planCurrentBranchSeed の注記）。
        -->
        <main class="panes" style:grid-template-columns={gridColumns} bind:clientWidth={panesWidth}>
          {#if frame !== 'excel' && !leftCollapsed}
            <BranchPane />
            <SplitPane size={leftSize} />
          {/if}

          {#if frame === 'stacked'}
            {#if viewMode === 'log'}
              <!--
                右は上＝グラフ付きコミットリスト／下＝選択コミットの詳細の上下 2 分割。
                下の分割線は「下端パネルの上端」にあるので、上へ引くと大きくなる（invert）。
              -->
              <div class="log-split" style:grid-template-rows={logRows}>
                <CommitLogPane />
                <SplitPane size={detailSize} invert />
                <CommitDetailPane />
              </div>
            {:else}
              <!-- Stash 解放モード（決定 31）。上＝ stash 一覧／下＝選んだ stash の中身。 -->
              <div class="stash-split" style:grid-template-rows={stashRows}>
                <StashListPane />
                <SplitPane size={stashDetailSize} invert />
                <StashDetailPane />
              </div>
            {/if}
          {:else if frame === 'excel'}
            <!-- Excel 差分モード（決定 33）。一覧は縦帯の折り畳みボタンで畳める -->
            {#if !excelListCollapsed}
              <ExcelFileListPane />
              <SplitPane size={excelListSize} />
            {/if}
            <ExcelPane ex={shell.repo.excel} />
          {:else}
            <!--
              差分モード・Stash 保存モード・Unity モードは**同じ土台**（決定 31 / 32）。
              ここで作業ツリーペインを分岐させないのが要で、
              替わるのは「下端の箱」（Stash）と「第 3 トラック」（Unity）だけ。
              両枝に書くと切り替えのたびに破棄・再生成され、選択もスクロールも飛ぶ。
            -->
            <WorkingTreePane />
            <SplitPane size={centerSize} />
            {#if viewMode === 'unity'}
              <UnityPane unity={shell.repo.unity} />
            {:else}
              <DiffPane />
            {/if}
          {/if}
        </main>
      {/if}

      <!--
        失敗の表示先は「実行ログ」パネルの「エラー」タブ（決定 26 の 2026-09-19 改定）。
        画面下端のエラー帯はここにあったが廃止した——1 件しか持てず、
        手で閉じるまで消えないので、原因が解消した後も「今も壊れている」ように見えていた。
      -->
      {#if shell.showCommandLog}
        <CommandLogPanel />
      {/if}
    </div>
  </div>
</div>

<!--
  オーバーレイ（position: fixed のもの）は必ずここ、shell の外に置く。
  ペインの内側に置くと、DOM 上で後ろに来るペインが上に描画され、
  背後のペインがクリックやマウスオーバーを拾ってしまう。
  前後関係は tokens.css の --app-layer-* だけで決まる（この並び順には依存しない）。
-->
<ConfirmDialog />
<CreateBranchDialog />
<PushDialog />
<CommitPushConfirmDialog />
<CloneDialog />
<CloneConfirmDialog />
<OpenRepositoryMenu />
<OptionsDialog open={shell.optionsOpen} onclose={() => shell.closeOptions()} />
<MottoDialog open={shell.mottoOpen} onclose={() => shell.closeMotto()} />
<FocusRefreshDialog />

<style>
  .shell {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
  }

  .app-header {
    flex: 0 0 auto;
  }

  .body {
    flex: 1 1 auto;
    display: flex;
    min-height: 0;
  }

  .body-main {
    flex: 1 1 auto;
    display: flex;
    flex-direction: column;
    /* グリッド/フレックスの子は既定で min-content 未満に縮まない。
       これが無いと中身の広いペインがウィンドウ幅を押し広げる。 */
    min-width: 0;
    min-height: 0;
  }

  .banner {
    padding: 5px 10px;
    background: var(--app-bg-raised);
    border-bottom: 1px solid var(--app-border-subtle);
    color: var(--app-text-conflict);
    font-size: var(--app-font-size-mono);
  }

  .panes {
    flex: 1 1 auto;
    display: grid;
    min-height: 0;
  }

  /*
   * 上下に割るモードの右側（コミットログ / Stash 解放）。ブランチペインの隣に座る
   * グリッドアイテムで、中を上下に割る（決定 27 / 31）。
   * min-* を 0 にしないと中身がトラックを押し広げる。
   *
   * 2 つを 1 つのセレクタにまとめず並べてあるのは、**高さの設定が別**だから
   * （見た目の規則が同じことと、状態を共有することは別）。
   */
  .log-split,
  .stash-split {
    display: grid;
    min-width: 0;
    min-height: 0;
  }

  .center {
    flex: 1 1 auto;
    display: grid;
    place-items: center;
  }

  .notice {
    text-align: center;
    max-width: 460px;
  }

  .notice h1 {
    margin: 0 0 12px;
    font-size: 20px;
  }

  .notice p {
    margin: 6px 0;
    color: var(--app-text-secondary);
  }

  .notice .mono {
    font-family: var(--app-font-mono);
    color: var(--app-accent);
  }

  /*
   * ラテン語の銘。操作の説明ではないので、本文より一段引いた見た目にする。
   * 押せる（出典が出る）のでボタンにしてあるが、base.css のボタン装飾は全部外して
   * ただの文にする。押せることはホバーでだけ伝える。
   */
  .notice .motto {
    display: block;
    margin: 6px auto;
    padding: 2px 4px;
    background: none;
    border: none;
    border-radius: 0;
    color: var(--app-text-muted);
    font-style: italic;
    letter-spacing: 0.02em;
  }

  .notice .motto:hover {
    color: var(--app-text-secondary);
    background: none;
  }

  .notice .motto:focus-visible {
    outline: 1px solid var(--app-accent);
    outline-offset: 0;
  }
</style>

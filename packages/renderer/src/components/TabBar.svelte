<script lang="ts">
  /*
   * タブ段（決定 24）。アプリヘッダの上の段で、旧 OS ウィンドウ枠の位置に座り、ウィンドウのドラッグ領域を兼ねる。
   * 中の対話要素には必ず -webkit-app-region: no-drag を付けること
   * （付け忘れると押下が OS のウィンドウ移動に吸われ、クリックも DnD も効かなくなる）。
   */
  import { shell } from '../state/index.js';
  import { branchLeaf, truncateSubject } from '../lib/tabLabel.js';
  import AppIcon from './AppIcon.svelte';
  import { fade } from 'svelte/transition';

  /** 読み込み帯の出入りの所要時間。Svelte の transition は CSS 変数を取れないのでここに置く。 */
  const BAND_FADE_MS = 160;

  /** いま見せているタブの状態。タブが無いときも null にならない（空の状態）。 */
  const repo = $derived(shell.repo);

  // ---------------------------------------------------------------- タブのドラッグ並び替え

  let draggingId = $state<string | null>(null);

  function handleTabDragStart(id: string, event: DragEvent): void {
    draggingId = id;
    event.dataTransfer?.setData('text/plain', id);
    if (event.dataTransfer !== null) event.dataTransfer.effectAllowed = 'move';
  }

  function handleTabDragOver(overId: string, event: DragEvent): void {
    event.preventDefault();
    if (draggingId === null || draggingId === overId) return;
    const ids = shell.sessions.map((s) => s.id);
    const from = ids.indexOf(draggingId);
    const to = ids.indexOf(overId);
    if (from === -1 || to === -1) return;
    ids.splice(from, 1);
    ids.splice(to, 0, draggingId);
    shell.reorderTabs(ids);
  }

  function handleTabDragEnd(): void {
    draggingId = null;
    void shell.commitTabOrder();
  }

  // ---------------------------------------------------------------- タブのラベル（決定 24）

  /**
   * タブに現在情報（ブランチ名と HEAD の件名）を出すか。
   *
   * **出せるのはアクティブなタブだけ。** 非アクティブなタブの状態を知るには git を走らせる
   * ことになり、「起動時に全リポジトリの状態を先読みしない（アクティブなタブのみ）」に反する
   * （docs/00-decisions.md「やらないこと」）。
   */
  const tabInfo = $derived(shell.preferences?.tabShowCurrentInfo ?? true);

  /** タブの丸に出すブランチ名（スラッシュの最終セグメントだけ）。 */
  const tabBranch = $derived.by(() => {
    const head = repo.tree.summary?.head ?? null;
    if (head === null) return null;
    if (head.detached) return 'detached';
    return head.branch === null ? null : branchLeaf(head.branch);
  });

  /** タブに出す件名。10 文字で打ち切る（全文は title で読める）。 */
  const tabSubject = $derived(
    repo.refs.headSubject === null ? null : truncateSubject(repo.refs.headSubject),
  );

  /** タブの title（ツールチップ）。省略した情報はすべてここで読めるようにする。 */
  function tabTitle(root: string): string {
    const head = repo.tree.summary?.head ?? null;
    if (!tabInfo || head === null) return root;
    const lines = [root];
    if (head.detached) lines.push('detached HEAD');
    else if (head.branch !== null) lines.push(head.branch);
    const subject = repo.refs.headSubject;
    if (subject !== null) lines.push(subject);
    return lines.join('\n');
  }
</script>

<div class="tabbar">
  <AppIcon />
  <div class="tabs" role="tablist">
    {#each shell.sessions as session (session.id)}
      <div
        class="tab"
        class:active={session.id === shell.activeId}
        class:dragging={session.id === draggingId}
        role="presentation"
        draggable="true"
        ondragstart={(e) => handleTabDragStart(session.id, e)}
        ondragover={(e) => handleTabDragOver(session.id, e)}
        ondragend={handleTabDragEnd}
      >
        <!--
          読み込み帯（決定 26。発動条件は lib/tabActivity.ts）。
          背景に敷くのでタブの幅を変えない。出ていない間は要素ごと無い（待機時に動くものを残さない）。
        -->
        {#if shell.isUpdating(session.id)}
          <span class="tab-band" aria-hidden="true" transition:fade={{ duration: BAND_FADE_MS }}></span>
        {/if}
        <button
          class="tab-label"
          role="tab"
          aria-selected={session.id === shell.activeId}
          aria-busy={shell.isUpdating(session.id)}
          title={session.id === shell.activeId ? tabTitle(session.root) : session.root}
          onclick={() => void shell.activate(session.id)}
        >
          <span class="tab-repo">{session.displayName}</span>
          <!--
            現在情報はアクティブなタブだけ（他のタブの状態は手元に無い）。
            ブランチ名の丸はコミットログペインの名札（CommitRow の .ref）と同じ見え方。
          -->
          {#if tabInfo && session.id === shell.activeId}
            {#if tabBranch !== null}
              <span class="tab-branch">{tabBranch}</span>
            {/if}
            {#if tabSubject !== null}
              <span class="tab-subject">{tabSubject}</span>
            {/if}
          {/if}
        </button>
        <button class="tab-close" title="閉じる" onclick={() => void shell.closeTab(session.id)}>×</button>
      </div>
    {/each}
    <button class="tab-add" title="リポジトリを開く" aria-haspopup="menu" onclick={(e) => shell.showOpenRepositoryMenuBelow(e.currentTarget)}>＋</button>
  </div>

  <!--
    残り幅を埋めるだけの帯。ここを掴んでウィンドウを動かし、ダブルクリックで最大化する。
    右端のキャプション領域（OS が描く ─ □ ×）の分は .tabbar の padding-right で空けている。
  -->
  <div class="drag-spacer"></div>
</div>

<style>
  /*
   * タブ段。決定 24 でここが旧 OS ウィンドウ枠の位置になった。
   *
   * 右端は OS が ─ □ × を描く領域なので、その幅だけ空けておく。
   * env(titlebar-area-width) はウィンドウ幅から OS のボタン分を引いた値で、
   * 最大化・復元・DPI 変更のたびに OS 側が入れ直してくれる。
   * env() が無い環境ではトークンの見込み幅に落とす。
   */
  .tabbar {
    display: flex;
    align-items: flex-end;
    height: var(--app-metric-tabbar-height);
    /*
     * macOS は逆で、左上に信号機ボタンが出る。env(titlebar-area-x) がその幅になるので左を空け、
     * 右は「全幅 − 左の空き − 使える幅」にする。Windows では x が 0 なので従来と同じ値になる。
     */
    padding-left: env(titlebar-area-x, 0px);
    padding-right: calc(
      100vw - env(titlebar-area-x, 0px) -
        env(titlebar-area-width, calc(100vw - var(--app-metric-caption-reserve)))
    );
    background: var(--app-bg-raised);
    -webkit-app-region: drag;
  }

  .drag-spacer {
    flex: 1 1 auto;
    align-self: stretch;
    min-width: 0;
  }

  .tabs {
    display: flex;
    align-items: flex-end;
    gap: 2px;
    overflow-x: auto;
    /* 縦スクロールバーが出ると行が潰れる。横だけ許す。 */
    overflow-y: hidden;
    min-width: 0;
    height: 100%;
    -webkit-app-region: no-drag;
  }

  /* タブ列の横スクロールバーはタブ段の高さを食うので出さない（ホイールで送る）。 */
  .tabs::-webkit-scrollbar {
    height: 0;
  }

  /*
   * アクティブタブだけ下のツールバー段と同じ面にして、地続きに見せる。
   * 下辺の角は丸めない（丸めるとツールバー段との間に切れ目が見える）。
   */
  .tab {
    /* 読み込み帯（.tab-band）の絶対配置の基準 */
    position: relative;
    display: flex;
    align-items: center;
    height: calc(var(--app-metric-tabbar-height) - 4px);
    border: 1px solid transparent;
    border-bottom: none;
    border-radius: var(--app-metric-radius) var(--app-metric-radius) 0 0;
    -webkit-app-region: no-drag;
  }

  .tab:hover:not(.active) {
    background: var(--app-bg-hover);
  }

  .tab.active {
    height: var(--app-metric-tabbar-height);
    background: var(--app-bg-surface);
    border-color: var(--app-border-subtle);
  }

  .tab.dragging {
    opacity: 0.5;
  }

  .tab-label,
  .tab-close,
  .tab-add {
    background: none;
    border: none;
    padding: 3px 8px;
    white-space: nowrap;
    -webkit-app-region: no-drag;
  }

  /*
   * タブのラベル（決定 24）。「リポジトリ名 + ブランチ名の丸 + HEAD の件名」。
   * 幅の上限は設けない（タブ段が横スクロールする）。長い名前はツールチップではなく
   * スラッシュの最終セグメントだけを出すことで抑える。
   */
  .tab-label {
    display: flex;
    align-items: center;
    gap: 6px;
    cursor: grab;
  }

  .tab-repo {
    flex: 0 0 auto;
  }

  /*
   * 読み込み帯（決定 26）。「このタブに出ている内容は古く、まもなく変わる」の印。
   *
   * 背景に敷くのでタブの幅を変えない（印を差し込むと右側のタブが全部ずれ、× の押し間違いを招く）。
   * 進捗率は分からないので全幅の不定形にする。一部だけ塗ると「そこで止まっている」と読まれる。
   *
   * 地の薄い色（::before）と流れる明るい帯（::after）を分けてあるのは、
   * 動きを抑える設定で帯だけを止め、地を明滅させるため。
   * 要素そのものには opacity を書かない（Svelte の fade が同じ opacity を直接書き換える）。
   *
   * 動かすのは transform と opacity だけ。background-position のアニメーションは
   * 毎フレームの再ペイントになるので使わないこと。
   */
  .tab-band {
    position: absolute;
    inset: 0;
    border-radius: inherit;
    overflow: hidden;
    pointer-events: none;
  }

  .tab-band::before {
    content: '';
    position: absolute;
    inset: 0;
    background: color-mix(in srgb, var(--app-accent) 11%, transparent);
  }

  .tab-band::after {
    content: '';
    position: absolute;
    top: 0;
    bottom: 0;
    left: 0;
    width: 45%;
    background: linear-gradient(
      90deg,
      transparent,
      color-mix(in srgb, var(--app-accent) 30%, transparent),
      transparent
    );
    transform: translateX(-100%);
    animation: tab-band-sweep 1.8s ease-in-out infinite;
  }

  @keyframes tab-band-sweep {
    to {
      transform: translateX(230%);
    }
  }

  /* 動きを抑える設定では流さない。止まっていないことは地の明滅で示す。 */
  @media (prefers-reduced-motion: reduce) {
    .tab-band::after {
      animation: none;
      opacity: 0;
    }

    .tab-band::before {
      animation: tab-band-pulse 1.6s ease-in-out infinite;
    }
  }

  @keyframes tab-band-pulse {
    50% {
      opacity: 0.35;
    }
  }

  /* 帯（絶対配置）より手前に描く。位置指定の無い要素は、絶対配置の兄弟より奥に描かれるため。 */
  .tab-label,
  .tab-close {
    position: relative;
  }

  /*
   * ブランチ名の丸。コミットログペインの名札（CommitRow.svelte の .ref）と同じ見え方にする。
   * 共通コンポーネントにしていないのは、あちらが 3 種類（ローカル / リモート / HEAD）の
   * 出し分けと行の高さに合わせた寸法を持っており、こちらは 1 種類・タブ段の高さ
   * （34px）に収まる寸法しか要らないため。どちらかの見た目を変えるときは両方直す。
   */
  .tab-branch {
    flex: 0 0 auto;
    padding: 0 6px;
    background: var(--app-accent);
    border-radius: var(--app-metric-radius-pill);
    color: var(--app-bg-surface);
    font-size: var(--app-font-size-mono);
    font-weight: 700;
    line-height: 15px;
  }

  /* 件名は本文より引いた色にする。タブの主役はリポジトリ名とブランチ名。 */
  .tab-subject {
    flex: 0 0 auto;
    color: var(--app-text-muted);
    font-size: var(--app-font-size-mono);
  }

  .tab-close {
    padding: 3px 6px;
    color: var(--app-text-muted);
  }

  .tab-add {
    flex: 0 0 auto;
    align-self: center;
  }
</style>

<script lang="ts">
  /*
   * コミットログモードの下半分（決定 27）。選択中コミットの詳細。
   *
   * タブ 2 枚:
   *   コミット情報 — メタ情報（ハッシュ・作者・コミッター・日時・親）と本文、変更ファイル名の一覧
   *   変更       — 左に変更ファイルのリスト、右にその diff（#36）。Unity / Excel のファイルは専用の画面でも見られる（決定 38）
   *
   * どちらのタブも、開いただけでは git を増やさない。
   * ファイル一覧（#21）はコミットを選んだ時点で 1 回取ってあり、diff は行を選んだときだけ取る。
   */
  import { shell } from '../state/index.js';
  import { layoutSize } from '../lib/paneSize.svelte.js';
  import { formatDateTimeWithSeconds } from '../lib/format.js';
  import { changeLabel, changeStatusClass } from '../lib/changeFile.js';
  import FileContextMenu from '../components/FileContextMenu.svelte';
  import ChangeSetPane from '../components/ChangeSetPane.svelte';
  import ViewerSwitch from '../components/ViewerSwitch.svelte';
  import ExcelPane from './ExcelPane.svelte';
  import UnityPane from './UnityPane.svelte';

  const repo = $derived(shell.repo);
  /** 選んだコミットの変更ファイルと diff（state/changeSet.svelte.ts。stash の詳細と同じ形）。 */
  const detail = $derived(repo.log.detail);

  /** 選んだファイルの見せ方（state/commitViewer.svelte.ts）。 */
  const viewer = $derived(repo.log.viewer);

  const commit = $derived(repo.log.commits.find((c) => c.oid === repo.log.selectedCommit) ?? null);
  const isMerge = $derived((commit?.parents.length ?? 0) > 1);

  /**
   * マージコミットでファイル一覧が空になるのは git の既定（`show` は -m / --cc なしで
   * 複数親の diff を出さない）。エラーではないので、そうと分かる文言を出す。
   * docs/02-git-command-map.md の #21 / #36 の注記。
   */
  const mergeEmpty = $derived(isMerge && detail.files.length === 0 && !detail.filesLoading);
  const MERGE_EMPTY_TEXT = 'マージコミットのため変更ファイルはありません（git の既定）。';

  const fileSize = layoutSize(shell, 'commitFileListWidth');

  /** コミットの日時（ローカル時刻の YYYY-MM-DD HH:MM:SS。読めなければ受け取った文字列のまま）。 */
  const dateText = formatDateTimeWithSeconds;

  /** 右クリックしたファイル。メニューはコピー 2 種だけ（コミット時点のファイルは作業ツリーに無いこともあるので、開く系は出さない）。 */
  let contextMenu = $state<{ x: number; y: number; path: string } | null>(null);

  function openMenu(event: MouseEvent, path: string): void {
    event.preventDefault();
    contextMenu = { x: event.clientX, y: event.clientY, path };
  }
</script>

{#snippet viewerSwitch()}
  {#if viewer.kind !== null}
    <ViewerSwitch
      kind={viewer.kind}
      plain={viewer.mode === 'plain'}
      onchange={(plain) => void repo.log.setPlain(plain)}
    />
  {/if}
{/snippet}

{#snippet viewerPane()}
  {#if viewer.mode === 'unity'}
    <UnityPane unity={viewer.unity} />
  {:else}
    <ExcelPane ex={viewer.excel} />
  {/if}
{/snippet}

<div class="pane commit-detail-pane">
  <div class="tabs" role="tablist">
    <button
      role="tab"
      class:active={repo.log.detailTab === 'info'}
      aria-selected={repo.log.detailTab === 'info'}
      onclick={() => (repo.log.detailTab = 'info')}
    >
      コミット情報
    </button>
    <button
      role="tab"
      class:active={repo.log.detailTab === 'changes'}
      aria-selected={repo.log.detailTab === 'changes'}
      onclick={() => (repo.log.detailTab = 'changes')}
    >
      変更
    </button>
    {#if commit !== null}
      <span class="tab-meta">{commit.shortOid}</span>
    {/if}
  </div>

  {#if commit === null}
    <p class="empty">コミットを選択すると詳細を表示します。</p>
  {:else if repo.log.detailTab === 'info'}
    <div class="info">
      <h3>{commit.subject}</h3>
      {#if commit.body.length > 0}
        <pre class="body-text">{commit.body}</pre>
      {/if}

      <dl class="meta">
        <dt>ハッシュ</dt>
        <dd class="mono">{commit.oid}</dd>
        <dt>作者</dt>
        <dd>{commit.authorName} &lt;{commit.authorEmail}&gt; ・ {dateText(commit.authoredAt)}</dd>
        <!--
          コミッターは作者と食い違うことがある（rebase / cherry-pick / 代理コミット）。
          同じときは 1 行に潰さず常に出す。「同じであること」自体が読み取りたい情報なので。
        -->
        <dt>コミッター</dt>
        <dd>
          {commit.committerName} &lt;{commit.committerEmail}&gt; ・ {dateText(commit.committedAt)}
        </dd>
        <dt>親</dt>
        <dd class="mono">
          {#if commit.parents.length === 0}
            なし（ルートコミット）
          {:else}
            {commit.parents.map((p) => p.slice(0, 7)).join('  ')}
            {#if isMerge}<span class="note">（マージコミット）</span>{/if}
          {/if}
        </dd>
      </dl>

      <h4>
        変更ファイル
        {#if detail.files.length > 0}<span class="count">{detail.files.length} 件</span>{/if}
      </h4>
      {#if detail.filesLoading}
        <p class="empty">読み込み中…</p>
      {:else if mergeEmpty}
        <p class="empty">{MERGE_EMPTY_TEXT}</p>
      {:else if detail.files.length === 0}
        <p class="empty">変更ファイルはありません。</p>
      {:else}
        <ul class="files">
          {#each detail.files as file (file.path)}
            <li oncontextmenu={(event) => openMenu(event, file.path)}>
              <span class="status {changeStatusClass(file.status)}">{file.status}</span>
              <span class="path">{changeLabel(file)}</span>
            </li>
          {/each}
        </ul>
      {/if}
    </div>
  {:else}
    <!-- 「変更」タブ。左＝ファイルリスト、右＝その diff（stash の詳細と同じ部品） -->
    <ChangeSetPane
      files={detail.files}
      filesLoading={detail.filesLoading}
      filesEmptyText={mergeEmpty ? MERGE_EMPTY_TEXT : undefined}
      listLabel="変更ファイル"
      selectedPath={detail.selectedPath}
      onselect={(path) => void repo.log.selectFile(path)}
      oncontextmenu={openMenu}
      diff={detail.diff}
      diffLoading={detail.diffLoading}
      size={fileSize}
      scrollSlot={'commit:' + (shell.activeId ?? '')}
      subjectKey={repo.log.selectedCommit ?? ''}
      toolbar={viewerSwitch}
      viewer={viewer.mode === 'plain' ? undefined : viewerPane}
    />
  {/if}
</div>

{#if contextMenu !== null}
  {@const menu = contextMenu}
  <FileContextMenu
    x={menu.x}
    y={menu.y}
    onclose={() => (contextMenu = null)}
    actions={[
      { label: 'ファイル名をコピー', onclick: () => void repo.tree.copyPath(menu.path, 'name') },
      { label: 'フルパスをコピー', onclick: () => void repo.tree.copyPath(menu.path, 'full') },
    ]}
  />
{/if}

<style>
  .pane {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    height: 100%;
    overflow: hidden;
  }

  .tabs {
    display: flex;
    align-items: center;
    gap: 2px;
    flex: 0 0 auto;
    padding: 4px 8px 0;
    background: var(--app-bg-surface);
    border-bottom: 1px solid var(--app-border-subtle);
  }

  /*
    アプリヘッダのタブ段と同じ考え方で、選択中のタブだけ下の面と地続きに見せる。
    ただしこちらはウィンドウのドラッグ領域ではないので no-drag は要らない。
  */
  .tabs button {
    background: none;
    border: 1px solid transparent;
    border-bottom: none;
    border-radius: var(--app-metric-radius) var(--app-metric-radius) 0 0;
    padding: 3px 12px;
    color: var(--app-text-secondary);
  }

  .tabs button:hover:not(.active) {
    background: var(--app-bg-hover);
  }

  .tabs button.active {
    background: var(--app-bg-app);
    border-color: var(--app-border-subtle);
    color: var(--app-text-primary);
    font-weight: 600;
  }

  .tab-meta {
    margin-left: auto;
    color: var(--app-text-muted);
    font-family: var(--app-font-mono);
    font-size: var(--app-font-size-mono);
  }

  .empty {
    margin: 16px;
    color: var(--app-text-muted);
  }

  .info {
    flex: 1 1 auto;
    min-height: 0;
    overflow: auto;
    padding: 10px 12px;
  }

  .info h3 {
    margin: 0 0 8px;
    font-size: var(--app-font-size-ui);
    font-weight: 600;
  }

  .info h4 {
    margin: 14px 0 6px;
    font-size: var(--app-font-size-ui);
    font-weight: 600;
    border-top: 1px solid var(--app-border-subtle);
    padding-top: 10px;
  }

  .count {
    margin-left: 6px;
    color: var(--app-text-muted);
    font-weight: 400;
    font-size: var(--app-font-size-mono);
  }

  /* コミット本文。git のメッセージは整形済みなので改行と空白をそのまま出す。 */
  .body-text {
    margin: 0 0 10px;
    padding: 8px 10px;
    background: var(--app-bg-raised);
    border-radius: var(--app-metric-radius);
    color: var(--app-text-secondary);
    font-family: var(--app-font-mono);
    font-size: var(--app-font-size-mono);
    white-space: pre-wrap;
    word-break: break-word;
  }

  /* ラベルと値の 2 列。ラベル幅を固定して値の左端を揃える。 */
  .meta {
    display: grid;
    grid-template-columns: 88px 1fr;
    gap: 2px var(--app-metric-gap);
    margin: 0;
  }

  .meta dt {
    color: var(--app-text-muted);
    font-size: var(--app-font-size-mono);
  }

  .meta dd {
    margin: 0;
    min-width: 0;
    color: var(--app-text-secondary);
    word-break: break-all;
  }

  .meta .mono {
    font-family: var(--app-font-mono);
    font-size: var(--app-font-size-mono);
  }

  .note {
    color: var(--app-text-muted);
  }

  .files {
    margin: 0;
    padding: 0;
    list-style: none;
  }

  /* 「変更」タブの一覧（components/ChangeSetPane.svelte の行）と同じ高さ・余白にそろえてある */
  .files li {
    display: flex;
    align-items: center;
    gap: var(--app-metric-gap);
    height: var(--app-metric-row-height);
    padding: 0 8px;
    white-space: nowrap;
  }

  .status {
    flex: 0 0 auto;
    width: 34px;
    font-family: var(--app-font-mono);
    font-size: var(--app-font-size-mono);
  }

  .status.added {
    color: var(--app-text-added);
  }

  .status.removed {
    color: var(--app-text-removed);
  }

  .status.modified {
    color: var(--app-text-modified);
  }

  .status.moved {
    color: var(--app-text-untracked);
  }

  .path {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
</style>

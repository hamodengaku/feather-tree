<script lang="ts">
  import type { DiffSideDto, FileEntryDto } from '@feathertree/ipc';
  import { app } from '../lib/appState.svelte.js';
  import VirtualFileList from '../components/VirtualFileList.svelte';
  import FileContextMenu from '../components/FileContextMenu.svelte';
  import PaneSplitter from '../components/PaneSplitter.svelte';
  import StashSaveBox from '../components/StashSaveBox.svelte';
  import { EMPTY_SELECTION, nextSelection, type SelectionState } from '../lib/selection.js';

  /**
   * このペインは**差分モードと Stash 保存モードで共用**する（決定 31）。
   * ファイル一覧は同じものを使う（モードで分岐して別のペインを描くと、切り替えるたびに
   * 選択とスクロールが飛ぶ）。
   *
   * Stash 保存モードでは一覧が**退避されるものを確かめる読み取り専用のプレビュー**になり、
   * ステージ／アンステージ／破棄の口（見出しのボタン・ダブルクリック・右クリックの該当項目）を
   * 出さない（2026-11-01 改訂）。保存は一覧のすべてを退避するので、ステージしても結果は変わらず、
   * 展開すると未ステージで戻る——押せる口を残すと「ステージ状態も保存される」と読まれる。
   *
   * さらに**1 つのファイルを 2 つの一覧に跨がらせない**。ステージ済みかつ未ステージの変更もある
   * ファイル（`MM`）が上下に出ると「別々のものが退避される」と誤認させるので、このモードでは
   * 上段（ステージ済み）を空にしてグレーにし、下段に 1 パス 1 行の一覧（`all`）を出す。
   * 選んだ行の差分も HEAD → 作業ツリーの 1 本（`combined`。#52）になる。
   */
  const stashMode = $derived(app.viewMode === 'stash');

  const stagedCount = $derived(app.summary?.counts.staged ?? 0);
  /** 下段に出す一覧。Stash 保存モードでは 1 パス 1 行（'all'）。 */
  const lower = $derived(stashMode ? app.all : app.changes);
  const lowerGroup = $derived(stashMode ? ('all' as const) : ('changes' as const));
  const lowerSide = $derived<DiffSideDto>(stashMode ? 'combined' : 'unstaged');
  const lowerTotal = $derived(lower.total);

  let liveStagedHeight = $state<number | null>(null);
  const stagedHeight = $derived(liveStagedHeight ?? app.settings?.stagedHeight ?? 180);

  function commitStagedHeight(next: number): void {
    liveStagedHeight = null;
    void app.setStagedHeight(next);
  }

  /** ドラッグの上限。変更側に最低 40px は残す。 */
  let groupsHeight = $state(0);
  const maxStagedHeight = $derived(Math.max(80, groupsHeight - 40));

  let stagedSelection = $state<SelectionState>(EMPTY_SELECTION);
  let lowerSelection = $state<SelectionState>(EMPTY_SELECTION);
  let contextMenu = $state<{ x: number; y: number; side: DiffSideDto; entry: FileEntryDto } | null>(null);

  // 一覧の内容が変わったら、消えたパスを指している複数選択を残さないようにリセットする。
  $effect(() => {
    void app.staged.total;
    stagedSelection = EMPTY_SELECTION;
  });
  $effect(() => {
    // 下段の一覧そのものが入れ替わった（モードを切り替えた）ときも同じ
    void lowerGroup;
    void lower.total;
    lowerSelection = EMPTY_SELECTION;
  });

  function handleSelect(entry: FileEntryDto, event: MouseEvent | KeyboardEvent, index: number, side: DiffSideDto): void {
    const click = {
      index,
      path: entry.path,
      ctrlKey: event.ctrlKey || event.metaKey,
      shiftKey: event.shiftKey,
    };
    const upper = side === 'staged';
    const entries = upper ? app.staged.entries : lower.entries;
    const next = nextSelection(upper ? stagedSelection : lowerSelection, click, entries);
    if (upper) stagedSelection = next;
    else lowerSelection = next;
    if (!click.ctrlKey && !click.shiftKey) void app.select({ path: entry.path, side });
  }

  /**
   * ディスクにファイルの実体があるか。削除済みでは「ファイルを開く」を押させない。
   * 削除は staged 側なら 'D.'、未ステージなら '.D' として出る。
   */
  function existsOnDisk(entry: FileEntryDto): boolean {
    return entry.worktree !== 'D' && entry.staged !== 'D';
  }

  function handleContextMenu(entry: FileEntryDto, event: MouseEvent, index: number, side: DiffSideDto): void {
    const upper = side === 'staged';
    const current = upper ? stagedSelection : lowerSelection;
    if (!current.selected.has(entry.path)) {
      const replaced: SelectionState = { selected: new Set([entry.path]), anchorIndex: index };
      if (upper) stagedSelection = replaced;
      else lowerSelection = replaced;
    }
    contextMenu = { x: event.clientX, y: event.clientY, side, entry };
  }
</script>

<div class="pane">
  <div class="groups" style:grid-template-rows="{stagedHeight}px 6px 1fr" bind:clientHeight={groupsHeight}>
    <!--
      セーブモードでは上段を**空にしてグレーにする**（枠は残す。分割の高さを保ち、
      モードを行き来しても下段の位置が跳ねないようにするため）。中身を出すと、
      下段の 1 パス 1 行の一覧と同じファイルが上下に跨がって見える。
    -->
    <section class="group" class:inactive={stashMode}>
      <header>
        <h2>
          ステージ済み
          {#if !stashMode}<span class="count">{stagedCount}</span>{/if}
        </h2>
        {#if !stashMode}
          <div class="actions">
            <button disabled={app.busy || stagedCount === 0} onclick={() => void app.unstage({ kind: 'filtered', filter: { group: 'staged' } })}>
              すべて戻す
            </button>
          </div>
        {/if}
      </header>
      {#if stashMode}
        <div class="inactive-body"></div>
      {:else}
        <VirtualFileList
          group="staged"
          entries={app.staged.entries}
          total={app.staged.total}
          selectedPath={app.selected?.side === 'staged' ? app.selected.path : null}
          multiSelectedPaths={stagedSelection.selected}
          onselect={(entry, event, index) => handleSelect(entry, event, index, 'staged')}
          ondblclick={(entry) => void app.toggleStage({ path: entry.path, side: 'staged' })}
          oncontextmenu={(entry, event, index) => handleContextMenu(entry, event, index, 'staged')}
          onneedpage={(offset) => void app.loadMore('staged', offset)}
        />
      {/if}
    </section>

    <PaneSplitter
      axis="y"
      value={stagedHeight}
      min={80}
      max={maxStagedHeight}
      onchange={(h) => (liveStagedHeight = h)}
      oncommit={commitStagedHeight}
    />

    <section class="group">
      <header>
        <!--
          セーブモードでは見出しを変えて色を替える（決定 31）。
          同じ場所の一覧が「コミットの材料」ではなく「退避されるもの」であることを、
          下端の箱まで視線を落とさなくても分かるようにするため。
        -->
        <h2 class:stash={stashMode}>
          {stashMode ? '退避される変更' : '変更'} <span class="count">{lowerTotal}</span>
        </h2>
        <!--
          ステージの口も破壊的な 2 つも、セーブモードでは出さない（決定 31）。
          破壊的な 2 つは git に残らない操作で、退避の直前に並べる口ではない。
          必要なら差分モードへ戻れば同じ一覧・同じ選択のまま押せる。
        -->
        {#if !stashMode}
          <div class="actions">
            <button
              disabled={app.busy || lowerTotal === 0}
              onclick={() => void app.stage({ kind: 'filtered', filter: { group: 'changes' } })}
            >
              すべてステージ
            </button>
            <button
              class="danger"
              disabled={app.busy || lowerTotal === 0}
              title="作業ツリーの変更だけを捨てます。ステージ済みの内容は残ります。"
              onclick={() => void app.discard({ kind: 'filtered', filter: { group: 'unstaged' } })}
            >
              未ステージの変更をすべて破棄
            </button>
            <button
              class="danger"
              disabled={app.busy || (app.summary?.counts.untracked ?? 0) === 0}
              onclick={() => void app.deleteUntracked({ kind: 'filtered', filter: { group: 'untracked' } })}
            >
              未追跡をすべて削除
            </button>
          </div>
        {/if}
      </header>
      <!-- 一覧が入れ替わるのでスクロール位置も持ち越さない（key で作り直す） -->
      {#key lowerGroup}
        <VirtualFileList
          group={lowerGroup}
          entries={lower.entries}
          total={lower.total}
          selectedPath={app.selected?.side === lowerSide ? app.selected.path : null}
          multiSelectedPaths={lowerSelection.selected}
          onselect={(entry, event, index) => handleSelect(entry, event, index, lowerSide)}
          ondblclick={(entry) => void app.toggleStage({ path: entry.path, side: lowerSide })}
          oncontextmenu={(entry, event, index) => handleContextMenu(entry, event, index, lowerSide)}
          onneedpage={(offset) => void app.loadMore(lowerGroup, offset)}
        />
      {/key}
    </section>
  </div>

  {#if stashMode}
    <StashSaveBox />
  {:else}
    <section class="commit">
      <textarea
        bind:value={app.commitMessage}
        placeholder="コミットメッセージ"
        rows="4"
        spellcheck="false"
      ></textarea>
      <div class="commit-actions">
        <!--
          中身は git commit --amend。メッセージの付け直しに加えて、**いまステージ済みの変更も
          直前のコミットに入る**。ラベルと title でそれを言う（名前を「リネーム」にすると
          ステージ済みが混ざる挙動を隠してしまう）。
        -->
        <label title="直前のコミットを作り直します。メッセージを変えられ、いまステージ済みの変更も直前のコミットに含まれます。">
          <input
            type="checkbox"
            checked={app.amend}
            disabled={!app.canAmend}
            onchange={(e) => void app.setAmend(e.currentTarget.checked)}
          />
          直前のコミットをやり直す
        </label>
        <div class="commit-buttons">
          <!-- 保存しない（起動し直すとオフ）。理由は appState.pushWithCommit -->
          <label
            title={app.amend
              ? 'やり直し（amend）とは組み合わせられません'
              : app.canPushWithCommit
                ? 'コミットの後、続けて上流へプッシュします'
                : 'ブランチ上にいて、リモートがあるときだけ選べます'}
          >
            <input type="checkbox" bind:checked={app.pushWithCommit} disabled={!app.canPushWithCommit} />
            同時にプッシュ
          </label>
          <button disabled={!app.canCommit} onclick={() => void app.submitCommit()}>
            {app.commitPushes ? 'コミット&プッシュ' : 'コミット'}
          </button>
        </div>
      </div>
    </section>
  {/if}
</div>

{#if contextMenu !== null}
  {@const menu = contextMenu}
  <FileContextMenu
    x={menu.x}
    y={menu.y}
    onclose={() => (contextMenu = null)}
    actions={[
      // ステージ・破棄の項目はセーブモードの一覧（combined）では出さない（プレビューに徹する。決定 31）
      ...(menu.side === 'combined'
        ? []
        : menu.side === 'staged'
        ? [
            {
              label: 'アンステージ',
              onclick: () => void app.unstage({ kind: 'paths', paths: [...stagedSelection.selected] }),
            },
          ]
        : [
            {
              label: 'ステージ',
              onclick: () => void app.stage({ kind: 'paths', paths: [...lowerSelection.selected] }),
            },
            {
              label: '未ステージの変更を破棄',
              danger: true,
              onclick: () => void app.discard({ kind: 'paths', paths: [...lowerSelection.selected] }),
            },
          ]),
      // 開く系は選択ではなく、右クリックした 1 件が対象
      {
        label: 'ファイルを開く',
        disabled: !existsOnDisk(menu.entry),
        onclick: () => void app.openFile(menu.entry.path),
      },
      {
        label: 'フォルダを開く',
        onclick: () => void app.showInFolder(menu.entry.path),
      },
      {
        label: 'ファイル名をコピー',
        onclick: () => void app.copyPath(menu.entry.path, 'name'),
      },
      {
        label: 'フルパスをコピー',
        onclick: () => void app.copyPath(menu.entry.path, 'full'),
      },
    ]}
  />
{/if}

<style>
  .pane {
    display: flex;
    flex-direction: column;
    min-height: 0;
    /* main.panes のグリッドアイテムそのもの。min-width の既定は auto（= min-content 幅）で、
       それをヘッダの nowrap なボタン群が押し上げる。0 にしないとファイル名の行が
       差分ペインの上にはみ出して描画される。 */
    min-width: 0;
    height: 100%;
    border-right: 1px solid var(--app-border-subtle);
    overflow: hidden;
  }

  .groups {
    display: grid;
    flex: 1 1 auto;
    min-height: 0;
    min-width: 0;
  }

  .group {
    display: flex;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
    overflow: hidden;
    border-bottom: 1px solid var(--app-border-subtle);
  }

  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--app-metric-gap);
    min-width: 0;
    padding: 6px 8px;
    background: var(--app-bg-surface);
    border-bottom: 1px solid var(--app-border-subtle);
    /* 狭めたときにボタンを縦書きへ折り返させず、見出しを縮めて端から隠す。 */
    overflow: hidden;
  }

  h2 {
    margin: 0;
    font-size: var(--app-font-size-ui);
    font-weight: 600;
    color: var(--app-text-secondary);
    white-space: nowrap;
    /* ペインを狭めたとき、操作ボタンより先に見出しから縮ませる。 */
    overflow: hidden;
    text-overflow: ellipsis;
  }

  /*
   * Stash 保存モードの上段（ステージ済み）。枠だけ残して中身を空にし、使わないことを色で示す。
   * 操作の口は出していないが、念のためポインタも受けない。
   */
  .group.inactive {
    pointer-events: none;
  }

  .group.inactive h2 {
    color: var(--app-text-muted);
  }

  .inactive-body {
    flex: 1 1 auto;
    background: var(--app-bg-surface);
  }

  /*
   * Stash 保存モードの見出し（決定 31）。アクセント色は縦帯で選択中のモードを
   * 示している色と同じなので、「いまどのモードにいるか」が 2 箇所で一致する。
   * 太さは変えない（幅が動くと一覧の行がずれて見える）。
   */
  h2.stash {
    color: var(--app-accent);
  }

  .count {
    color: var(--app-text-muted);
    font-family: var(--app-font-mono);
    font-size: var(--app-font-size-mono);
  }

  .actions {
    display: flex;
    flex: 0 0 auto;
    gap: 4px;
  }

  .actions button {
    flex: 0 0 auto;
    font-size: var(--app-font-size-mono);
    padding: 2px 8px;
    white-space: nowrap;
  }

  .commit {
    display: flex;
    flex: 0 0 auto;
    flex-direction: column;
    gap: 6px;
    padding: 8px;
    background: var(--app-bg-surface);
  }

  .commit textarea {
    resize: vertical;
    min-height: 60px;
  }

  .commit-actions {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }

  .commit-actions label {
    display: flex;
    align-items: center;
    gap: 5px;
    color: var(--app-text-secondary);
  }

  .commit-buttons {
    display: flex;
    align-items: center;
    gap: var(--app-metric-gap);
  }

  .commit-buttons label {
    display: flex;
    align-items: center;
    gap: 5px;
    color: var(--app-text-secondary);
  }
</style>

<script lang="ts">
  /*
   * unified diff の行描画（docs/08-refactor-plan.md 4.10）。hunk の見出し・行番号 2 列・記号・本文・色。
   *
   * 作業ツリーの差分（panes/DiffPane.svelte）とコミット／stash の差分（components/ChangeSetPane.svelte）の
   * 両方がこれを使う。以前は同じ行描画とその CSS を 2 か所に書いていた。
   *
   * **操作の口は差し込みで受ける。** hunk のボタン（hunkActions）と「1 行だけ」モード（linePick）は
   * DiffPane だけが渡す。過去のコミットに対してそれらは一切成り立たない（#33 / #34 は作業ツリー専用）ので、
   * 読み取り専用の利用側は何も渡さない。こうして**ステージの仕組みが履歴側へ漏れない**ようにしている。
   *
   * スクロールする枠（とその位置の記憶）は持たない。枠の中に案内文などを並べる利用側があるため、
   * 枠は利用側が持ち、ここはその中身だけを描く。
   */
  import type { Snippet } from 'svelte';
  import type { DiffLineDto, FileDiffDto } from '@feathertree/ipc';
  import { hunkHeaderText, isChangeLine } from '../lib/diffView.js';

  /** 「1 行だけ」モード。モードは同時に 1 つの hunk だけ（背景を強調する場所を常に 1 か所に限るため）。 */
  interface LinePick {
    /** モード中の hunk の添字。 */
    readonly hunkIndex: number;
    /** 選べる行に出す説明。 */
    readonly title: string;
    /** 選べる行（追加・削除の行）をクリック・Enter・Space したとき。 */
    readonly onpick: (hunkIndex: number, lineIndex: number) => void;
  }

  interface Props {
    diff: FileDiffDto;
    /**
     * hunk の箱にマウスを乗せたとき（と中にフォーカスがあるとき）に外枠を出すか。
     * 作業ツリーの差分では、操作の対象になる「ひとかたまり」を見せるために出す。
     */
    boxed?: boolean;
    /**
     * hunk の見出しの右上に置く操作（ボタン）。省くと見出しは @@ だけになる。
     * ボタンはマウスを乗せるまで場所だけ取って隠す（linePick のモード中の hunk では出したまま）。
     */
    hunkActions?: Snippet<[hunkIndex: number]> | undefined;
    /** 「1 行だけ」モード。null / 省略なら通常表示。 */
    linePick?: LinePick | null;
  }

  const { diff, boxed = false, hunkActions, linePick = null }: Props = $props();

  function pick(event: KeyboardEvent, onpick: () => void): void {
    if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      onpick();
    }
  }
</script>

{#snippet lineCells(line: DiffLineDto)}
  <span class="no">{line.oldLineNo ?? ''}</span>
  <span class="no">{line.newLineNo ?? ''}</span>
  <span class="sign">{line.kind === 'added' ? '+' : line.kind === 'removed' ? '-' : ' '}</span>
  <span class="text">{line.text}</span>
{/snippet}

{#if diff.binary}
  <p class="empty">バイナリファイルのため差分を表示できません。</p>
{:else if diff.hunks.length === 0}
  <p class="empty">差分はありません。</p>
{:else}
  <!-- Unified 表示。パーサと描画を分離してあるので side-by-side は後付けできる -->
  <div class="diff" class:boxed>
    {#each diff.hunks as hunk, hunkIndex (hunkIndex)}
      {@const lineMode = linePick !== null && linePick.hunkIndex === hunkIndex}
      <!-- hunk 1 つ分の箱。boxed ならマウスを乗せたときだけ外枠とボタンを出す -->
      <div class="hunk" class:line-mode={lineMode}>
        <div class="hunk-header">
          <span class="hunk-text">{hunkHeaderText(hunk)}</span>
          {#if hunkActions !== undefined}
            <div class="hunk-buttons">{@render hunkActions(hunkIndex)}</div>
          {/if}
        </div>
        <div class="hunk-lines">
          {#each hunk.lines as line, i (i)}
            {#if linePick !== null && lineMode && isChangeLine(line)}
              {@const onpick = linePick.onpick}
              <div
                class="line {line.kind} pickable"
                role="button"
                tabindex="0"
                title={linePick.title}
                onclick={() => onpick(hunkIndex, i)}
                onkeydown={(event) => pick(event, () => onpick(hunkIndex, i))}
              >
                {@render lineCells(line)}
              </div>
            {:else}
              <div class="line {line.kind}">{@render lineCells(line)}</div>
            {/if}
          {/each}
        </div>
      </div>
    {/each}
    {#if diff.truncated}
      <div class="hunk-header">
        <span class="hunk-text">これ以降は行数上限により省略されました。</span>
      </div>
    {/if}
  </div>
{/if}

<style>
  .empty {
    margin: 16px;
    color: var(--app-text-muted);
  }

  .diff {
    font-family: var(--app-font-mono);
    font-size: var(--app-font-size-mono);
    line-height: 17px;
    min-width: max-content;
  }

  /*
    hunk 1 つ分の箱。幅は .diff（min-width: max-content）に従うので、
    横に長いファイルでは右の枠線が画面外に出る。上・下・左が見えれば
    ひとかたまりだと分かるので、それで足りるものとする。

    外枠の規則はどれも `.boxed` の下に置く。全部に同じだけ詳細度が足されるので、
    規則どうしの勝ち負け（行モードの色がホバー・フォーカスの色に勝つこと）は変わらない。
  */
  .boxed .hunk {
    outline: 1px solid transparent;
    outline-offset: -1px;
  }

  .boxed .hunk:hover,
  .boxed .hunk:focus-within {
    outline-color: var(--app-border-strong);
  }

  /* 行モード中の hunk は、ここを触っていることが分かるよう地色ごと強調する */
  .hunk.line-mode {
    background: var(--app-bg-raised);
  }

  .boxed .hunk.line-mode,
  .boxed .hunk.line-mode:hover {
    outline-color: var(--app-accent);
  }

  .hunk-header {
    display: flex;
    align-items: center;
    gap: var(--app-metric-gap);
    padding: 2px 8px;
    color: var(--app-text-secondary);
    background: var(--app-bg-raised);
    border-top: 1px solid var(--app-border-subtle);
    border-bottom: 1px solid var(--app-border-subtle);
  }

  /* 横スクロールしても @@ の表示が消えないよう、文字だけ左端に貼り付ける */
  .hunk-text {
    position: sticky;
    left: 8px;
    white-space: pre;
  }

  /*
    ボタンは「箱の内側の右上」に置く。箱の幅は最長行に合わせて画面より広くなりうるので、
    margin-left: auto で右端まで送ったうえで sticky で表示領域の右端に引き戻す。
    これで横スクロールの位置に関係なく必ず押せる。
  */
  .hunk-buttons {
    position: sticky;
    right: 4px;
    margin-left: auto;
    display: flex;
    flex: 0 0 auto;
    gap: 4px;
  }

  /* ボタンは差し込む側（hunkActions）の要素なので :global で当てる */
  .hunk-buttons :global(button) {
    font-size: var(--app-font-size-mono);
    line-height: 1.4;
    padding: 0 6px;
    white-space: nowrap;
    /* マウスが乗るまでは場所だけ取って隠す（出入りで行がずれないように） */
    visibility: hidden;
  }

  /* 行モード中はマウスを外してもボタンを出したままにする（解除する手段を隠さない）。 */
  .hunk:hover .hunk-buttons :global(button),
  .hunk:focus-within .hunk-buttons :global(button),
  .hunk.line-mode .hunk-buttons :global(button) {
    visibility: visible;
  }

  .hunk-lines {
    display: contents;
  }

  .line {
    display: flex;
    white-space: pre;
  }

  .line.added {
    background: var(--app-diff-added-bg);
  }

  .line.removed {
    background: var(--app-diff-removed-bg);
  }

  /*
    行モード中の当たり判定。枠は地色を潰さない内側の線で描くので、
    追加・削除の背景色を残したまま 4 テーマすべてで見分けられる。
  */
  .line.pickable {
    cursor: pointer;
    outline: 1px solid transparent;
    outline-offset: -1px;
  }

  .line.pickable:hover,
  .line.pickable:focus-visible {
    outline-color: var(--app-accent);
  }

  .line.pickable:hover .sign,
  .line.pickable:focus-visible .sign {
    color: var(--app-accent);
    font-weight: 700;
  }

  .no {
    flex: 0 0 auto;
    width: 46px;
    padding-right: 8px;
    text-align: right;
    color: var(--app-text-muted);
    user-select: none;
  }

  .sign {
    flex: 0 0 auto;
    width: 14px;
    text-align: center;
    user-select: none;
  }

  .line.added .sign,
  .line.added .text {
    color: var(--app-text-added);
  }

  .line.removed .sign,
  .line.removed .text {
    color: var(--app-text-removed);
  }

  .line.no-newline .text {
    color: var(--app-text-muted);
    font-style: italic;
  }
</style>

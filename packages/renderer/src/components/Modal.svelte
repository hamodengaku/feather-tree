<script lang="ts">
  /*
   * ダイアログの器（docs/08-refactor-plan.md 4.10）。
   *
   * 半透明の幕・画面中央の不透明な板・影・角丸・重なり順・閉じ方・role / aria-* をここで持つ。
   * 中身（見出し・本文・ボタンの並び）は children で受け、その見た目は各ダイアログの CSS が持つ。
   * 以前は 9 つのダイアログが同じ CSS と幕を手で書いていた。
   *
   * 出し入れ（{#if}）は使う側に残す。開く条件や {@const} の取り出しがダイアログごとに違うため。
   *
   * 閉じ方は**渡されたものだけが効く**。幕を押しても閉じないダイアログ・Esc で閉じないダイアログが
   * あるので、既定では何もしない（onbackdrop / onescape を渡さなければ無反応）。
   */
  import type { Snippet } from 'svelte';

  interface Props {
    /** 見出しの要素の id（aria-labelledby）。 */
    labelledby: string;
    /** 本文の要素の id（aria-describedby）。無ければ付けない。 */
    describedby?: string;
    /** 確認を求めるものは 'alertdialog'（読み上げが割り込む）。既定は 'dialog'。 */
    role?: 'dialog' | 'alertdialog';
    /** 実行中で中身が動いている間（aria-busy）。渡さなければ属性自体を付けない。 */
    busy?: boolean;
    /** 板の幅。既定は min(440px, 90vw)（いちばん多い寸法）。 */
    width?: string;
    /** 板の高さ。固定したいときだけ渡す。 */
    height?: string;
    /** 板の高さの上限。中身で伸びるときに画面で止めるため。 */
    maxHeight?: string;
    /** 板の内側の余白。既定は 18px 20px。 */
    padding?: string;
    /** 中身を縦の flex に並べる（伸びる子 1 つだけをスクロールさせたいとき）。 */
    column?: boolean;
    /** 幕を押したとき。渡さなければ幕を押しても何も起きない。 */
    onbackdrop?: () => void;
    /** Esc を押したとき（ウィンドウ全体で受ける）。渡さなければ Esc は素通しする。 */
    onescape?: () => void;
    /** 板そのものを押したとき。板全体が押せる印として指の形のカーソルにする。 */
    onpanelclick?: () => void;
    /** 板の上でのキー操作。focusable と組み合わせて使う。 */
    onpanelkeydown?: (event: KeyboardEvent) => void;
    /** 板を焦点の止まり場にする（tabindex="-1"）。Tab 順には入らない。 */
    focusable?: boolean;
    /** 開いた瞬間に板へ焦点を移す（focusable を兼ねる）。 */
    autofocus?: boolean;
    children: Snippet;
  }

  const {
    labelledby,
    describedby,
    role = 'dialog',
    busy,
    width,
    height,
    maxHeight,
    padding,
    column = false,
    onbackdrop,
    onescape,
    onpanelclick,
    onpanelkeydown,
    focusable = false,
    autofocus = false,
    children,
  }: Props = $props();

  let panel = $state<HTMLDivElement | undefined>(undefined);

  $effect(() => {
    if (autofocus) panel?.focus();
  });

  function onWindowKeydown(event: KeyboardEvent): void {
    if (onescape === undefined || event.key !== 'Escape') return;
    event.preventDefault();
    onescape();
  }
</script>

<svelte:window onkeydown={onWindowKeydown} />

<div class="backdrop" role="presentation" onclick={onbackdrop}></div>
<!--
  tabindex は -1 か無しのどちらかで、Tab 順には決して入らない。
  式で渡すとコンパイラが値を読めず「0 以上かもしれない」と警告するので、ここだけ黙らせる。
-->
<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<div
  bind:this={panel}
  class="panel"
  class:column
  class:clickable={onpanelclick !== undefined}
  {role}
  aria-modal="true"
  aria-labelledby={labelledby}
  aria-describedby={describedby}
  aria-busy={busy}
  tabindex={focusable || autofocus ? -1 : undefined}
  style:--modal-width={width}
  style:--modal-height={height}
  style:--modal-max-height={maxHeight}
  style:--modal-padding={padding}
  onclick={onpanelclick}
  onkeydown={onpanelkeydown}
>
  {@render children()}
</div>

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--app-layer-modal-backdrop);
    background: var(--app-bg-backdrop);
  }

  /*
   * 寸法。ダイアログごとに違う値は props からカスタムプロパティ（--modal-*）で受け、
   * 渡されなければ var() の第 2 引数の既定値になる（height / max-height は既定では効かせない）。
   * プロパティを直接 style 属性に書かないのは、既定値を CSS 側の 1 か所に置いておくため。
   */
  .panel {
    position: fixed;
    z-index: var(--app-layer-modal);
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    width: var(--modal-width, min(440px, 90vw));
    height: var(--modal-height, auto);
    max-height: var(--modal-max-height, none);
    padding: var(--modal-padding, 18px 20px);
    background: var(--app-bg-surface);
    border: 1px solid var(--app-border-strong);
    border-radius: var(--app-metric-radius);
    box-shadow: var(--app-shadow-modal);
  }

  .panel.column {
    display: flex;
    flex-direction: column;
  }

  /* 押す以外にできることが無い板は、板の上でもクリックを促す形にする。 */
  .panel.clickable {
    cursor: pointer;
  }

  .panel:focus-visible {
    outline: 1px solid var(--app-accent);
    outline-offset: -1px;
  }
</style>

<script lang="ts">
  /*
   * コンフリクトの帯（docs/08-refactor-plan.md 4.7）。Excel 差分モードと Unity モードが共通で使う。
   *
   * 見た目は Excel の帯（配置が docs/07 7.0 に仕様として書かれている側）に揃える:
   * 左に「コンフリクト」の印、右端にマージをキャンセルする（対応表 #51。確認あり）と適用。
   * モードに固有の中身は差し込み口で受ける——印のすぐ後ろ（`afterBadge`。Unity の「未選択 N 件」）と、
   * 取り消しのボタンの前（`beforeAbort`。Excel の「相手側を採れない所 N 件」）。
   *
   * shell には頼らず、押せない間（busy）と取り消しの口（onabort）を props で受ける
   * （部品だけを描いて確かめられるようにするため）。
   *
   * テキストのコンフリクト表示（DiffPane）には使わない（計画 6 章の論点 9）。
   */
  import type { Snippet } from 'svelte';

  interface Props {
    /** 操作の実行中か。間は取り消しも適用も押せない。 */
    busy: boolean;
    /** 「コンフリクト」の印の title。 */
    badgeTitle?: string | undefined;
    /** マージをキャンセルするボタンを出すか。 */
    showAbort?: boolean;
    onabort?: () => void;
    /** 渡したときだけ「適用」を出す。 */
    onapply?: (() => void) | undefined;
    /** 適用を押せないか（busy の間はこれに関わらず押せない）。 */
    applyDisabled?: boolean;
    applyTitle?: string | undefined;
    afterBadge?: Snippet;
    beforeAbort?: Snippet;
  }

  const {
    busy,
    badgeTitle,
    showAbort = true,
    onabort,
    onapply,
    applyDisabled = false,
    applyTitle,
    afterBadge,
    beforeAbort,
  }: Props = $props();
</script>

<div class="conflict-bar" role="region" aria-label="コンフリクトの解消">
  <span class="badge" title={badgeTitle}>コンフリクト</span>
  {@render afterBadge?.()}
  <span class="spacer"></span>
  {@render beforeAbort?.()}
  {#if showAbort}
    <button
      type="button"
      class="abort"
      disabled={busy}
      title="作業ツリーと index をマージを始める前に戻します（確認があります）"
      onclick={() => onabort?.()}>マージをキャンセルする</button
    >
  {/if}
  {#if onapply !== undefined}
    <button type="button" class="primary" disabled={busy || applyDisabled} title={applyTitle} onclick={() => onapply()}>
      適用
    </button>
  {/if}
</div>

<style>
  .conflict-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 10px;
    padding: 6px 8px;
    border-bottom: 1px solid var(--app-border-subtle);
    background: var(--app-bg-raised);
    font-size: var(--app-font-size-ui);
  }

  .badge {
    flex: 0 0 auto;
    padding: 0 6px;
    border-radius: var(--app-metric-radius);
    border: 1px solid var(--app-text-conflict);
    color: var(--app-text-conflict);
    font-weight: 700;
  }

  /* マージをキャンセルする: 取り返しの付きにくい操作なので、少し目立たせる */
  .abort:not(:disabled) {
    border-color: var(--app-text-danger);
    color: var(--app-text-danger);
    font-weight: 700;
  }

  .abort:not(:disabled):hover {
    background: color-mix(in srgb, var(--app-text-danger) 12%, transparent);
  }

  .spacer {
    flex: 1 1 auto;
  }

  button.primary:not(:disabled) {
    border-color: var(--app-accent);
    color: var(--app-accent);
    font-weight: 700;
  }
</style>

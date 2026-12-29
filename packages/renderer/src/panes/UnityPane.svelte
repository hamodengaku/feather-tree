<script lang="ts">
  /*
   * Unity 差分モードの右側（決定 32）。
   *
   * 中を左右に 2 分割し、左＝ヒエラルキー／右＝プロパティ表を置く器。
   * `.anim` のときだけは中身をドープシート（UnityAnimPane）に替える（2026-11-26 追記）。
   * 「展開できない」系の案内もここが出す——どの状態でも**必ず何か出る**ようにして、
   * 白い画面に落ちないようにする。
   *
   * 差分ペイン（DiffPane）とは別物で、行の diff は一切出さない。
   * Prefab ではないファイルを選んだときも通常の diff へは倒さず、案内だけを出す（要件 5）。
   */
  import ConflictBar from '../components/ConflictBar.svelte';
  import SplitPane from '../components/SplitPane.svelte';
  import { layoutSize } from '../lib/paneSize.svelte.js';
  import UnityAnimPane from './UnityAnimPane.svelte';
  import UnityHierarchyPane from './UnityHierarchyPane.svelte';
  import UnityPropertyPane from './UnityPropertyPane.svelte';
  import { shell } from '../state/index.js';
  import type { UnityStore } from '../state/unity.svelte.js';
  import { unchosenCount, writeBlocker } from '@feathertree/domain';

  const repo = $derived(shell.repo);
  /** 見せる状態。Unity 差分モードなら作業ツリーのもの、コミットの「変更」タブならコミットのもの（決定 38）。 */
  const { unity }: { unity: UnityStore } = $props();

  const widthSize = layoutSize(shell, 'unityHierarchyWidth');
  const width = $derived(widthSize.value);

  /*
   * 中身を取りに行くのは状態層（state/unity.svelte.ts の `UnityStore`）。モードに入った瞬間・
   * 選んだファイルが変わった瞬間に取る。Unity モードが出しているときだけなので、
   * **差分モードでいる限り #48 も diff も 1 度も走らない**。
   */
  const view = $derived(unity.view);

  /** ステージできない理由を日本語にする。**黙ってボタンを消さない**（F-5）。 */
  function refusalText(refusal: string | null): string {
    switch (refusal) {
      case 'truncated':
        return '変更が大きすぎるため（20 万行超）、ファイル単位でのみステージできます。';
      case 'synthesized':
        return '新規ファイルなので、ファイル単位でステージしてください。';
      case 'whole-file':
        return 'ファイル全体の追加・削除なので、ファイル単位でステージしてください。';
      case 'rename':
        return 'リネームを含むため、ファイル単位でのみステージできます。';
      case 'combined':
        return 'マージの衝突中はここからステージできません。';
      // 未マージは帯（コンフリクト）が状況を言うので、重ねて言わない（2026-10-10、利用者の指示）
      case 'conflict':
        return '';
      case 'alignment':
        return '改行変換または LFS フィルタが入っているため、パラメータ単位のステージができません（表示は可能です）。';
      case 'no-diff':
      case 'no-hunk':
        return '';
      default:
        return refusal === null ? '' : 'この差分はパラメータ単位でステージできません。';
    }
  }

  const notice = $derived(view === null ? '' : refusalText(view.refusal));
  const conflict = $derived(view?.conflict ?? null);
  const rest = $derived(unchosenCount(conflict, unity.choices));
  const blocker = $derived(writeBlocker(conflict, unity.choices));
</script>

<section class="unity-pane" aria-label="Unity 差分">
  {#if !unity.hasFile}
    <p class="empty">ファイルを選択すると Prefab・アニメーションの中身を表示します。</p>
  {:else if unity.loading && view === null}
    <p class="empty">読み込み中…</p>
  {:else if unity.error !== null}
    <p class="empty error">{unity.error.message}</p>
  {:else if view === null}
    <p class="empty">読み込み中…</p>
  {:else if view.format === 'not-prefab'}
    <p class="empty">Unity のファイル（.prefab / .unity / .anim）ではありません。差分は差分モードで確認してください。</p>
  {:else if view.format === 'anim'}
    <!--
      .anim はドープシート（決定 32 の 2026-11-26 追記）。
      未マージの .anim はこのモードでは解消しない（案内だけ。帯も出さない）。
    -->
    {#if view.anim === null}
      <p class="empty">未マージのアニメーションは、このモードでは解消できません。差分モードで解消してください。</p>
    {:else}
      {#if notice !== ''}
        <p class="notice">{notice}</p>
      {/if}
      {#if unity.loading}
        <p class="notice">読み込み中…</p>
      {/if}
      <UnityAnimPane {unity} />
    {/if}
  {:else}
    {#if conflict !== null}
      <!--
        案内文は出さない（2026-10-10、利用者の指示）。右端に「マージをキャンセルする」と「適用」。
        帯の見た目は Excel と共通の ConflictBar（docs/08 4.7）。
        「適用」は衝突した GameObject すべてで自分側か相手側を採用するまで押せない。押せない理由は title に出す。
        「解決」という語は使わない（ステージ・コミットまで行うように読めるため。利用者の指示）。
      -->
      <ConflictBar
        busy={shell.busy}
        onabort={() => void repo.refs.abortMerge()}
        onapply={() => void unity.writeResolution()}
        applyDisabled={blocker !== null}
        applyTitle={blocker ?? '採用した側で組み立てた結果を、作業ツリーのファイルに書き込みます（ステージはしません）'}
      >
        {#snippet afterBadge()}
          {#if conflict.resolvable && rest > 0}
            <span class="rest" title="自分側・相手側のどちらもまだ採用していない GameObject の数">未選択 {rest} 件</span>
          {/if}
        {/snippet}
      </ConflictBar>
    {/if}
    {#if view.format === 'binary'}
      <p class="empty">バイナリ形式のため展開できません。</p>
    {:else if view.nodes.length === 0}
      <p class="empty">表示できるゲームオブジェクトがありません。</p>
    {:else}
      {#if notice !== ''}
        <p class="notice">{notice}</p>
      {/if}
      <!--
        読み込み直し（ステージの直後など）の間も、前の中身を出したまま帯だけ出す。
        消してから出し直すとヒエラルキーのスクロールが毎回先頭へ戻る。
      -->
      {#if unity.loading}
        <p class="notice">読み込み中…</p>
      {/if}
      <div class="split" style:grid-template-columns="{width}px 6px minmax(240px, 1fr)">
        <UnityHierarchyPane {unity} />
        <SplitPane size={widthSize} />
        <UnityPropertyPane {unity} />
      </div>
    {/if}
  {/if}
</section>

<style>
  .unity-pane {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    background: var(--app-bg-base);
  }

  .split {
    flex: 1 1 auto;
    display: grid;
    min-width: 0;
    min-height: 0;
  }

  .empty {
    margin: 0;
    padding: 12px;
    color: var(--app-text-secondary);
    font-size: var(--app-font-size-ui);
  }

  .empty.error {
    color: var(--app-text-danger);
  }

  /* 理由の帯。ペインを塞がず、ヒエラルキーの上に 1 行だけ置く。 */
  .notice {
    flex: 0 0 auto;
    margin: 0;
    padding: 4px 12px;
    border-bottom: 1px solid var(--app-border-subtle);
    background: var(--app-bg-raised);
    color: var(--app-text-secondary);
    font-size: var(--app-font-size-ui);
  }

  /* 帯（ConflictBar）の印のすぐ後ろに差し込む「未選択 N 件」 */
  .rest {
    color: var(--app-text-secondary);
  }
</style>

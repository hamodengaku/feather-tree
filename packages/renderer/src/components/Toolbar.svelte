<script lang="ts">
  /*
   * ツールバー段（決定 24）。アプリヘッダの下の段。
   * 左＝リポジトリに効くもの、中＝実行中の git コマンド（余剰幅すべて）、右＝アプリ全体に効くもの。
   */
  import { shell } from '../state/index.js';
  import CommandBar from './CommandBar.svelte';
  import RemoteActions from './RemoteActions.svelte';

  // ---------------------------------------------------------------- 失敗の導線（決定 26 の改定）

  /**
   * 失敗の件数。ログボタンの丸に出すだけで、画面は塞がない。
   * 実体は「実行ログ」パネルの「エラー」タブ（CommandLogPanel）にある。
   *
   * **パネルで実際に見える件数**（表示範囲で絞った後）を数える。2026-09-23 改定。
   * 以前はここだけ全件を数えていたため、「ログ ③」と出ているのに開くとエラータブが空、
   * ということが普通に起きていた。丸の数字とパネルの中身は必ず一致させる。
   */
  const errorCount = $derived(shell.visibleErrorLog.length);
  /** 3 桁以上は丸める（ボタンの幅が動くと押し間違いを招く）。 */
  const errorBadge = $derived(errorCount > 99 ? '99+' : String(errorCount));
  /** 表示範囲の外にある分。丸には出さない（一致させるため）ので、ツールチップで補う。 */
  const hiddenErrorCount = $derived(shell.errorLog.length - errorCount);

  const logButtonTitle = $derived.by((): string => {
    const lines: string[] = [];
    if (errorCount > 0) lines.push(`失敗が ${String(errorCount)} 件あります`);
    if (hiddenErrorCount > 0) {
      lines.push(`表示範囲の外にさらに ${String(hiddenErrorCount)} 件（「開いているすべてのリポジトリ」で出ます）`);
    }
    return lines.length === 0 ? '実行ログを開く' : lines.join('\n');
  });
</script>

<div class="toolbar">
  <!-- 左: リポジトリに効くもの -->
  <div class="toolbar-group">
    <button disabled={shell.busy || shell.activeId === null} onclick={() => void shell.refresh('full')}>更新</button>
    <RemoteActions />
  </div>

  <!-- 中: 余剰幅すべて。実行中の git コマンド／ターミナルを開く口（決定 26） -->
  <CommandBar />

  <!-- 右: アプリ全体に効くもの（設定は縦帯の下端） -->
  <div class="toolbar-group">
    <!--
      失敗はパネルの中にしまったので、**気づく導線をここに 1 つだけ残す**（決定 26 の改定）。
      モーダルにはしない（操作を止めない）。件数の丸を出すだけで、開くかは利用者が決める。
    -->
    <button
      class:has-errors={errorCount > 0}
      title={logButtonTitle}
      onclick={() => void shell.toggleCommandLog()}
    >
      ログ
      {#if errorCount > 0}
        <span class="log-badge">{errorBadge}</span>
      {/if}
    </button>
  </div>
</div>

<style>
  /* ツールバー段。左＝リポジトリに効くもの、右＝アプリ全体に効くもの。 */
  .toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--app-metric-gap);
    padding: 4px 8px;
    background: var(--app-bg-surface);
    border-bottom: 1px solid var(--app-border-subtle);
  }

  .toolbar-group {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }

  /*
   * ログボタンの失敗バッジ（決定 26 の改定）。廃止したエラー帯の代わりの、唯一の導線。
   * 見え方はタブのブランチ名の丸・ブランチペインの ahead/behind と同じ作法
   * （角丸ピル・等幅・1 行）。色も寸法もトークンだけで決める。
   */
  .log-badge {
    display: inline-block;
    margin-left: 5px;
    padding: 0 5px;
    background: var(--app-text-danger);
    border-radius: var(--app-metric-radius-pill);
    color: var(--app-bg-surface);
    font-family: var(--app-font-mono);
    font-size: var(--app-font-size-mono);
    font-weight: 700;
    line-height: 1.4;
  }

  .has-errors {
    border-color: var(--app-text-danger);
  }
</style>

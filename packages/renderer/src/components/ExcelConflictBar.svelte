<script lang="ts">
  /*
   * Excel 差分モードのコンフリクトの帯（決定 34。配置は docs/07 7.0）。値バーの上に出す。
   *
   * 置くもの: 「コンフリクト」の印と、右端にマージをキャンセルする（対応表 #51。確認あり）・適用。
   * セル・行・列の採り方は選択と右クリックで、残りすべては右クリックで決める。未決定の数はシートタブに出る。
   * ファイル単位の採用は左右のペインの見出しの右端（ExcelPane）。
   *
   * 相手側を採れない所（docs/07 3.2）に相手側が指定されている間は適用できない（その所へ移るボタンを出す）。
   * 適用で書き換えるのは作業ツリーだけで、解決済みにするのは差分モードでのステージ（決定 30 と同じ）。
   */
  import type { ExcelConflictDto, ExcelViewDto } from '@feathertree/ipc';
  import { shell } from '../state/index.js';
  import { blockedChoicesOf, unresolvedCount } from '@feathertree/domain';
  import { bookRules } from '../lib/excelConflict.js';
  import ConflictBar from './ConflictBar.svelte';

  interface Props {
    view: ExcelViewDto;
    conflict: ExcelConflictDto;
  }

  const { view, conflict }: Props = $props();
  const repo = $derived(shell.repo);
  /** いま見せているタブの Excel 差分の状態（タブを替えれば別の状態を指す）。 */
  const ex = $derived(repo.excel);

  const cellMode = $derived(conflict.cellResolvable && view.sheets.length > 0 && view.sheets.every((s) => s.conflict != null));
  /** ブック全体の採り方の規則（書き込みと同じ）。どれかのシートがセル単位で採れなければ null。 */
  const rules = $derived(bookRules(view.sheets, ex.choices));
  const unresolved = $derived(rules === null ? null : unresolvedCount(rules));
  const blocked = $derived(rules === null ? { count: 0, first: null } : blockedChoicesOf(rules));

  function writeCells(): void {
    void ex.resolveConflict({ kind: 'cells', choices: ex.choices.toDto() });
  }

  /** 相手側を採れない所に相手側が指定されている最初の所へ。 */
  async function showBlocked(): Promise<void> {
    const first = blocked.first;
    if (first === null) return;
    if (first.sheet !== ex.sheet) await ex.selectSheet(first.sheet);
    // 行全体の所（col -1）は先頭の列
    await ex.selectCell(first.row, Math.max(0, first.col));
  }

  const writeTitle = $derived(
    unresolved !== 0
      ? `未決定が ${String(unresolved ?? 0)} 件あります。すべての違いを決めると適用できます`
      : blocked.count > 0
        ? '相手側を採れない所に相手側（または打った値・両方を採用）が指定されています'
        : '決めた内容で作業ツリーのファイルを書き換えます（解決済みにするには、差分モードでステージしてください）',
  );
</script>

<!-- 帯そのもの（印・取り消し・適用の並びと見た目）は ConflictBar。ここは Excel に固有の中身だけを渡す。 -->
<ConflictBar
  busy={shell.busy}
  badgeTitle={cellMode ? undefined : 'このファイルはファイル全体でのみ採用できます（左右のペインの右上のボタン）'}
  onabort={() => void repo.refs.abortMerge()}
  onapply={cellMode ? writeCells : undefined}
  applyDisabled={unresolved !== 0 || blocked.count > 0}
  applyTitle={writeTitle}
>
  {#snippet beforeAbort()}
    {#if cellMode && blocked.count > 0}
      <button class="blocked-button" onclick={() => void showBlocked()}>相手側を採れない所 {blocked.count} 件</button>
    {/if}
  {/snippet}
</ConflictBar>

<style>
  .blocked-button {
    color: var(--app-text-danger);
  }
</style>

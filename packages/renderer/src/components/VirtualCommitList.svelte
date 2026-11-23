<script lang="ts">
  /*
   * コミットリストの仮想化（docs/01-architecture.md 8 章）。骨格（窓の計算・行の配置）は VirtualList。
   *
   * VirtualFileList と同じ作りだが、**総件数が分からない**点が違う。
   * status は main が全件を持っているので filteredTotal を返せるが、履歴は
   * 「1 ページ取ってみるまで次があるか分からない」。そこで末尾に番兵行を 1 つ足し、
   * それが可視範囲に入ったら次のページを要求する。
   */
  import type { BranchDto, CommitSummaryDto } from '@feathertree/ipc';
  import type { VirtualWindow } from '@feathertree/base-ui';
  import { groupRefsByOid, layoutGraph, NO_REFS } from '../lib/commitGraph.js';
  import CommitRow from './CommitRow.svelte';
  import VirtualList from './VirtualList.svelte';

  interface Props {
    commits: readonly CommitSummaryDto[];
    branches: readonly BranchDto[];
    selectedOid: string | null;
    /** これ以上ページが無い（番兵行を出さない）。 */
    complete: boolean;
    loading: boolean;
    onselect: (oid: string) => void;
    onneedmore: () => void;
  }

  const { commits, branches, selectedOid, complete, loading, onselect, onneedmore }: Props = $props();

  /** グラフの幅が際限なく広がらないよう上限を置く。これ以上は重なって見えるだけ。 */
  const MAX_LANES = 12;

  /**
   * レーン割り当て。取得済みのコミット配列が変わったときだけ計算し直す（純関数）。
   * 仮想化しても可視範囲だけでは計算できない（レーンは先頭からの積み上げで決まる）ので、
   * ここは常に全件ぶん回す。
   */
  const rows = $derived(layoutGraph(commits));

  /** 全行で揃えるレーン数。行ごとに変えると丸の位置が左右にぶれて追えなくなる。 */
  const lanes = $derived(Math.min(MAX_LANES, Math.max(1, ...rows.map((r) => r.width))));

  /** oid → その位置に先端があるブランチ。#20 に %D を足さず、取得済みの #3 の結果から引く。 */
  const refsByOid = $derived(groupRefsByOid(branches));

  /** 番兵行のぶんだけ 1 行多く見せる。 */
  const totalRows = $derived(commits.length + (complete ? 0 : 1));

  // 番兵行が見えたら次のページ。onneedmore 側が二重呼び出しを弾く（logLoading で見張っている）
  function handleRange(view: VirtualWindow): void {
    if (!complete && view.endIndex > commits.length) onneedmore();
  }
</script>

<VirtualList count={totalRows} role="listbox" label="コミット" onrange={handleRange}>
  {#snippet row(index: number, height: number)}
    {@const commit = commits[index]}
    {@const graphRow = rows[index]}
    {#if commit === undefined || graphRow === undefined}
      <div class="sentinel" style:height="{height}px">
        {loading ? '読み込み中…' : 'さらに読み込みます…'}
      </div>
    {:else}
      <CommitRow
        {commit}
        row={graphRow}
        {lanes}
        {height}
        refs={refsByOid.get(commit.oid) ?? NO_REFS}
        selected={commit.oid === selectedOid}
        onselect={() => onselect(commit.oid)}
      />
    {/if}
  {/snippet}
</VirtualList>

<style>
  .sentinel {
    display: flex;
    align-items: center;
    padding: 0 8px;
    color: var(--app-text-muted);
    font-size: var(--app-font-size-mono);
  }
</style>

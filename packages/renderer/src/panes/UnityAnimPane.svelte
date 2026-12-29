<script lang="ts">
  /*
   * `.anim` のドープシート（決定 32 の 2026-11-26 追記）。UnityPane の中身が、`.anim` のときだけこれに替わる。
   *
   * 上から 3 段:
   *   ① 見出し … クリップ設定（長さ・サンプルレート・ループ）の差分を 1 行で。差分が入りうる項目だけを置く
   *   ② ドープシート … 左がカーブの一覧（パスで畳める）、右が時刻軸。キーは ◆（イベントは ▾、参照は ■）
   *   ③ 選んだキーの表 … 「変数 / 変更前 / 変更後」。規則は Prefab のプロパティ表と同じ
   *
   * 行は仮想化する（VirtualList）。横も、見えている時刻の範囲のキーだけを描く
   * （ベイクしたモーションは 1 行に数千キーあるので、全部を DOM にしない）。
   * 行の組み立てと換算は純関数（lib/animSheet.ts）。
   */
  import VirtualList from '../components/VirtualList.svelte';
  import {
    curveLabel,
    formatSeconds,
    frameOf,
    keyGlyph,
    keyMark,
    markLabel,
    sheetDuration,
    sheetRows,
    tickStep,
    visibleKeys,
  } from '../lib/animSheet.js';
  import type { UnityStore } from '../state/unity.svelte.js';
  import type { UnityAnimCurveDto, UnityAnimValuePairDto } from '@feathertree/ipc';

  /** 左の名前の列の幅（px）。 */
  const LABEL_WIDTH = 200;
  /** 時刻 0 の左と、最後の時刻の右の余白（px）。端のキーが切れないように。 */
  const PAD = 12;
  /** 見えている範囲の外にも、この幅（px）ぶんはキーを描いておく（スクロールの途中で欠けないように）。 */
  const OVERSCAN_PX = 200;
  const ZOOM_STEP = 1.5;

  /** 見せる状態。Unity 差分モードなら作業ツリーのもの、コミットの「変更」タブならコミットのもの（決定 38）。 */
  const { unity }: { unity: UnityStore } = $props();
  const view = $derived(unity.view);
  const anim = $derived(view?.anim ?? null);
  const staged = $derived(view?.staged ?? false);
  const actionLabel = $derived(staged ? 'アンステージ' : 'ステージ');

  const rows = $derived(anim === null ? [] : sheetRows(anim, unity.collapsedPaths));
  const zoom = $derived(unity.animZoom);
  const duration = $derived(anim === null ? 1 : sheetDuration(anim));
  const laneWidth = $derived(Math.ceil(duration * zoom) + PAD * 2);

  /* 横スクロールの位置と器の幅。目盛りを本体に合わせて動かすのと、描くキーの範囲を決めるのに使う */
  let viewport = $state<HTMLDivElement | null>(null);
  let scrollLeft = $state(0);
  let viewWidth = $state(0);

  $effect(() => {
    const target = viewport;
    if (target === null) return;
    const measure = (): void => {
      scrollLeft = target.scrollLeft;
      viewWidth = target.clientWidth;
    };
    measure();
    target.addEventListener('scroll', measure, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(target);
    return () => {
      target.removeEventListener('scroll', measure);
      observer?.disconnect();
    };
  });

  /** 見えている時刻の範囲（秒）。器の幅がまだ分からない間は全部。 */
  const visibleFrom = $derived(viewWidth === 0 ? -Infinity : (scrollLeft - PAD - OVERSCAN_PX) / zoom);
  const visibleTo = $derived(
    viewWidth === 0 ? Infinity : (scrollLeft + viewWidth - LABEL_WIDTH - PAD + OVERSCAN_PX) / zoom,
  );

  const ticks = $derived.by(() => {
    const step = tickStep(zoom);
    const from = Math.max(0, Math.floor(Math.max(0, visibleFrom) / step) * step);
    const to = Math.min(duration, visibleTo);
    const out: number[] = [];
    for (let t = from; t <= to + step / 2 && out.length < 2000; t += step) out.push(t);
    return out;
  });

  const selected = $derived(unity.selectedKey);
  const selectedCurve = $derived(
    anim === null || selected === null ? null : (anim.curves.find((c) => c.id === selected.curveId) ?? null),
  );
  const selectedTime = $derived(
    selectedCurve === null || selected === null ? null : (selectedCurve.times[selected.key] ?? null),
  );

  const detail = $derived(unity.key);

  function xOf(time: number): number {
    return PAD + time * zoom;
  }

  function zoomBy(factor: number): void {
    unity.setAnimZoom(zoom * factor);
  }

  /** 全体が器に収まる縮尺にする。 */
  function fit(): void {
    if (viewWidth === 0) return;
    unity.setAnimZoom((viewWidth - LABEL_WIDTH - PAD * 2) / duration);
  }

  function keyTitle(curve: UnityAnimCurveDto, index: number): string {
    const t = curve.times[index];
    const mark = keyMark(curve.marks[index]);
    return (t === null || t === undefined ? '?' : formatSeconds(t)) + ' 秒（' + markLabel(mark) + '）';
  }

  /** 見出しの「変更前 → 変更後」。同じなら 1 回だけ。 */
  function pairText(pair: UnityAnimValuePairDto, format: (v: string) => string = (v) => v): {
    same: boolean;
    before: string;
    after: string;
  } {
    const before = pair.before === null ? '—' : format(pair.before);
    const after = pair.after === null ? '—' : format(pair.after);
    return { same: pair.before === pair.after, before, after };
  }

  const loopText = (v: string): string => (v === '1' ? 'ループ' : v === '0' ? 'ループなし' : v);

  const detailTitle = $derived.by(() => {
    if (selectedCurve === null || detail === null) return '選んだキー';
    const where =
      selectedCurve.kind === 'event'
        ? 'イベント'
        : (selectedCurve.path === '' ? '（ルート）' : selectedCurve.path) + ' · ' + curveLabel(selectedCurve);
    const frame = frameOf(detail.time, anim?.summary.sampleRate.after ?? anim?.summary.sampleRate.before ?? null);
    return where + ' @ ' + detail.time + ' 秒' + (frame === null ? '' : '（' + String(frame) + ' フレーム）');
  });

  const stageTitle = $derived.by(() => {
    const base = 'このキーだけ' + actionLabel + 'します';
    if (detail === null || detail.alsoStages === 0) return base;
    return (
      base +
      '（同じ時刻のエディタ用カーブ〔m_EditorCurves〕の変更 ' +
      String(detail.alsoStages) +
      ' 件も一緒に入ります）'
    );
  });
</script>

<div class="unity-anim-pane">
  {#if anim !== null}
    {@const length = pairText(anim.summary.length)}
    {@const rate = pairText(anim.summary.sampleRate)}
    {@const loop = pairText(anim.summary.loop, loopText)}
    <div class="head">
      <span class="setting" title="クリップの長さ（m_StopTime − m_StartTime）"
        >長さ {#if length.same}{length.after}{:else}<span class="before">{length.before}</span> →
          <span class="after">{length.after}</span>{/if} 秒</span
      >
      <span class="setting" title="サンプルレート（m_SampleRate）"
        >{#if rate.same}{rate.after}{:else}<span class="before">{rate.before}</span> →
          <span class="after">{rate.after}</span>{/if} fps</span
      >
      <span class="setting" title="m_LoopTime"
        >{#if loop.same}{loop.after}{:else}<span class="before">{loop.before}</span> →
          <span class="after">{loop.after}</span>{/if}</span
      >
      <span class="push"></span>
      <span class="zoom" role="group" aria-label="横の縮尺">
        <button type="button" title="縮小" aria-label="縮小" onclick={() => zoomBy(1 / ZOOM_STEP)}>−</button>
        <button type="button" title="拡大" aria-label="拡大" onclick={() => zoomBy(ZOOM_STEP)}>＋</button>
        <button type="button" title="クリップ全体が収まる縮尺にします" onclick={fit}>全体</button>
      </span>
    </div>

    <div class="sheet">
      <!-- 目盛り。本体の横スクロールに合わせて動かす（本体と別の器なので縦には動かない） -->
      <div class="ruler" aria-hidden="true">
        <div class="ruler-label" style:width="{LABEL_WIDTH}px">カーブ</div>
        <div class="ruler-lane">
          <div class="ruler-inner" style:width="{laneWidth}px" style:transform="translateX({-scrollLeft}px)">
            {#each ticks as t (t)}
              <span class="tick" style:left="{xOf(t)}px">{formatSeconds(t)}</span>
            {/each}
          </div>
        </div>
      </div>

      {#if rows.length === 0}
        <p class="empty">カーブがありません。</p>
      {:else}
        <VirtualList
          count={rows.length}
          contentWidth={LABEL_WIDTH + laneWidth}
          role="grid"
          label="ドープシート"
          bind:viewport
        >
          {#snippet row(index, height)}
            {@const r = rows[index]}
            {#if r !== undefined}
              <div class="srow" class:group={r.kind === 'group'} style:height="{height}px" role="row">
                {#if r.kind === 'group'}
                  <div
                    class="label group-label {r.mark}"
                    style:width="{LABEL_WIDTH}px"
                    role="rowheader"
                    title={r.label}
                  >
                    <button
                      class="twisty"
                      type="button"
                      aria-expanded={!r.collapsed}
                      aria-label={r.collapsed ? '展開する' : '折りたたむ'}
                      title={r.collapsed ? '展開する' : '折りたたむ'}
                      onclick={() => unity.togglePath(r.path)}>{r.collapsed ? '▸' : '▾'}</button
                    >
                    <span class="name">{r.label}</span>
                    {#if r.mark === 'added' || r.mark === 'removed'}
                      <span class="badge">{markLabel(r.mark)}</span>
                    {/if}
                    {#if r.collapsed && r.changed}
                      <span class="dot" title="この下に変更があります" aria-label="この下に変更があります">●</span>
                    {/if}
                  </div>
                  <div class="lane" style:width="{laneWidth}px"></div>
                {:else}
                  {@const curve = r.curve}
                  <div
                    class="label curve-label {curve.mark}"
                    class:event={curve.kind === 'event'}
                    style:width="{LABEL_WIDTH}px"
                    role="rowheader"
                    title={curve.kind === 'event' ? 'm_Events' : (curve.path === '' ? '（ルート）' : curve.path) + ' · ' + r.label}
                  >
                    <span class="name">{r.label}</span>
                  </div>
                  <div class="lane" style:width="{laneWidth}px" role="gridcell">
                    {#if selectedTime !== null}
                      <span class="cursor" style:left="{xOf(selectedTime)}px" aria-hidden="true"></span>
                    {/if}
                    {#each visibleKeys(curve.times, visibleFrom, visibleTo) as k (k)}
                      {@const mark = keyMark(curve.marks[k])}
                      {@const isSelected = selected !== null && selected.curveId === curve.id && selected.key === k}
                      <button
                        class="key {mark}"
                        class:selected={isSelected}
                        type="button"
                        style:left="{xOf(curve.times[k] ?? 0)}px"
                        title={keyTitle(curve, k)}
                        aria-label={keyTitle(curve, k)}
                        aria-pressed={isSelected}
                        onclick={() => void unity.selectKey(curve.id, k)}>{keyGlyph(curve.kind, mark)}</button
                      >
                    {/each}
                  </div>
                {/if}
              </div>
            {/if}
          {/snippet}
        </VirtualList>
      {/if}
    </div>

    <div class="detail">
      <div class="detail-head">
        <span class="title">{detailTitle}</span>
        {#if detail !== null && detail.selection !== null}
          <button
            class="key-stage"
            type="button"
            title={stageTitle}
            onclick={() => void unity.applySelection(detail.selection)}
            >1 キーだけ{actionLabel}{detail.alsoStages > 0 ? ' ⚠' : ''}</button
          >
        {/if}
      </div>
      {#if selected === null}
        <p class="empty">ドープシートでキーを選んでください。</p>
      {:else if unity.keyLoading && detail === null}
        <p class="empty">読み込み中…</p>
      {:else if detail === null || detail.rows.length === 0}
        <p class="empty">表示できる変数がありません。</p>
      {:else}
        <div class="table" role="table" aria-label="キーの差分">
          <div class="thead" role="row">
            <span role="columnheader">変数</span>
            <span role="columnheader">変更前</span>
            <span role="columnheader">変更後</span>
          </div>
          {#each detail.rows as row (row.key)}
            <div class="tr {row.state}" role="row">
              <span class="k" role="cell" title={row.key}>{row.key}</span>
              {#if row.state === 'same'}
                <!-- 未変更行は 2 列を結合して値を 1 回だけ、弱色で出す（Prefab のプロパティ表と同じ） -->
                <span class="v same" role="cell">{row.after ?? ''}</span>
              {:else}
                <span class="v before" role="cell">{row.before ?? ''}</span>
                <span class="v after" role="cell">{row.after ?? ''}</span>
              {/if}
            </div>
          {/each}
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .unity-anim-pane {
    flex: 1 1 auto;
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    font-size: var(--app-font-size-ui);
  }

  .head,
  .detail-head {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 4px 8px;
    border-bottom: 1px solid var(--app-border-subtle);
    background: var(--app-bg-raised);
    white-space: nowrap;
  }

  .title {
    color: var(--app-text-primary);
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .setting {
    color: var(--app-text-secondary);
  }

  .before {
    color: var(--app-text-secondary);
    text-decoration: line-through;
  }

  .after {
    color: var(--app-text-modified);
  }

  .push {
    flex: 1 1 auto;
  }

  .zoom {
    display: inline-flex;
    gap: 2px;
  }

  .zoom button,
  .key-stage {
    padding: 0 6px;
    font-size: calc(var(--app-font-size-ui) * 0.85);
    line-height: 1.4;
  }

  .key-stage {
    margin-left: auto;
  }

  .sheet {
    flex: 1 1 auto;
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }

  .ruler {
    flex: 0 0 auto;
    display: flex;
    height: var(--app-metric-row-height);
    border-bottom: 1px solid var(--app-border-subtle);
    background: var(--app-bg-raised);
    color: var(--app-text-secondary);
    font-family: var(--app-font-mono);
    font-size: calc(var(--app-font-size-ui) * 0.85);
  }

  .ruler-label {
    flex: 0 0 auto;
    padding: 0 8px;
    display: flex;
    align-items: center;
    border-right: 1px solid var(--app-border-subtle);
    font-family: inherit;
  }

  .ruler-lane {
    position: relative;
    flex: 1 1 auto;
    overflow: hidden;
  }

  .ruler-inner {
    position: absolute;
    inset: 0 auto 0 0;
  }

  .tick {
    position: absolute;
    top: 0;
    bottom: 0;
    display: flex;
    align-items: center;
    padding-left: 3px;
    border-left: 1px solid var(--app-border-subtle);
  }

  .srow {
    display: flex;
    align-items: stretch;
  }

  .srow:hover .lane,
  .srow:hover .label {
    background: var(--app-bg-hover);
  }

  /* 名前の列は横スクロールしても左に残す */
  .label {
    position: sticky;
    left: 0;
    z-index: 1;
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: 4px;
    box-sizing: border-box;
    padding: 0 8px;
    border-right: 1px solid var(--app-border-subtle);
    background: var(--app-bg-base);
    white-space: nowrap;
    overflow: hidden;
  }

  .curve-label {
    padding-left: 26px;
    color: var(--app-text-secondary);
  }

  .curve-label.event {
    padding-left: 8px;
  }

  .group-label .name {
    color: var(--app-text-primary);
  }

  .label.changed .name {
    color: var(--app-text-modified);
  }

  .label.added .name {
    color: var(--app-text-added);
  }

  .label.removed .name {
    color: var(--app-text-removed);
    text-decoration: line-through;
  }

  .name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .twisty {
    flex: 0 0 auto;
    width: 14px;
    padding: 0;
    background: none;
    border: none;
    color: var(--app-text-secondary);
    font-size: calc(var(--app-font-size-ui) * 1.35);
    line-height: 1;
  }

  .badge {
    flex: 0 0 auto;
    padding: 0 4px;
    border: 1px solid var(--app-border-subtle);
    border-radius: var(--app-metric-radius);
    color: var(--app-text-secondary);
    font-size: calc(var(--app-font-size-ui) * 0.8);
    line-height: 1.3;
  }

  .dot {
    flex: 0 0 auto;
    color: var(--app-text-modified);
    font-size: calc(var(--app-font-size-ui) * 0.9);
  }

  .lane {
    position: relative;
    flex: 0 0 auto;
    border-bottom: 1px solid var(--app-border-subtle);
  }

  .srow.group .lane {
    background: var(--app-bg-raised);
  }

  /* 選んだキーの時刻の縦線。全部の行に引いて、どの行のどのキーと同じ時刻かを目で追えるようにする */
  .cursor {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 1px;
    background: var(--app-accent);
    opacity: 0.6;
    pointer-events: none;
  }

  .key {
    position: absolute;
    top: 50%;
    transform: translate(-50%, -50%);
    padding: 0 1px;
    background: none;
    border: 1px solid transparent;
    border-radius: 3px;
    color: var(--app-text-secondary);
    font-size: calc(var(--app-font-size-ui) * 0.9);
    line-height: 1.2;
    cursor: pointer;
  }

  .key.changed {
    color: var(--app-text-modified);
  }

  .key.added {
    color: var(--app-text-added);
  }

  .key.removed {
    color: var(--app-text-removed);
  }

  .key.selected {
    border-color: var(--app-accent);
  }

  .key:focus-visible {
    outline: 1px solid var(--app-accent);
  }

  /* 選んだキーの表。ペインを塞がないように高さを抑え、中でスクロールさせる */
  .detail {
    flex: 0 0 auto;
    display: flex;
    flex-direction: column;
    max-height: 40%;
    min-height: 0;
    border-top: 1px solid var(--app-border-subtle);
  }

  .empty {
    margin: 0;
    padding: 12px;
    color: var(--app-text-secondary);
  }

  .table {
    overflow: auto;
    min-height: 0;
  }

  .thead,
  .tr {
    display: grid;
    grid-template-columns: minmax(100px, 180px) minmax(0, 1fr) minmax(0, 1fr);
    gap: 8px;
    padding: 2px 8px;
  }

  .thead {
    position: sticky;
    top: 0;
    background: var(--app-bg-raised);
    border-bottom: 1px solid var(--app-border-subtle);
    color: var(--app-text-secondary);
  }

  .k,
  .v {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .v {
    font-family: var(--app-font-mono);
  }

  .v.same {
    grid-column: span 2;
    color: var(--app-text-secondary);
  }

  .v.before {
    color: var(--app-text-secondary);
    text-decoration: line-through;
  }

  .v.after {
    color: var(--app-text-modified);
  }

  .tr.added .v.after {
    color: var(--app-text-added);
  }

  .tr.removed .v.before {
    color: var(--app-text-removed);
  }

  .tr.changed,
  .tr.added {
    background: var(--app-diff-added-bg);
  }

  .tr.removed {
    background: var(--app-diff-removed-bg);
  }
</style>

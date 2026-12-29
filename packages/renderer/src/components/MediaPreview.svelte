<script lang="ts">
  /*
   * 画像・音声のプレビュー（決定 37）。変更後の中身だけを見せる。
   *
   * 中身は IPC では来ない。`ft-media:` の URL を渡せば、ブラウザが要る分だけ読む（画像の展開は別スレッド、
   * 音声は読みながら再生）。別のファイルへ移ると要素ごと消えるので、読み込みも再生も止まる。
   */
  import type { MediaPreviewDto } from '@feathertree/ipc';
  import { formatBytes, formatCount } from '../lib/format.js';

  interface Props {
    media: MediaPreviewDto;
  }

  const { media }: Props = $props();

  /** 読み込みの様子と、それがどの URL のものか。URL が替わったら読み込み中に戻る。 */
  let progress = $state<{ readonly url: string; readonly state: 'loaded' | 'failed' } | null>(null);
  const status = $derived(progress !== null && progress.url === media.url ? progress.state : 'loading');

  function settle(url: string, state: 'loaded' | 'failed'): void {
    progress = { url, state };
  }

  const size = $derived(media.width === null || media.height === null ? null : `${String(media.width)}×${String(media.height)}`);
  const facts = $derived([size, media.bytes === null ? null : formatBytes(media.bytes)].filter((v) => v !== null).join('・'));

  const notice = $derived.by((): string | null => {
    switch (media.state) {
      case 'ok':
        return status === 'failed' ? 'このファイルを表示・再生できませんでした。壊れているか、対応していない形式です。' : null;
      case 'absent':
        return '削除されたため、プレビューはありません。';
      case 'lfs-pointer':
        return 'Git LFS の実体が取得されていないため、プレビューできません。';
      case 'lfs-failed':
        return 'Git LFS の実体を取り出せないため、プレビューできません。';
      case 'unrecognized':
        return '中身が対応している形式ではないため、プレビューできません。';
      case 'too-many-pixels':
        return `画素数が多すぎるため、プレビューできません（${formatCount((media.width ?? 0) * (media.height ?? 0))} 画素。上限は 1 億画素）。`;
      case 'locked':
        return '他のアプリが使用中のため、読み込めません。';
    }
  });
</script>

<div class="media">
  {#if facts.length > 0}
    <p class="facts">{facts}</p>
  {/if}
  {#if notice !== null}
    <p class="notice">{notice}</p>
    {#if media.detail !== null}
      <pre class="detail">{media.detail}</pre>
    {/if}
  {:else if media.url !== null}
    {@const url = media.url}
    {#if status === 'loading' && media.kind === 'image'}
      <p class="notice">読み込み中…</p>
    {/if}
    {#key url}
      {#if media.kind === 'image'}
        <div class="stage">
          <img
            class:hidden={status === 'loading'}
            src={url}
            alt={media.path}
            decoding="async"
            draggable="false"
            onload={() => settle(url, 'loaded')}
            onerror={() => settle(url, 'failed')}
          />
        </div>
      {:else}
        <audio
          src={url}
          controls
          controlslist="nodownload"
          preload="metadata"
          onloadedmetadata={() => settle(url, 'loaded')}
          onerror={() => settle(url, 'failed')}
        ></audio>
      {/if}
    {/key}
  {/if}
</div>

<style>
  .media {
    display: flex;
    flex-direction: column;
    box-sizing: border-box;
    height: 100%;
    padding: 8px;
    gap: var(--app-metric-gap);
  }

  .facts {
    flex: 0 0 auto;
    margin: 0;
    color: var(--app-text-muted);
    font-size: var(--app-font-size-mono);
  }

  .notice {
    margin: 8px;
    color: var(--app-text-muted);
  }

  .detail {
    margin: 0 8px;
    color: var(--app-text-secondary);
    font-family: var(--app-font-mono);
    font-size: var(--app-font-size-mono);
    white-space: pre-wrap;
  }

  .stage {
    flex: 1 1 auto;
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 0;
  }

  /* 縮めるだけで、拡大はしない。市松模様は透過している所を見分けるため */
  img {
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
    background: repeating-conic-gradient(var(--app-bg-raised) 0 25%, var(--app-bg-surface) 0 50%) 0 0 / 16px 16px;
  }

  img.hidden {
    visibility: hidden;
  }

  audio {
    flex: 0 0 auto;
    width: 100%;
    max-width: 640px;
  }
</style>

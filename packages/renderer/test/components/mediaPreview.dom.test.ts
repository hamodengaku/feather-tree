import { fireEvent, render } from '@testing-library/svelte';
import { describe, expect, it } from 'vitest';
import type { MediaPreviewDto } from '@feathertree/ipc';
import MediaPreview from '../../src/components/MediaPreview.svelte';

const base: MediaPreviewDto = {
  path: 'a.png',
  kind: 'image',
  state: 'ok',
  url: 'ft-media://preview/1',
  bytes: 2048,
  width: 64,
  height: 32,
  detail: null,
};

describe('MediaPreview（決定 37）', () => {
  it('画像は読み込みが済むまで「読み込み中」で、寸法と大きさを添える', async () => {
    const { container } = render(MediaPreview, { props: { media: base } });
    const img = container.querySelector('img');
    expect(img?.getAttribute('src')).toBe(base.url);
    expect(container.textContent).toContain('64×32・2.0 KB');
    expect(container.textContent).toContain('読み込み中');
    if (img !== null) await fireEvent.load(img);
    expect(container.textContent).not.toContain('読み込み中');
  });

  it('読めなければ理由を出し、別のファイルに替われば読み直す', async () => {
    const { container, rerender } = render(MediaPreview, { props: { media: base } });
    const img = container.querySelector('img');
    if (img !== null) await fireEvent.error(img);
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toContain('表示・再生できませんでした');
    await rerender({ media: { ...base, url: 'ft-media://preview/2' } });
    expect(container.querySelector('img')?.getAttribute('src')).toBe('ft-media://preview/2');
  });

  it('音声は再生バーだけを出し、自動では再生しない', () => {
    const { container } = render(MediaPreview, {
      props: { media: { ...base, kind: 'audio', width: null, height: null } },
    });
    const audio = container.querySelector('audio');
    expect(audio?.hasAttribute('controls')).toBe(true);
    expect(audio?.hasAttribute('autoplay')).toBe(false);
    expect(container.querySelector('img')).toBeNull();
  });

  it('表示できない状態では、理由だけを出す', () => {
    const { container } = render(MediaPreview, {
      props: { media: { ...base, state: 'lfs-failed', url: null, bytes: null, width: null, height: null, detail: '<b>x</b>' } },
    });
    expect(container.textContent).toContain('Git LFS の実体を取り出せない');
    expect(container.querySelector('.detail')?.textContent).toBe('<b>x</b>');
    expect(container.querySelector('img')).toBeNull();
  });
});

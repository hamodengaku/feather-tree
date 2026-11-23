import { fireEvent, render, screen } from '@testing-library/svelte';
import { createRawSnippet, type ComponentProps } from 'svelte';
import { describe, expect, it, vi } from 'vitest';
import ConflictBar from '../../src/components/ConflictBar.svelte';

/*
 * コンフリクトの帯（components/ConflictBar.svelte）。Excel 差分モードと Unity モードが共通で使う。
 * 見るのは、印・取り消し・適用の出し分け、押せない状態、口が呼ばれること、差し込み口に渡したものが出る位置。
 * shell には頼らない部品なので、props だけで描く。
 */

const ABORT = 'マージをキャンセルする';

function show(props: Partial<ComponentProps<typeof ConflictBar>> = {}) {
  return render(ConflictBar, { props: { busy: false, ...props } });
}

function abortButton(): HTMLElement | null {
  return screen.queryByRole('button', { name: ABORT });
}

function applyButton(): HTMLElement | null {
  return screen.queryByRole('button', { name: '適用' });
}

const extra = (cls: string, text: string) => createRawSnippet(() => ({ render: () => `<span class="${cls}">${text}</span>` }));

describe('ConflictBar', () => {
  it('「コンフリクト」の印と、既定で取り消しのボタンを出す。印の title は渡したときだけ', () => {
    show();
    const region = screen.getByRole('region', { name: 'コンフリクトの解消' });
    const badge = region.querySelector('.badge');
    expect(badge?.textContent).toBe('コンフリクト');
    expect(badge?.hasAttribute('title')).toBe(false);
    expect(abortButton()?.getAttribute('title')).toBe('作業ツリーと index をマージを始める前に戻します（確認があります）');
  });

  it('印の title を渡せば出す', () => {
    show({ badgeTitle: 'ファイル全体でのみ採用できます' });
    expect(screen.getByText('コンフリクト').getAttribute('title')).toBe('ファイル全体でのみ採用できます');
  });

  it('showAbort が偽なら取り消しのボタンを出さない', () => {
    show({ showAbort: false });
    expect(abortButton()).toBeNull();
  });

  it('適用は口を渡したときだけ出す', () => {
    show();
    expect(applyButton()).toBeNull();
  });

  it('取り消し・適用を押すと、それぞれの口を呼ぶ。適用の title は渡したもの', async () => {
    const onabort = vi.fn();
    const onapply = vi.fn();
    show({ onabort, onapply, applyTitle: '作業ツリーに書き込みます' });

    expect(applyButton()?.getAttribute('title')).toBe('作業ツリーに書き込みます');
    await fireEvent.click(abortButton() as HTMLElement);
    await fireEvent.click(applyButton() as HTMLElement);
    expect(onabort).toHaveBeenCalledTimes(1);
    expect(onapply).toHaveBeenCalledTimes(1);
  });

  it('busy の間は取り消しも適用も押せない', () => {
    show({ busy: true, onabort: vi.fn(), onapply: vi.fn() });
    expect(abortButton()?.hasAttribute('disabled')).toBe(true);
    expect(applyButton()?.hasAttribute('disabled')).toBe(true);
  });

  it('applyDisabled なら適用だけが押せない（取り消しは押せる）', async () => {
    const onapply = vi.fn();
    show({ applyDisabled: true, onabort: vi.fn(), onapply });
    expect(applyButton()?.hasAttribute('disabled')).toBe(true);
    expect(abortButton()?.hasAttribute('disabled')).toBe(false);
    await fireEvent.click(applyButton() as HTMLElement);
    expect(onapply).not.toHaveBeenCalled();
  });

  it('差し込み口: afterBadge は印のすぐ後ろ、beforeAbort は取り消しのボタンの直前に出る', () => {
    show({ onapply: vi.fn(), afterBadge: extra('after', '未選択 2 件'), beforeAbort: extra('before', '採れない所 1 件') });
    const region = screen.getByRole('region', { name: 'コンフリクトの解消' });
    const order = [...region.children].map((el) => el.className.split(' ')[0] ?? '');
    expect(order).toEqual(['badge', 'after', 'spacer', 'before', 'abort', 'primary']);
    expect(screen.getByText('未選択 2 件')).toBeTruthy();
    expect(screen.getByText('採れない所 1 件')).toBeTruthy();
  });
});

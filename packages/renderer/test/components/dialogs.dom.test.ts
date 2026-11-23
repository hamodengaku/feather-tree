import { fireEvent, render, screen } from '@testing-library/svelte';
import { flushSync } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ConfirmDialog from '../../src/components/ConfirmDialog.svelte';
import MottoDialog from '../../src/components/MottoDialog.svelte';
import { shell } from '../../src/state/index.js';

/*
 * Modal を使うダイアログのうち、橋（window.ft）を呼ばずに描画できるもの。
 *
 * MottoDialog は props だけで動く。ConfirmDialog は shell（シングルトン）を読むが、
 * 読むのは pendingConfirmation という素の状態と、それを空にするだけの cancel / accept なので、
 * 状態を直接入れて確かめられる（橋は遅延解決なので、import しただけでは window を見ない）。
 * 終わったら必ず空に戻す（シングルトンなので次のテストへ漏れる）。
 */

describe('MottoDialog', () => {
  it('open が偽なら何も出さない', () => {
    render(MottoDialog, { props: { open: false, onclose: vi.fn() } });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('幕・板・Esc / Enter / Space のどれでも閉じる。ほかのキーでは閉じない', async () => {
    const onclose = vi.fn();
    const { container } = render(MottoDialog, { props: { open: true, onclose } });
    const dialog = screen.getByRole('dialog');
    expect(dialog.getAttribute('aria-labelledby')).toBe('motto-quote');
    expect(dialog.getAttribute('tabindex')).toBe('-1');

    await fireEvent.keyDown(dialog, { key: 'a' });
    expect(onclose).not.toHaveBeenCalled();

    await fireEvent.click(dialog);
    const backdrop = container.querySelector('.backdrop');
    if (backdrop === null) throw new Error('幕が無い');
    await fireEvent.click(backdrop);
    for (const key of ['Escape', 'Enter', ' ']) await fireEvent.keyDown(dialog, { key });
    expect(onclose).toHaveBeenCalledTimes(5);
  });
});

describe('ConfirmDialog', () => {
  afterEach(() => {
    shell.pendingConfirmation = null;
    flushSync();
  });

  function pending(recoverable: boolean, accept = vi.fn(async () => {})) {
    shell.pendingConfirmation = {
      confirmation: {
        action: 'delete-branch',
        title: '削除しますか',
        message: 'ブランチ x を削除します',
        confirmLabel: '削除',
        recoverable,
      },
      accept,
    };
    flushSync();
    return accept;
  }

  it('確認が無ければ何も出さない', () => {
    render(ConfirmDialog);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('alertdialog として見出しと本文を結び、取り消せない操作には注意書きを足す', () => {
    render(ConfirmDialog);
    pending(false);
    const dialog = screen.getByRole('alertdialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(document.getElementById(dialog.getAttribute('aria-labelledby') ?? '')?.textContent).toBe('削除しますか');
    expect(document.getElementById(dialog.getAttribute('aria-describedby') ?? '')?.textContent).toBe(
      'ブランチ x を削除します',
    );
    expect(dialog.textContent).toContain('この操作は取り消せません。');
  });

  it('幕を押すとキャンセル（承認は呼ばない）', async () => {
    const { container } = render(ConfirmDialog);
    const accept = pending(true);
    expect(screen.getByRole('alertdialog').textContent).not.toContain('この操作は取り消せません。');

    const backdrop = container.querySelector('.backdrop');
    if (backdrop === null) throw new Error('幕が無い');
    await fireEvent.click(backdrop);
    expect(shell.pendingConfirmation).toBeNull();
    expect(accept).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('承認のボタンで accept を呼んで閉じる', async () => {
    render(ConfirmDialog);
    const accept = pending(false);
    await fireEvent.click(screen.getByRole('button', { name: '削除' }));
    expect(accept).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
});

import { fireEvent, render, screen } from '@testing-library/svelte';
import { createRawSnippet, type ComponentProps } from 'svelte';
import { describe, expect, it, vi } from 'vitest';
import Modal from '../../src/components/Modal.svelte';

/*
 * ダイアログの器（Modal）。見るのは「何を渡したときだけ閉じるか」と role / aria-* の出し方。
 * 寸法や色は CSS なので、ここでは style 属性に渡した値が載るところまでを見る。
 */

/** 見出しと本文だけの中身。id は aria-labelledby / aria-describedby の行き先。 */
const body = createRawSnippet(() => ({
  render: () => '<div><h2 id="t">見出し</h2><p id="m">本文</p><button>押す</button></div>',
}));

function show(props: Partial<ComponentProps<typeof Modal>> = {}) {
  const result = render(Modal, { props: { labelledby: 't', children: body, ...props } });
  const backdrop = result.container.querySelector('.backdrop');
  if (backdrop === null) throw new Error('幕が描画されていない');
  return { ...result, backdrop };
}

describe('Modal', () => {
  it('中身を描画し、role と aria-* を付ける', () => {
    show({ describedby: 'm' });
    const dialog = screen.getByRole('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.getAttribute('aria-labelledby')).toBe('t');
    expect(dialog.getAttribute('aria-describedby')).toBe('m');
    expect(dialog.querySelector('#t')?.textContent).toBe('見出し');
    expect(screen.getByRole('button', { name: '押す' })).toBeTruthy();
  });

  it('渡さなかった aria-* は付けない。alertdialog と aria-busy は渡せば付く', () => {
    const { unmount } = show();
    const plain = screen.getByRole('dialog');
    expect(plain.hasAttribute('aria-describedby')).toBe(false);
    expect(plain.hasAttribute('aria-busy')).toBe(false);
    expect(plain.hasAttribute('tabindex')).toBe(false);
    unmount();

    show({ role: 'alertdialog', busy: true });
    expect(screen.getByRole('alertdialog').getAttribute('aria-busy')).toBe('true');
  });

  it('幕を押すと onbackdrop を呼ぶ。板の中を押しても呼ばない', async () => {
    const onbackdrop = vi.fn();
    const { backdrop } = show({ onbackdrop });

    await fireEvent.click(screen.getByRole('button', { name: '押す' }));
    await fireEvent.click(screen.getByRole('dialog'));
    expect(onbackdrop).not.toHaveBeenCalled();

    await fireEvent.click(backdrop);
    expect(onbackdrop).toHaveBeenCalledTimes(1);
  });

  it('onbackdrop を渡さなければ、幕を押しても何も起きない（閉じないダイアログ）', async () => {
    const onescape = vi.fn();
    const { backdrop } = show({ onescape });
    await fireEvent.click(backdrop);
    expect(onescape).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('onescape を渡したときだけ Esc で呼ぶ。ほかのキーでは呼ばない', async () => {
    const onescape = vi.fn();
    show({ onescape });
    await fireEvent.keyDown(window, { key: 'Enter' });
    expect(onescape).not.toHaveBeenCalled();
    await fireEvent.keyDown(window, { key: 'Escape' });
    expect(onescape).toHaveBeenCalledTimes(1);
  });

  it('onescape が無ければ Esc は素通しする（既定を潰さない）', async () => {
    show();
    const event = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });

  it('板そのものを押せる・キーを受けるダイアログ（focusable）', async () => {
    const onpanelclick = vi.fn();
    const onpanelkeydown = vi.fn();
    show({ onpanelclick, onpanelkeydown, focusable: true });
    const dialog = screen.getByRole('dialog');
    expect(dialog.getAttribute('tabindex')).toBe('-1');
    expect(dialog.classList.contains('clickable')).toBe(true);

    await fireEvent.click(dialog);
    await fireEvent.keyDown(dialog, { key: ' ' });
    expect(onpanelclick).toHaveBeenCalledTimes(1);
    expect(onpanelkeydown).toHaveBeenCalledTimes(1);
  });

  it('autofocus なら開いた瞬間に板へ焦点を移す', () => {
    show({ autofocus: true });
    expect(document.activeElement).toBe(screen.getByRole('dialog'));
  });

  it('寸法は props の値を style に載せる。渡さなければ載せない（CSS の既定に任せる）', () => {
    const { unmount } = show({ width: 'min(640px, 92vw)', maxHeight: '90vh', padding: '22px 26px', column: true });
    const dialog = screen.getByRole('dialog');
    expect(dialog.style.getPropertyValue('--modal-width')).toBe('min(640px, 92vw)');
    expect(dialog.style.getPropertyValue('--modal-max-height')).toBe('90vh');
    expect(dialog.style.getPropertyValue('--modal-padding')).toBe('22px 26px');
    expect(dialog.style.getPropertyValue('--modal-height')).toBe('');
    expect(dialog.classList.contains('column')).toBe(true);
    unmount();

    show();
    const plain = screen.getByRole('dialog');
    expect(plain.getAttribute('style') ?? '').toBe('');
    expect(plain.classList.contains('column')).toBe(false);
  });
});

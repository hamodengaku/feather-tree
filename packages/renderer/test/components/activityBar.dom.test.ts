import { afterEach, describe, expect, it, vi } from 'vitest';
import { MODES } from '../../src/state/modes.js';
import { settle, start, stop, type TestingLibrary } from './harness.js';

/*
 * 縦帯（components/ActivityBar.svelte）。見るのは、モードの登録表（state/modes.ts の MODES）のモードが
 * 登録表の順に並び、押すとそのモードに替わる（押した側だけが押し込まれた見た目になる）こと。
 */

afterEach(stop);

/** 読み直した testing-library（harness.ts の注記）。テストごとに start() が入れ替える。 */
let tl: TestingLibrary;

async function show() {
  const booted = await start();
  tl = booted.tl;
  const { default: ActivityBar } = await import('../../src/components/ActivityBar.svelte');
  const onopenoptions = vi.fn();
  tl.render(ActivityBar, { props: { optionsOpen: false, onopenoptions } });
  await settle();
  return { ...booted, onopenoptions };
}

/** モード切替のボタン（title がモードの登録表のツールチップ）。 */
function modeButtons(): HTMLElement[] {
  const titles = new Set(MODES.map((m) => m.title));
  return tl.screen.getAllByRole('button').filter((b) => titles.has(b.getAttribute('title') ?? ''));
}

describe('ActivityBar', () => {
  it('登録表のモードを、登録表の順に 1 つずつ並べる。いまのモードだけが押し込まれている', async () => {
    await show();
    const buttons = modeButtons();
    expect(buttons.map((b) => b.getAttribute('title'))).toEqual(MODES.map((m) => m.title));
    expect(buttons.map((b) => b.getAttribute('aria-pressed'))).toEqual(MODES.map((m) => String(m.id === 'diff')));
  });

  it('ボタンを押すとそのモードに替わり、レイアウトに保存される', async () => {
    const { shell, fake } = await show();
    for (const target of ['log', 'stash-list', 'stash', 'diff'] as const) {
      const title = MODES.find((m) => m.id === target)?.title ?? '';
      await tl.fireEvent.click(tl.screen.getByTitle(title));
      await settle();
      expect(shell.viewMode).toBe(target);
      expect(fake.last('layout.update')).toMatchObject({ patch: { viewMode: target } });
      expect(tl.screen.getByTitle(title).getAttribute('aria-pressed')).toBe('true');
      expect(modeButtons().filter((b) => b.getAttribute('aria-pressed') === 'true')).toHaveLength(1);
    }
  });

  it('設定のボタンは渡された口を呼ぶ', async () => {
    const { onopenoptions } = await show();
    await tl.fireEvent.click(tl.screen.getByTitle('設定'));
    expect(onopenoptions).toHaveBeenCalledTimes(1);
  });
});

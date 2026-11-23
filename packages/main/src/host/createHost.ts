import { randomUUID } from 'node:crypto';
import { createDispatcher, type Dispatcher } from '@feathertree/base-contract';
import { contract, createBridge, type Bridge, type Contract, type FtErrorDto } from '@feathertree/ipc';
import { toErrorDto } from '../errors.js';
import { appHandlers } from '../features/app.js';
import { branchHandlers } from '../features/branch.js';
import { cloneHandlers } from '../features/clone.js';
import { diagnosticsHandlers } from '../features/diagnostics.js';
import { diffHandlers } from '../features/diff.js';
import { excelHandlers } from '../features/excel.js';
import { logHandlers } from '../features/log.js';
import { remoteHandlers } from '../features/remote.js';
import { sessionHandlers } from '../features/session.js';
import { layoutHandlers, settingsHandlers } from '../features/settings.js';
import { shellHandlers } from '../features/shell.js';
import { stashHandlers } from '../features/stash.js';
import { statusHandlers } from '../features/status.js';
import { unityHandlers } from '../features/unity.js';
import { updateFeature } from '../features/update.js';
import { worktreeHandlers } from '../features/worktree.js';
import { AbortRegistry, createCtx, createHostTools, type Ctx, type HostDeps } from './host.js';

export interface AppHost {
  /** 下回り（ipcMain）へつなぐ窓口。チャネル名と生の入力で呼ぶ。 */
  readonly dispatcher: Dispatcher<Contract, FtErrorDto, Ctx>;
  /**
   * 契約どおりの橋を、下回りを通さずに窓口へ直結したもの。
   * テストはこれで「renderer が呼ぶのと同じ形」を Electron なしで確かめる。
   */
  readonly api: Bridge;
  /**
   * 走行中の呼び出しを全部中止する（アプリの終了時）。**契約には載せない**
   * ——renderer から「全部止める」を撃てる必要は無い。これを呼ばずに終了すると、クローン中の git が
   * 孤児として残り、クローン先のフォルダが「使用中」でエクスプローラから削除できなくなる。
   */
  abortAll(): void;
  /** 起動時の更新確認（決定 29）。本体ウィンドウの表示後に呼ぶ。 */
  runStartupUpdateCheck(): Promise<void>;
}

/** 入力にセッション id があれば、その呼び出しはそのタブのもの（タブを閉じたら止める）。 */
function sessionKeyOf(input: unknown): string {
  if (typeof input === 'object' && input !== null) {
    const session = (input as { readonly session?: unknown }).session;
    if (typeof session === 'string' && session.length > 0) return session;
  }
  return AbortRegistry.GLOBAL;
}

/**
 * main の窓口を組み立てる（docs/08-refactor-plan.md 4.3）。
 *
 * 契約に載っている呼び出しは、**すべて同じ道を通る**:
 * 形の検査（契約のスキーマ）→ 中止の口の発行 → ハンドラ → Result。
 * 機能ごとのハンドラは `features/` にあり、ここは並べて登録するだけ。
 */
export function createHost(deps: HostDeps): AppHost {
  const aborts = new AbortRegistry();
  const host = createHostTools(deps, aborts);

  const dispatcher = createDispatcher<Contract, FtErrorDto, Ctx>(contract, {
    begin(info, input) {
      const slot = aborts.acquire(sessionKeyOf(input));
      return { ctx: createCtx(slot.signal, info.confirmed), end: slot.release };
    },
    mapError: toErrorDto,
    invalidInput: (detail) => ({ kind: 'invalid-input', message: '入力の形式が不正です。', detail }),
    newToken: () => randomUUID(),
  });

  const update = updateFeature(host);

  dispatcher.register('app', appHandlers(host));
  dispatcher.register('settings', settingsHandlers(host));
  dispatcher.register('layout', layoutHandlers(host));
  dispatcher.register('session', sessionHandlers(host));
  dispatcher.register('clone', cloneHandlers(host));
  dispatcher.register('status', statusHandlers(host));
  dispatcher.register('worktree', worktreeHandlers(host));
  dispatcher.register('diff', diffHandlers(host));
  dispatcher.register('unity', unityHandlers(host));
  dispatcher.register('excel', excelHandlers(host));
  dispatcher.register('log', logHandlers(host));
  dispatcher.register('branch', branchHandlers(host));
  dispatcher.register('stash', stashHandlers(host));
  dispatcher.register('remote', remoteHandlers(host));
  dispatcher.register('shell', shellHandlers(host));
  dispatcher.register('diagnostics', diagnosticsHandlers(host));
  dispatcher.register('update', update.handlers);

  // 型で強制されているが、契約と登録の食い違いは起動時にも確かめる（機能の登録そのものを忘れた場合）
  const missing = dispatcher.missing();
  if (missing.length > 0) throw new Error('ハンドラの無い呼び出しがあります: ' + missing.join(', '));

  const api = createBridge({
    invoke: (channel, input) => dispatcher.dispatch(channel, input),
    // 通知は main から renderer への一方向。直結の橋では購読する相手がいない
    subscribe: () => () => undefined,
  });

  return {
    dispatcher,
    api,
    abortAll: () => aborts.abortAll(),
    runStartupUpdateCheck: () => update.runStartupCheck(),
  };
}

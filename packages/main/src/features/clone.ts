import { stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { gitNotFoundHint, type CloneStage } from '@feathertree/core';
import type { CloneOutcomeDto } from '@feathertree/ipc';
import { HandlerError } from '../errors.js';
import type { Ctx, Host } from '../host/host.js';
import { rememberOpened, rememberSshKey } from '../host/repositories.js';
import { assertAbsolutePathSetting, hasControlChar } from '../host/validation.js';
import { createProgressThrottle } from './progressThrottle.js';
import type { Handlers } from './types.js';

/** クローンの進捗を renderer へ送る間隔（docs/01-architecture.md 6 章）。 */
const CLONE_PROGRESS_INTERVAL_MS = 200;

interface CloneInput {
  readonly url: string;
  readonly parentDir: string;
  readonly name: string;
  readonly mode: 'normal' | 'shallow' | 'large';
  readonly sshKeyPath?: string | null;
}

/**
 * クローンの入力の検証（対応表 #37）。renderer の値を git へ素通しにしない。
 *
 * URL は git に `--` の後ろで渡すのでオプションにはならないが、`-` 始まりはここでも弾いて二重に塞ぐ。
 * フォルダ名は 1 階層に限る（区切りを許すと保存先の外へ作れてしまう）。
 * 保存先が空かどうかは見ない。それは git 自身が判定してエラーにする（アプリ都合の事前チェックを挟まない）。
 *
 * 文言は入力ダイアログにそのまま出るので、形の検査（契約のスキーマ）より先には断らない作りにしてある
 * （空の URL は「URL を入力してください。」と言う）。
 */
async function guardClone(req: CloneInput): Promise<Required<CloneInput>> {
  const reject = (message: string): never => {
    throw new HandlerError({ kind: 'internal', message });
  };
  const url = req.url.trim();
  const parentDir = req.parentDir.trim();
  const name = req.name.trim();

  if (url.length === 0) reject('URL を入力してください。');
  if (url.startsWith('-') || hasControlChar(url)) reject('URL が正しくありません。');
  if (name.length === 0) reject('フォルダ名を入力してください。');
  if (name === '.' || name === '..' || /[\\/:*?"<>|]/.test(name) || hasControlChar(name) || /[. ]$/.test(name)) {
    reject('フォルダ名に使えない文字が含まれています。');
  }
  if (!isAbsolute(parentDir)) reject('保存先フォルダは絶対パスで指定してください。');
  const info = await stat(parentDir).catch(() => null);
  if (info === null || !info.isDirectory()) reject('保存先フォルダが見つかりません。');

  // SSH 鍵は任意。指定するなら絶対パス（理由は assertAbsolutePathSetting と同じ）
  const sshKeyPath = req.sshKeyPath ?? null;
  assertAbsolutePathSetting('SSH 秘密鍵のパス', sshKeyPath);

  return { url, parentDir, name, mode: req.mode, sshKeyPath };
}

/**
 * クローン（決定 9 / 対応表 #37〜#41 → #1）。
 *
 * git の失敗・中止・git が無いことは例外にせず、結果（ヒント・生ログ）で返す。
 * 例外になるのは入力の不備と、二重の実行だけ。
 */
export function cloneHandlers(host: Host): Handlers<'clone'> {
  const { deps } = host;

  /** 進捗の opId の連番。クローンは同時に 1 本だけだが、遅れて届いた通知の出所は区別しておく。 */
  let seq = 0;
  /** 実行中のクローンの中止口。null なら実行中でない。 */
  let running: AbortController | null = null;
  /** クローンの席（同時に 1 本だけ）。入力の検証を待っている間も true。 */
  let seated = false;

  const run = async (valid: Required<CloneInput>, ctx: Ctx): Promise<CloneOutcomeDto> => {
    const sessions = deps.sessions();
    if (sessions === null) {
      return {
        result: 'failed',
        cancelled: false,
        session: null,
        target: join(valid.parentDir, valid.name),
        stages: [],
        hints: [gitNotFoundHint()],
        followUps: [],
        log: '',
      };
    }

    seq += 1;
    const opId = 'clone:' + String(seq);
    // 「キャンセル」と、窓口の中止（アプリの終了）のどちらでも止まるようにする
    const controller = new AbortController();
    const relay = (): void => controller.abort();
    ctx.signal.addEventListener('abort', relay, { once: true });
    running = controller;
    const throttle = createProgressThrottle<CloneStage[]>(
      (stages) => deps.emit('cloneProgress', { opId, stages }),
      CLONE_PROGRESS_INTERVAL_MS,
    );
    try {
      const outcome = await sessions.clone(valid, (stages, urgent) => throttle.push(stages, urgent), controller.signal);
      const session = outcome.session === null ? null : await rememberOpened(deps, sessions, outcome.session);
      /*
       * クローンに使った鍵を、そのリポジトリの設定として引き継ぐ（決定 9 の追記）。
       * タブが立った（= リポジトリができた）ときだけ。失敗したクローンの行き先に
       * 鍵の登録だけ残っても意味が無い。
       */
      if (outcome.session !== null && valid.sshKeyPath !== null) {
        await rememberSshKey(deps, outcome.session.root, valid.sshKeyPath);
      }
      return {
        result: outcome.result,
        cancelled: outcome.cancelled,
        session,
        target: outcome.target,
        stages: outcome.stages,
        hints: outcome.hints,
        followUps: outcome.followUps,
        log: outcome.log,
      };
    } finally {
      // 結果に最終の段階表が載るので、溜まった途中の値は捨てる
      throttle.dispose();
      ctx.signal.removeEventListener('abort', relay);
      running = null;
    }
  };

  return {
    pickDirectory: () => deps.pickDirectory(),

    run: async (input, ctx) => {
      /*
       * 同時に 1 本だけ。**入力の検証（非同期）より前に、同期的に席を取る。**
       * 検証の後で空きを見ると、検証を待っている間に来た 2 本目が空きを見てしまう。
       */
      if (seated) throw new HandlerError({ kind: 'internal', message: 'クローンを実行中です。' });
      seated = true;
      try {
        return await run(await guardClone(input), ctx);
      } finally {
        seated = false;
      }
    },

    cancel: () => {
      running?.abort();
      return null;
    },
  };
}

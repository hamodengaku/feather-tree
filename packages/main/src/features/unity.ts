import { unityConflictToken, type CommitFileSource, type UnityHandle } from '@feathertree/core';
import { HandlerError } from '../errors.js';
import type { Host } from '../host/host.js';
import type { Handlers } from './types.js';

/**
 * 抱えている Prefab / シーンを手放す（決定 32 / F-1）。
 * 100MB 級のシーンを 2 側ぶん掴んだまま他のモードで作業されると、見ていないもののためにヒープを食い続ける。
 * **いつ手放すかは renderer が決める**（Unity モードを離れたとき）。main は画面のモードを読まない。
 */
function releaseUnityViews(host: Host): void {
  for (const session of host.deps.sessions()?.all() ?? []) session.releaseUnityView();
}

interface ViewInput {
  readonly session: string;
  readonly path: string;
  readonly staged: boolean;
  readonly commit?: CommitFileSource | undefined;
}

/** Unity 差分（決定 32）。 */
export function unityHandlers(host: Host): Handlers<'unity'> {
  /** 作業ツリーのビューか、コミットのビュー（決定 38）。持っていればそれを返す。 */
  const viewOf = ({ session, path, staged, commit }: ViewInput, signal: AbortSignal): Promise<UnityHandle> => {
    const target = host.session(session);
    host.inRoot(target, path);
    if (commit === undefined) return target.getUnityView(path, staged, signal);
    if (commit.origPath !== null) host.inRoot(target, commit.origPath);
    return target.getUnityCommitView(path, commit, signal);
  };

  return {
    /*
     * **概要だけを返す。** ヒエラルキーは getPage で小分けに、プロパティの表は getNode で 1 ノードずつ取る。
     * 全部を 1 回で送ると、構造化クローンは同期なので main も画面も止まる（決定 36）。
     */
    getView: async (input, ctx) => {
      const view = await viewOf(input, ctx.signal);
      const { format, stageable, refusal, changedNodeCount, pages, conflict, anim } = view.head;
      return {
        view: view.id,
        path: view.path,
        staged: view.staged,
        format,
        stageable,
        refusal,
        changedNodeCount,
        pages,
        conflict:
          conflict === null
            ? null
            : {
                ours: conflict.ours,
                theirs: conflict.theirs,
                worktreeHasMarkers: conflict.worktreeHasMarkers,
                resolvable: conflict.resolvable,
                token: unityConflictToken(view),
                units: conflict.units,
              },
        anim,
      };
    },

    getPage: ({ session, view, page }) => {
      const found = host.session(session).unityViewById(view);
      if (found === null) throw new HandlerError({ kind: 'cancelled', message: 'ビューが新しくなりました。' });
      return found.page(page);
    },

    /*
     * `.anim` の選んだキー 1 つ（決定 32 の 2026-11-26 追記）。getNode と同じく、ここで初めてキーの中身を開き、
     * ステージの座標もここで計算して載せる（renderer は既存の stageHunks / unstageHunks に流すだけ）。
     */
    getKey: async ({ curveId, key, ...input }, ctx) => {
      const view = await viewOf(input, ctx.signal);
      const detail = await view.key(curveId, key);
      if (detail === null) return null;
      return {
        curveId,
        key,
        time: detail.timeText,
        rows: detail.rows.map((row) => ({
          key: row.key,
          before: row.before,
          after: row.after,
          state: row.state,
          selection: null,
          alsoStages: 0,
        })),
        selection: detail.selection,
        alsoStages: detail.alsoStages,
      };
    },

    /*
     * 選んだ 1 ノードのプロパティ表。ここで初めて本体のパースとフローの分解が走る（作業スレッドの中で）。
     *
     * ステージの座標も**そこで計算して載せる**ので、renderer は既存の
     * stageHunks / unstageHunks にそのまま流せる。新しいステージ用の口は増やさない
     * （パッチ本体を renderer から受け取らない決定はそのまま保たれる）。
     */
    getNode: async ({ nodeId, ...input }, ctx) => {
      const view = await viewOf(input, ctx.signal);
      const detail = await view.node(nodeId);
      if (detail === null) return null;
      return {
        nodeId,
        rows: detail.rows.map((entry) => ({
          key: entry.row.key,
          before: entry.row.before,
          after: entry.row.after,
          state: entry.row.state,
          selection: entry.selection,
          alsoStages: entry.alsoStages,
        })),
        selection: detail.selection,
      };
    },

    /*
     * guid -> スクリプト名    /*
     * guid -> スクリプト名 / Prefab 名の索引（要件 11）。**git は 0 プロセス。**
     * 数千の `.meta` を読むので、ファイルを選ぶたびに自動で走らせてよい処理ではない
     * （CLAUDE.md「ファイル I/O が非常に遅い」）。
     */
    indexScripts: async ({ session }, ctx) => {
      const index = await host.session(session).indexUnityScripts(ctx.signal);
      return { resolved: index.names.size };
    },

    /*
     * GameObject 単位の解消の書き出し（画面の「適用」）。**git は 0 プロセス。index には触れない。**
     *
     * 共通の門（パス文字列・実体パス・スナップショットで未マージ）に加えて、
     * 合言葉で「画面が見ているビュー＝今のキャッシュ」を確かめる。本文は受け取らず、
     * 受け取るのは単位の id と側だけ（単位は計画に載っているものしか受け付けない）。
     */
    resolveConflict: async ({ session, path, token, choices: picked }, ctx) => {
      const target = host.session(session);
      const gated = await host.conflictTarget(target, path);
      const view = target.unityConflictByToken(path, token);
      const conflict = view?.head.conflict ?? null;
      if (view === null || conflict === null || !conflict.resolvable) {
        throw new HandlerError({
          kind: 'diff-stale',
          message: '表示中の Prefab の比較が古くなっています。取り直してください。',
        });
      }
      const units = new Set(conflict.units);
      const choices = new Map<string, 'ours' | 'theirs'>();
      for (const choice of picked) {
        if (!units.has(choice.unit)) {
          throw new HandlerError({ kind: 'internal', message: '適用の指定が不正です。' });
        }
        choices.set(choice.unit, choice.side);
      }
      // 手で編集した（自分側・相手側・前回の書き出しのどれとも違う）なら、黙って消さない。
      // 判定は全形式で共通の骨格が持ち、確認が要るときだけここへ聞きに来る（書き込みの列に並ぶ前）
      const revs = await target.resolveUnityConflict(gated, view, choices, {
        signal: ctx.signal,
        confirm: (action) => ctx.requireConfirmed(action),
      });
      return { revs };
    },

    release: () => {
      releaseUnityViews(host);
      return null;
    },
  };
}

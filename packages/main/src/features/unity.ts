import { animKeyFor, rowsFor, selectionForNode, unityConflictToken, type UnityView } from '@feathertree/core';
import type { UnityAnimDto, UnityAnimMarkDto, UnityConflictDto } from '@feathertree/ipc';

const MARK_CHAR: Readonly<Record<UnityAnimMarkDto, string>> = { same: 's', changed: 'c', added: 'a', removed: 'r' };

/**
 * `.anim` のドープシートの材料を DTO にする。**キーは時刻と印だけ**（中身は getKey で 1 つずつ）。
 * 印は 1 文字 1 キーの文字列にする（数十万キーでも構造化クローンが軽いように）。
 */
function toUnityAnimDto(view: UnityView): UnityAnimDto | null {
  const anim = view.anim;
  if (anim === null) return null;
  return {
    summary: anim.summary,
    curves: anim.curves.map((curve) => ({
      id: curve.id,
      kind: curve.kind,
      path: curve.path,
      attribute: curve.attribute,
      mark: curve.mark,
      times: curve.keys.map((k) => (Number.isFinite(k.time) ? k.time : null)),
      marks: curve.keys.map((k) => MARK_CHAR[k.mark]).join(''),
    })),
  };
}
import { HandlerError } from '../errors.js';
import type { Host } from '../host/host.js';
import type { Handlers } from './types.js';

/** 未マージビューの付帯情報を DTO にする。計画は単位と「違うノード」だけに絞る（全ノードは送らない）。 */
function toUnityConflictDto(view: UnityView): UnityConflictDto | null {
  const conflict = view.conflict;
  if (conflict === null) return null;
  const plan = conflict.plan;
  const entries: UnityConflictDto['entries'][number][] = [];
  if (plan !== null) {
    for (const [anchor, resolution] of plan.docs) {
      entries.push({
        id: anchor,
        unit: plan.unitOf.get(anchor) ?? anchor,
        auto: resolution === 'conflict' ? null : resolution,
      });
    }
  }
  return {
    ours: conflict.ours,
    theirs: conflict.theirs,
    worktreeHasMarkers: conflict.worktreeHasMarkers,
    resolvable: plan !== null,
    token: unityConflictToken(view),
    units: plan?.conflictUnits ?? [],
    entries,
  };
}

/**
 * 抱えている Prefab / シーンを手放す（決定 32 / F-1）。
 * 100MB 級のシーンを 2 側ぶん掴んだまま他のモードで作業されると、見ていないもののためにヒープを食い続ける。
 * **いつ手放すかは renderer が決める**（Unity モードを離れたとき）。main は画面のモードを読まない。
 */
function releaseUnityViews(host: Host): void {
  for (const session of host.deps.sessions()?.all() ?? []) session.releaseUnityView();
}

/** Unity 差分（決定 32）。 */
export function unityHandlers(host: Host): Handlers<'unity'> {
  return {
    /*
     * **ヒエラルキーだけを返す。** プロパティの表は getNode で 1 ノードずつ取る。
     * 全ノードの全行を 1 回で送ると、構造化クローンは同期なので画面が数秒止まる。
     */
    getView: async ({ session, path, staged }, ctx) => {
      const target = host.session(session);
      host.inRoot(target, path);
      const view = await target.getUnityView(path, staged, ctx.signal);
      return {
        path: view.path,
        staged: view.staged,
        format: view.format,
        nodes: view.nodes,
        stageable: view.stageable,
        refusal: view.refusal,
        changedNodeCount: view.nodes.reduce((n, node) => (node.mark === 'same' ? n : n + 1), 0),
        conflict: toUnityConflictDto(view),
        anim: toUnityAnimDto(view),
      };
    },

    /*
     * `.anim` の選んだキー 1 つ（決定 32 の 2026-11-26 追記）。getNode と同じく、ここで初めてキーの中身を開き、
     * ステージの座標もここで計算して載せる（renderer は既存の stageHunks / unstageHunks に流すだけ）。
     */
    getKey: async ({ session, path, staged, curveId, key }, ctx) => {
      const target = host.session(session);
      host.inRoot(target, path);
      const view = await target.getUnityView(path, staged, ctx.signal);
      const detail = animKeyFor(view, curveId, key);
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
     * 選んだ 1 ノードのプロパティ表。ここで初めて本体のパースとフローの分解が走る。
     *
     * ステージの座標も**ここで計算して載せる**ので、renderer は既存の
     * stageHunks / unstageHunks にそのまま流せる。新しいステージ用の口は増やさない
     * （パッチ本体を renderer から受け取らない決定はそのまま保たれる）。
     */
    getNode: async ({ session, path, staged, nodeId }, ctx) => {
      const target = host.session(session);
      host.inRoot(target, path);
      const view = await target.getUnityView(path, staged, ctx.signal);
      const rows = rowsFor(view, nodeId);
      if (rows.length === 0) return null;
      return {
        nodeId,
        rows: rows.map((entry) => ({
          key: entry.row.key,
          before: entry.row.before,
          after: entry.row.after,
          state: entry.row.state,
          selection: entry.selection,
          alsoStages: entry.alsoStages,
        })),
        selection: selectionForNode(view, nodeId),
      };
    },

    /*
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
      const plan = view?.conflict?.plan ?? null;
      if (view === null || plan === null) {
        throw new HandlerError({
          kind: 'diff-stale',
          message: '表示中の Prefab の比較が古くなっています。取り直してください。',
        });
      }
      const choices = new Map<string, 'ours' | 'theirs'>();
      for (const choice of picked) {
        if (!plan.conflictSet.has(choice.unit)) {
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

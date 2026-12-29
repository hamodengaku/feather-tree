import type {
  Bridge,
  Result,
  UnityAnimCurveDto,
  UnityConflictEntryDto,
  UnityNodeDto,
  UnityViewDto,
} from '@feathertree/ipc';

/**
 * Unity のビューを、小分けに取って 1 つに組み直す（決定 36）。
 *
 * 1 回で受け取ると、大きなシーンでは main も画面も止まる。1 枚ごとに IPC の往復が入るので、
 * その間に描画と操作が割り込める。**全部そろうまで返さない**（途中まで出すと、選択や開閉の初期値が決まらない）。
 * 別のファイルへ移ったら（`signal`）、続きは取らない。
 */
export async function loadUnityView(
  api: Bridge,
  input: {
    readonly session: string;
    readonly path: string;
    readonly staged: boolean;
    readonly commit?: { readonly oid: string; readonly origPath: string | null };
  },
  signal: AbortSignal,
): Promise<Result<UnityViewDto>> {
  const head = await api.unity.getView(input);
  if (!head.ok) return head;
  const { view, pages, conflict, anim, ...rest } = head.value;

  const nodes: UnityNodeDto[] = [];
  const entries: UnityConflictEntryDto[] = [];
  const curves: UnityAnimCurveDto[] = [];
  for (let page = 0; page < pages; page += 1) {
    if (signal.aborted) return { ok: false, error: { kind: 'cancelled', message: '別のファイルへ移りました。' } };
    const next = await api.unity.getPage({ session: input.session, view, page });
    if (!next.ok) return next;
    // 十数万件を 1 度に引数へ展開しない（1 枚は数千件なので展開してよい）
    nodes.push(...next.value.nodes);
    entries.push(...next.value.entries);
    curves.push(...next.value.curves);
  }

  return {
    ok: true,
    value: {
      ...rest,
      nodes,
      conflict: conflict === null ? null : { ...conflict, entries },
      anim: anim === null ? null : { ...anim, curves },
    },
  };
}

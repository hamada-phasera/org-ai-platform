/**
 * As-Is 業務グラフ（docs/design/dynamic-workflow.md §3.4）。聞き取りの文章から LLM が抽出する「今のやり方」の図。
 *
 * - 点は 6 種（役割・作業・道具・情報・痛み・きっかけ）、線は 7 種（performs / uses / reads / writes / next / hurts / starts）。
 *   値は ontology/org.json の `workElementKind` `workRelation` とテストで突き合わせる。
 * - すべて `.strict()`。上限（点 40・線 80・ラベル 20 字）を超えたら「業務を分けてください」。
 * - 根拠（evidence）は伏せ字済みの文章の中の引用。**引用が文章に無い点は機械的に「推測」**にする（`evidenceIssues`）。
 *   LLM に「嘘をつくな」と頼まず、照合で落とす（PR #5 の Verify の考え方）。
 * - 業務の良し悪しはここで判断しない（形と欠けだけを見る）。
 */
import { z } from 'zod';
import { hasControlChars } from './pages-plan';
import { FLOW_DEPARTMENTS } from './flows';

// ── 語彙（ontology/org.json と突き合わせる） ─────────────────────────

/** 点の種類（ontology の scheme `workElementKind`） */
export const WORK_ELEMENT_KINDS = ['role', 'task', 'tool', 'info', 'pain', 'trigger'] as const;
export type WorkElementKind = (typeof WORK_ELEMENT_KINDS)[number];

export const WORK_ELEMENT_KIND_LABEL: Record<WorkElementKind, string> = {
  role: '役割',
  task: '作業',
  tool: '道具',
  info: '情報',
  pain: '痛み',
  trigger: 'きっかけ',
};

/** 線の種類（ontology の scheme `workRelation`） */
export const WORK_RELATIONS = ['performs', 'uses', 'reads', 'writes', 'next', 'hurts', 'starts'] as const;
export type WorkRelation = (typeof WORK_RELATIONS)[number];

export const WORK_RELATION_LABEL: Record<WorkRelation, string> = {
  performs: '担う',
  uses: '使う',
  reads: '読む',
  writes: '書く',
  next: '次に',
  hurts: '困らせる',
  starts: '始める',
};

/** 線ごとの元と先の種類 */
export const WORK_RELATION_ENDS: Record<WorkRelation, { from: WorkElementKind; to: WorkElementKind }> = {
  performs: { from: 'role', to: 'task' },
  uses: { from: 'task', to: 'tool' },
  reads: { from: 'task', to: 'info' },
  writes: { from: 'task', to: 'info' },
  next: { from: 'task', to: 'task' },
  hurts: { from: 'pain', to: 'task' },
  starts: { from: 'trigger', to: 'task' },
};

export const WORK_TASK_FREQUENCIES = ['per_event', 'daily', 'weekly', 'monthly', 'rare'] as const;
export const WORK_PAIN_SEVERITIES = ['low', 'medium', 'high'] as const;

export const WORK_GRAPH_LIMITS = {
  maxNodes: 40,
  maxEdges: 80,
  labelMax: 20,
  /** 根拠の引用（伏せ字済み文章の一部） */
  evidenceMax: 200,
} as const;

/** 上限を超えたときの文言（画面にそのまま出す） */
export const WORK_GRAPH_TOO_LARGE_MESSAGE = '業務が大きすぎます。業務を分けてから、もう一度入れてください。';

// ── スキーマ ─────────────────────────────────────────────

const CONTROL_MSG = '制御文字は使えません';
const L = WORK_GRAPH_LIMITS;

/** 点の ID: 英小文字で始まる英小文字・数字・_（1〜32 文字） */
export const WORK_NODE_ID_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;

const line = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((v) => !hasControlChars(v), CONTROL_MSG);

const nodeId = z.string().regex(WORK_NODE_ID_PATTERN, '点の ID は英小文字で始まる英小文字・数字・_（1〜32 文字）');

const nodeBase = { id: nodeId, label: line(L.labelMax), evidence: line(L.evidenceMax) };

export const workGraphNodeSchema = z.discriminatedUnion('kind', [
  z
    .object({
      ...nodeBase,
      kind: z.literal('role'),
      /** 承認の minRole の初期値に使う */
      orgRole: z.enum(['OWNER', 'ADMIN', 'MEMBER']).optional(),
      /** 部署の初期値に使う */
      department: z.enum(FLOW_DEPARTMENTS).optional(),
    })
    .strict(),
  z.object({ ...nodeBase, kind: z.literal('task'), frequency: z.enum(WORK_TASK_FREQUENCIES).optional() }).strict(),
  z.object({ ...nodeBase, kind: z.literal('tool') }).strict(),
  z.object({ ...nodeBase, kind: z.literal('info') }).strict(),
  z.object({ ...nodeBase, kind: z.literal('pain'), severity: z.enum(WORK_PAIN_SEVERITIES).optional() }).strict(),
  z.object({ ...nodeBase, kind: z.literal('trigger') }).strict(),
]);

export const workGraphEdgeSchema = z.object({ from: nodeId, to: nodeId, rel: z.enum(WORK_RELATIONS) }).strict();

const baseWorkGraphSchema = z
  .object({
    nodes: z.array(workGraphNodeSchema).min(1).max(L.maxNodes, WORK_GRAPH_TOO_LARGE_MESSAGE),
    edges: z.array(workGraphEdgeSchema).max(L.maxEdges, WORK_GRAPH_TOO_LARGE_MESSAGE),
    /** 根拠が文章に無かった点の ID（「推測」の印。`markInferred` が付ける） */
    inferred: z.array(nodeId).max(L.maxNodes).optional(),
  })
  .strict();

export type WorkGraph = z.infer<typeof baseWorkGraphSchema>;
export type WorkGraphNode = z.infer<typeof workGraphNodeSchema>;
export type WorkGraphEdge = z.infer<typeof workGraphEdgeSchema>;

/** 形とグラフの構造（`checkWorkGraph` の error）まで見るスキーマ。欠け（gap）は通す */
export const workGraphSchema = baseWorkGraphSchema.superRefine((g, ctx) => {
  for (const issue of checkWorkGraph(g)) {
    if (issue.level === 'error') ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
  }
});

// ── 検査 ──────────────────────────────────────────────────

export interface WorkGraphIssue {
  /** error = 保存できない（構造が壊れている）／ gap = 欠け（聞き返しのフォームで 1 回だけ聞く） */
  level: 'error' | 'gap';
  path: (string | number)[];
  message: string;
  nodeId?: string;
}

/**
 * 業務グラフの構造の検査。問題が無ければ空配列。
 * - error: ID の重複、線の端が無い、線の元と先の種類が違う、自分に戻る線、同じ線の重複、`inferred` の ID が無い
 * - gap: 役割の無い作業、どの作業かわからない痛み、何も始めないきっかけ
 */
export function checkWorkGraph(graph: Pick<WorkGraph, 'nodes' | 'edges' | 'inferred'>): WorkGraphIssue[] {
  const issues: WorkGraphIssue[] = [];
  const byId = new Map<string, WorkGraphNode>();
  graph.nodes.forEach((n, i) => {
    if (byId.has(n.id)) issues.push({ level: 'error', path: ['nodes', i, 'id'], message: `ID "${n.id}" が重複しています`, nodeId: n.id });
    else byId.set(n.id, n);
  });
  const seen = new Set<string>();
  graph.edges.forEach((e, i) => {
    const at = ['edges', i];
    const from = byId.get(e.from);
    const to = byId.get(e.to);
    if (!from || !to) {
      issues.push({ level: 'error', path: at, message: '線の端の点がありません' });
      return;
    }
    if (e.from === e.to) {
      issues.push({ level: 'error', path: at, message: '自分に戻る線は引けません', nodeId: e.from });
      return;
    }
    const ends = WORK_RELATION_ENDS[e.rel];
    if (from.kind !== ends.from || to.kind !== ends.to) {
      issues.push({
        level: 'error',
        path: at,
        message: `「${WORK_RELATION_LABEL[e.rel]}」は${WORK_ELEMENT_KIND_LABEL[ends.from]}から${WORK_ELEMENT_KIND_LABEL[ends.to]}へ引きます`,
        nodeId: e.from,
      });
    }
    const key = `${e.from}\u0000${e.to}\u0000${e.rel}`;
    if (seen.has(key)) issues.push({ level: 'error', path: at, message: '同じ線が重複しています', nodeId: e.from });
    seen.add(key);
  });
  (graph.inferred ?? []).forEach((id, i) => {
    if (!byId.has(id)) issues.push({ level: 'error', path: ['inferred', i], message: `点 "${id}" がありません` });
  });

  const into = (id: string, rel: WorkRelation) => graph.edges.some((e) => e.to === id && e.rel === rel && byId.has(e.from));
  const outOf = (id: string, rel: WorkRelation) => graph.edges.some((e) => e.from === id && e.rel === rel && byId.has(e.to));
  graph.nodes.forEach((n, i) => {
    if (n.kind === 'task' && !into(n.id, 'performs')) {
      issues.push({ level: 'gap', path: ['nodes', i], message: `「${n.label}」は誰がしていますか`, nodeId: n.id });
    }
    if (n.kind === 'pain' && !outOf(n.id, 'hurts')) {
      issues.push({ level: 'gap', path: ['nodes', i], message: `「${n.label}」はどの作業で困っていますか`, nodeId: n.id });
    }
    if (n.kind === 'trigger' && !outOf(n.id, 'starts')) {
      issues.push({ level: 'gap', path: ['nodes', i], message: `「${n.label}」のとき何をしますか`, nodeId: n.id });
    }
  });
  return issues;
}

/** 照合用の正規化（全角・半角をそろえ、空白を消す）。引用の空白の入れ方の違いでは「推測」にしない */
function normalizeForEvidence(text: string): string {
  return text.normalize('NFKC').replace(/\s+/g, '');
}

export interface EvidenceIssue {
  nodeId: string;
  index: number;
  message: string;
}

/**
 * 根拠の照合（§3.4）。すべての点の `evidence` が伏せ字済みの文章の中にあるかを**文字列で**確かめる。
 * 無い点を返す（＝「推測」）。LLM は使わない。
 */
export function evidenceIssues(graph: Pick<WorkGraph, 'nodes'>, maskedText: string): EvidenceIssue[] {
  const hay = normalizeForEvidence(maskedText);
  const out: EvidenceIssue[] = [];
  graph.nodes.forEach((n, index) => {
    const needle = normalizeForEvidence(n.evidence);
    if (needle === '' || !hay.includes(needle)) {
      out.push({ nodeId: n.id, index, message: `「${n.label}」の根拠が文章にありません（推測）` });
    }
  });
  return out;
}

/** 根拠の照合の結果で `inferred` を付け直す（LLM が付けた印は信用せず、照合の結果だけにする） */
export function markInferred(graph: WorkGraph, maskedText: string): WorkGraph {
  const ids = evidenceIssues(graph, maskedText).map((i) => i.nodeId);
  return { ...graph, inferred: [...new Set(ids)] };
}

/** 種類ごとの点（画面の一覧と採点で使う） */
export function workNodesOf<K extends WorkElementKind>(
  graph: Pick<WorkGraph, 'nodes'>,
  kind: K,
): Extract<WorkGraphNode, { kind: K }>[] {
  return graph.nodes.filter((n): n is Extract<WorkGraphNode, { kind: K }> => n.kind === kind);
}

/** その作業を困らせている痛みの ID */
export function painsOfTask(graph: Pick<WorkGraph, 'edges'>, taskId: string): string[] {
  return graph.edges.filter((e) => e.rel === 'hurts' && e.to === taskId).map((e) => e.from);
}

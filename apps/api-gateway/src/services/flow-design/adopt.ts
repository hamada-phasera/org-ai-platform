// 案の採用（docs/design/dynamic-workflow.md §3.5「本番を変えない」）。
//
// - 保存してある案を**もう一度** checkProposal（＝既存の buildFlowDefinitionSchema / checkFlowDefinition ＋ 対応表）に通す。
//   通らなければ作らない（検証に落ちた定義を保存しない＝ eval の M6）。
// - 作るのは既存のフロー作成の経路（services/flows/store.ts の createEmptyFlow）。**必ず無効（enabled=false）**で作る。
//   有効にするのは人（既存の PATCH /api/flows/:id の enabled）。外へ送るノードの直前は既存の検証とランナーが必ず止める。
// - 採用しなければ Flow 表は変わらない（設計の層で Flow を作るのはここだけ）。
// ⚠️ n8n の public API・n8n-workflow-builder には触れない（architecture.test.ts の A6 の対象）。

import { FLOW_PARTS, checkProposal, describeProposalIssues } from '@org-ai/shared-types';
import type { TenantDb } from '../../tenancy/tenant-db';
import { FlowServiceError, createEmptyFlow, type FlowRow } from '../flows/store';
import { advanceSession, type SessionRow } from './session';

export interface AdoptArgs {
  session: SessionRow;
  flowIndex: number;
  plan: string;
  actorId: string | null;
}

/** 保存した案の中身（proposal 列の JSON）から、案そのものを取り出す */
function storedProposal(session: SessionRow): unknown {
  const p = session.proposal as { proposal?: unknown } | null;
  return p && typeof p === 'object' ? p.proposal : null;
}

export async function adoptProposal(db: TenantDb, args: AdoptArgs): Promise<FlowRow> {
  const { session } = args;
  if (session.status !== 'PROPOSED' && session.status !== 'ADOPTED') {
    throw new FlowServiceError(409, 'FLOW_DESIGN_STATE', 'まだ案がありません。先に案を作ってください。');
  }
  const graph = session.asIsGraph as { nodes?: unknown } | null;
  const checked = checkProposal(storedProposal(session), {
    graph: graph && Array.isArray(graph.nodes) ? (graph as never) : undefined,
    parts: FLOW_PARTS,
  });
  if (!checked.proposal) {
    throw new FlowServiceError(422, 'FLOW_DESIGN_INVALID_PROPOSAL', `案が検証を通りません: ${describeProposalIssues(checked.issues, 3).join(' / ')}`);
  }
  const flow = checked.proposal.flows[args.flowIndex];
  if (!flow) throw new FlowServiceError(404, 'NOT_FOUND', 'その案はありません');
  const adopted = Array.isArray(session.adoptedFlowIds) ? (session.adoptedFlowIds as string[]) : [];

  const created = await createEmptyFlow(db, {
    name: flow.name,
    plan: args.plan,
    actorId: args.actorId,
    initial: { definition: flow.definition },
    enabled: false,
    origin: 'flow-design',
  });
  // 状態は案があるとき（PROPOSED / ADOPTED）だけ進める。進められなくてもフローは作れている（記録だけ取りこぼす）
  await advanceSession(db, session.id, ['PROPOSED', 'ADOPTED'], { status: 'ADOPTED', adoptedFlowIds: [...adopted, created.id] });
  return created;
}

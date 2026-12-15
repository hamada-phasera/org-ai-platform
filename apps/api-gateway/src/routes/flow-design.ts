import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  markInferred,
  viewProfileSchema,
  workGraphSchema,
  checkWorkGraph,
  type ViewProfile,
  type WorkGraph,
} from '@org-ai/shared-types';
import { authOf } from '../tenancy';
import { requireAdmin } from '../middleware/auth';
import { config } from '../config/env';
import { FLOW_DESIGN_RATE_LIMIT, FLOW_SAVE_RATE_LIMIT } from '../middleware/rate-limit';
import { sendBodyTooLargeAsError, sendError } from '../utils/http-error';
import { createLogger } from '../utils/logger';
import { describeIssues } from '../services/pages/upsert';
import { planOf } from '../services/flows/limits';
import { FlowServiceError } from '../services/flows/store';
import { maskPerson } from '../services/flow-design/mask-person';
import { FlowDesignLlmError, aiEngineFlowDesignLlm, type FlowDesignLlm } from '../services/flow-design/llm';
import { claudeCliFlowDesignLlm } from '../services/flow-design/llm-claude-cli';
import { FlowDesignInvalidOutputError, extractAsIs } from '../services/flow-design/asis';
import { draftProposal } from '../services/flow-design/tobe';
import { adoptProposal } from '../services/flow-design/adopt';
import {
  FLOW_DESIGN_TEXT_MAX,
  advanceSession,
  createSession,
  loadSession,
  sessionView,
  type SessionRow,
} from '../services/flow-design/session';

/**
 * 業務の設計（動的ワークフロー。docs/design/dynamic-workflow.md §3・§4）。prefix: `/api/flow-design`。
 *
 *   POST /sessions                        聞き取り（文章＋使い方）→ 伏せ字 → 保存（元の文章は保存しない）
 *   GET  /sessions/:id                    状態・伏せ字済みの文章・図・案
 *   POST /sessions/:id/asis               AI が今のやり方の図を出す（LLM）
 *   POST /sessions/:id/asis/confirm       人が「合っている」を押す（直した図も受ける）。押すまで案には進めない
 *   POST /sessions/:id/proposal           AI がフローの案を下書きする（LLM。候補出し・検証・画面の並びは規則）
 *   POST /sessions/:id/proposal/adopt     案を 1 本採用 → 既存のフロー作成の経路で**無効の状態**で作る
 *
 * - すべて ADMIN 以上・テナントスコープ（authOf(request).db）。他組織の id は 404（存在を漏らさない）。
 * - 書き込みは requireAuth が「閲覧のみ」の組織を 402 で止める（既存の仕組み）。
 * - ログは sessionId と状態だけ（文章・図・案の中身は出さない）。
 * - n8n の public API・n8n-workflow-builder には触れない（architecture.test.ts の A6）。
 */

const log = createLogger('flow-design');

const NOT_FOUND_MESSAGE = '設計が見つかりません';
const SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]{1,40}$/;
const BODY_LIMIT = 64 * 1024;

const sessionCreateSchema = z
  .object({
    /** 聞き取りの文章（伏せる前）。保存しない */
    text: z.string().trim().min(1).max(FLOW_DESIGN_TEXT_MAX, `文章は ${FLOW_DESIGN_TEXT_MAX} 字までです`),
    profile: viewProfileSchema,
  })
  .strict();

const confirmSchema = z.object({ graph: z.unknown().optional() }).strict();
const adoptSchema = z.object({ flowIndex: z.number().int().min(0).max(2) }).strict();

export interface FlowDesignRouteOptions {
  /** テストと評価で差し替える LLM の口。省略時は config（FLOW_DESIGN_LLM）で選ぶ */
  llm?: FlowDesignLlm;
}

/** 設定から LLM の口を選ぶ。使えなければ null（503） */
export function flowDesignLlmFromConfig(): FlowDesignLlm | null {
  switch (config.flowDesignLlm) {
    case 'ai-engine':
      return aiEngineFlowDesignLlm();
    case 'claude-cli':
      return claudeCliFlowDesignLlm({ env: config.childProcessEnv, bin: config.flowDesignClaudeBin });
    default:
      return null;
  }
}

function idOf(params: unknown): string | null {
  const id = (params as { id?: unknown }).id;
  return typeof id === 'string' && SESSION_ID_PATTERN.test(id) ? id : null;
}

/** 制御文字（改行・タブ以外）を落とす。聞き取りの文章は複数行を許す */
function stripControl(text: string): string {
  // eslint-disable-next-line no-control-regex -- 制御文字を落とすための正規表現
  return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
}

function sendDesignError(reply: FastifyReply, e: unknown): FastifyReply {
  if (e instanceof FlowServiceError) return sendError(reply, e.status, e.code, e.message);
  if (e instanceof FlowDesignLlmError) {
    return sendError(reply, e.code === 'FLOW_DESIGN_LLM_UNAVAILABLE' ? 503 : 502, e.code, e.message);
  }
  if (e instanceof FlowDesignInvalidOutputError) {
    return sendError(reply, 502, 'FLOW_DESIGN_INVALID_OUTPUT', `${e.message}。もう一度お試しください。`);
  }
  throw e;
}

/** 人が直した図の文字（ラベル・根拠）も伏せてから保存する（名前を打ち込まれても残さない） */
function maskGraphText(graph: WorkGraph): WorkGraph {
  return {
    ...graph,
    nodes: graph.nodes.map((n) => ({ ...n, label: maskPerson(n.label).text.slice(0, 20), evidence: maskPerson(n.evidence).text.slice(0, 200) })),
  };
}

export async function flowDesignRoutes(app: FastifyInstance, opts: FlowDesignRouteOptions = {}): Promise<void> {
  sendBodyTooLargeAsError(app, '送信内容が大きすぎます');
  const llmOf = (): FlowDesignLlm | null => opts.llm ?? flowDesignLlmFromConfig();
  const save = { rateLimit: FLOW_SAVE_RATE_LIMIT };
  const ai = { rateLimit: FLOW_DESIGN_RATE_LIMIT };

  async function sessionOr404(request: Parameters<typeof authOf>[0], reply: FastifyReply): Promise<SessionRow | null> {
    const id = idOf(request.params);
    const row = id ? await loadSession(authOf(request).db, id) : null;
    if (!row) sendError(reply, 404, 'NOT_FOUND', NOT_FOUND_MESSAGE);
    return row;
  }

  /** 聞き取り。伏せてから保存し、伏せた結果を返す（本人が送る前に見る） */
  app.post('/sessions', { preHandler: requireAdmin, bodyLimit: BODY_LIMIT, config: save }, async (request, reply) => {
    const { db, sub } = authOf(request);
    const parsed = sessionCreateSchema.safeParse(request.body ?? {});
    if (!parsed.success) return sendError(reply, 400, 'VALIDATION_ERROR', describeIssues(parsed.error.issues));
    const masked = maskPerson(stripControl(parsed.data.text));
    const row = await createSession(db, { maskedText: masked.text, maskStats: masked.stats, profile: parsed.data.profile, actorId: sub });
    log.info(`聞き取りを保存しました sessionId=${row.id}`);
    return reply.code(201).send({ success: true, data: { session: sessionView(row) } });
  });

  app.get('/sessions/:id', { preHandler: requireAdmin }, async (request, reply) => {
    const row = await sessionOr404(request, reply);
    if (!row) return reply;
    return reply.send({ success: true, data: { session: sessionView(row) } });
  });

  /** AI が今のやり方の図を出す。出し直しは確認の前まで */
  app.post('/sessions/:id/asis', { preHandler: requireAdmin, config: ai }, async (request, reply) => {
    const { db } = authOf(request);
    const row = await sessionOr404(request, reply);
    if (!row) return reply;
    if (row.status !== 'INTAKE' && row.status !== 'ASIS_DRAFT') {
      return sendError(reply, 409, 'FLOW_DESIGN_STATE', '今のやり方の図はもう確認済みです');
    }
    const llm = llmOf();
    if (!llm) return sendError(reply, 503, 'FLOW_DESIGN_LLM_UNAVAILABLE', '業務の設計の AI が設定されていません');
    try {
      const result = await extractAsIs(llm, { maskedText: row.maskedText, profile: row.profile as ViewProfile });
      const ok = await advanceSession(db, row.id, ['INTAKE', 'ASIS_DRAFT'], {
        status: 'ASIS_DRAFT',
        asIsGraph: result.graph,
        llm: llm.name,
        promptVersion: result.promptVersion,
      });
      if (!ok) return sendError(reply, 409, 'FLOW_DESIGN_STATE', '別の操作が先に進みました。画面を開き直してください');
      log.info(`今のやり方の図を作りました sessionId=${row.id} attempts=${result.attempts}`);
      return reply.send({ success: true, data: { graph: result.graph, gaps: result.gaps, attempts: result.attempts } });
    } catch (e) {
      log.warn(`今のやり方の図を作れませんでした sessionId=${row.id} kind=${(e as Error).name}`);
      return sendDesignError(reply, e);
    }
  });

  /** 人が「合っている」を押す。直した図を送ってもよい（形・構造・根拠の照合をやり直す） */
  app.post('/sessions/:id/asis/confirm', { preHandler: requireAdmin, bodyLimit: BODY_LIMIT, config: save }, async (request, reply) => {
    const { db } = authOf(request);
    const parsed = confirmSchema.safeParse(request.body ?? {});
    if (!parsed.success) return sendError(reply, 400, 'VALIDATION_ERROR', describeIssues(parsed.error.issues));
    const row = await sessionOr404(request, reply);
    if (!row) return reply;
    if (row.status !== 'ASIS_DRAFT') return sendError(reply, 409, 'FLOW_DESIGN_STATE', '確認できる図がありません');
    const graphParsed = workGraphSchema.safeParse(parsed.data.graph ?? row.asIsGraph);
    if (!graphParsed.success) return sendError(reply, 400, 'VALIDATION_ERROR', describeIssues(graphParsed.error.issues));
    const graph = markInferred(parsed.data.graph === undefined ? graphParsed.data : maskGraphText(graphParsed.data), row.maskedText);
    const ok = await advanceSession(db, row.id, ['ASIS_DRAFT'], { status: 'ASIS_CONFIRMED', asIsGraph: graph });
    if (!ok) return sendError(reply, 409, 'FLOW_DESIGN_STATE', '別の操作が先に進みました。画面を開き直してください');
    return reply.send({ success: true, data: { graph, gaps: checkWorkGraph(graph).filter((i) => i.level === 'gap') } });
  });

  /** AI がフローの案を下書きする（確認済みの図だけから）。作り直しは採用の前まで */
  app.post('/sessions/:id/proposal', { preHandler: requireAdmin, config: ai }, async (request, reply) => {
    const { db } = authOf(request);
    const row = await sessionOr404(request, reply);
    if (!row) return reply;
    if (row.status !== 'ASIS_CONFIRMED' && row.status !== 'PROPOSED') {
      return sendError(reply, 409, 'FLOW_DESIGN_STATE', '先に今のやり方の図を確認してください');
    }
    const graph = workGraphSchema.safeParse(row.asIsGraph);
    if (!graph.success) return sendError(reply, 409, 'FLOW_DESIGN_STATE', '今のやり方の図が壊れています。もう一度作ってください');
    const llm = llmOf();
    if (!llm) return sendError(reply, 503, 'FLOW_DESIGN_LLM_UNAVAILABLE', '業務の設計の AI が設定されていません');
    try {
      const r = await draftProposal(llm, { graph: graph.data, profile: row.profile as ViewProfile });
      const stored = { proposal: r.proposal, views: r.views, fallback: r.fallback, issues: r.issues, attempts: r.attempts };
      const ok = await advanceSession(db, row.id, ['ASIS_CONFIRMED', 'PROPOSED'], {
        status: 'PROPOSED',
        proposal: stored,
        llm: llm.name,
        catalogVersion: r.catalogVersion,
      });
      if (!ok) return sendError(reply, 409, 'FLOW_DESIGN_STATE', '別の操作が先に進みました。画面を開き直してください');
      log.info(`フローの案を作りました sessionId=${row.id} attempts=${r.attempts} fallback=${r.fallback}`);
      return reply.send({ success: true, data: stored });
    } catch (e) {
      log.warn(`フローの案を作れませんでした sessionId=${row.id} kind=${(e as Error).name}`);
      return sendDesignError(reply, e);
    }
  });

  /** 案を 1 本採用する。フローは**止まった状態**で作る（有効にするのは人） */
  app.post('/sessions/:id/proposal/adopt', { preHandler: requireAdmin, config: save }, async (request, reply) => {
    const { db, sub } = authOf(request);
    const parsed = adoptSchema.safeParse(request.body ?? {});
    if (!parsed.success) return sendError(reply, 400, 'VALIDATION_ERROR', describeIssues(parsed.error.issues));
    const row = await sessionOr404(request, reply);
    if (!row) return reply;
    try {
      const flow = await adoptProposal(db, { session: row, flowIndex: parsed.data.flowIndex, plan: await planOf(db), actorId: sub });
      log.info(`案を採用しました sessionId=${row.id} flowId=${flow.id}`);
      return reply.code(201).send({ success: true, data: { flow: { id: flow.id, slug: flow.slug, name: flow.name, enabled: flow.enabled, version: flow.version } } });
    } catch (e) {
      return sendDesignError(reply, e);
    }
  });
}

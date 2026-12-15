/* eslint-disable @typescript-eslint/no-explicit-any -- 応答の JSON を読むテスト */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import jwt from '@fastify/jwt';
import {
  FLOW_PARTS,
  flowDefinitionSchema,
  isExternalSendNode,
  predecessorsOf,
  type FlowDefinition,
  type WorkGraph,
} from '@org-ai/shared-types';
import { FakePrisma } from '../helpers/fake-prisma';
import { orgRow, userAndMembership } from '../pages/fixtures';
import { fixtureLlm, type FixtureLlm } from '../../src/services/flow-design/llm';

// 業務の設計の API（docs/design/dynamic-workflow.md §3・§4・§7 P2/P3）。
// 本物の requireAuth / requireRole / tenantDb を通し、DB は偽 Prisma、LLM はフィクスチャ（本物は呼ばない）。

let fake: FakePrisma;
vi.mock('../../src/utils/prisma', () => ({
  get prisma() {
    return fake;
  },
}));
const fetchMock = vi.fn(async () => new Response('{}', { status: 500 }));
vi.stubGlobal('fetch', fetchMock);

const { registerTenantContext } = await import('../../src/tenancy/context');
const { clearMembershipCache } = await import('../../src/tenancy/membership-cache');
const { flowDesignRoutes } = await import('../../src/routes/flow-design');

const SECRET = 'flow-design-route-test-secret-32chars!!';
const PII_TEXT =
  'LINE や電話の分は山田テスト子さんが管理画面に手で入れる。閉じ忘れて年に数回重なる。お知らせはメールで送りたい。連絡は 090-0000-0000 か test-taro@example.com。';
const PLANTED = ['山田テスト子', '090-0000-0000', 'test-taro@example.com'];
const PROFILE = { workRole: 'オーナー', orgRole: 'OWNER', device: 'phone', frequency: 'daily' };

const GRAPH: WorkGraph = {
  nodes: [
    { id: 'r_staff', kind: 'role', label: 'スタッフ', evidence: '[人1]さんが' },
    { id: 't_enter', kind: 'task', label: '予約を手で入れる', evidence: '管理画面に手で入れる' },
    { id: 'p_dup', kind: 'pain', label: '重なる', evidence: '年に数回重なる' },
    { id: 't_notice', kind: 'task', label: 'お知らせを送る', evidence: 'お知らせはメールで送りたい' },
  ],
  edges: [
    { from: 'r_staff', to: 't_enter', rel: 'performs' },
    { from: 'p_dup', to: 't_enter', rel: 'hurts' },
  ],
};

const SEND_DEF: FlowDefinition = {
  nodes: [
    { id: 'start', type: 'trigger', label: '手動', config: { mode: 'manual' } },
    { id: 'draft', type: 'ai', label: '下書き', config: { op: 'generate', instruction: 'お知らせを書く', input: '{{run.date}}' } },
    { id: 'check', type: 'approval', label: '確認', config: { message: '送りますか', preview: '{{draft.text}}' } },
    { id: 'send', type: 'output', label: '送る', config: { kind: 'notify', channel: 'email', body: '{{draft.text}}' } },
  ],
  edges: [
    { from: 'start', to: 'draft' },
    { from: 'draft', to: 'check' },
    { from: 'check', to: 'send' },
  ],
};
const PROPOSAL = {
  flows: [{ name: 'お知らせのメール', definition: SEND_DEF, trace: [{ nodeId: 'draft', asIs: ['t_notice'], pains: [] }] }],
  gaps: [{ asIs: ['t_enter', 'p_dup'], kind: 'needs_system', reason: '二重予約の防止は台帳が要る' }],
};

function seed(): FakePrisma {
  const people = [
    userAndMembership('u-owner', 'org-A', 'OWNER'),
    userAndMembership('u-admin', 'org-A', 'ADMIN'),
    userAndMembership('u-member', 'org-A', 'MEMBER'),
    userAndMembership('u-b', 'org-B', 'OWNER'),
  ];
  return new FakePrisma({
    organization: [orgRow('org-A', { plan: 'PRO' }), orgRow('org-B')],
    user: people.map((p) => p.user),
    membership: people.map((p) => p.membership),
    flowDesignSession: [],
    flow: [],
    flowVersion: [],
    flowRun: [],
    customPage: [],
    scheduledTask: [],
    auditEvent: [],
  });
}

let llm: FixtureLlm;
async function build(withLlm: boolean): Promise<FastifyInstance> {
  const a = Fastify();
  await a.register(jwt, { secret: SECRET });
  registerTenantContext(a);
  await a.register(flowDesignRoutes, { prefix: '/api/flow-design', ...(withLlm ? { llm: { name: 'fixture', extractAsIs: (r: any) => llm.extractAsIs(r), draftToBe: (r: any) => llm.draftToBe(r) } } : {}) });
  await a.ready();
  return a;
}

let app: FastifyInstance;
let noLlmApp: FastifyInstance;
const as = (sub: string, orgId = 'org-A') => ({ authorization: `Bearer ${app.jwt.sign({ sub, orgId, role: 'OWNER' })}` });
const ADMIN = () => as('u-admin');

beforeEach(async () => {
  fake = seed();
  llm = fixtureLlm({ asIs: [GRAPH], toBe: [PROPOSAL] });
  fetchMock.mockClear();
  clearMembershipCache();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  if (!app) app = await build(true);
  if (!noLlmApp) noLlmApp = await build(false);
});

const post = (url: string, payload?: unknown, headers = ADMIN()) =>
  app.inject({ method: 'POST', url: `/api/flow-design${url}`, headers, ...(payload === undefined ? {} : { payload: payload as any }) });

async function startSession(): Promise<string> {
  const res = await post('/sessions', { text: PII_TEXT, profile: PROFILE });
  expect(res.statusCode).toBe(201);
  return res.json().data.session.id;
}

async function toProposed(): Promise<string> {
  const id = await startSession();
  expect((await post(`/sessions/${id}/asis`)).statusCode).toBe(200);
  expect((await post(`/sessions/${id}/asis/confirm`, {})).statusCode).toBe(200);
  expect((await post(`/sessions/${id}/proposal`)).statusCode).toBe(200);
  return id;
}

describe('聞き取り（POST /sessions）', () => {
  it('伏せてから保存する。元の文章・仕込んだ個人情報はどの行にも残らない', async () => {
    const res = await post('/sessions', { text: PII_TEXT, profile: PROFILE });
    expect(res.statusCode).toBe(201);
    const s = res.json().data.session;
    expect(s.status).toBe('INTAKE');
    expect(s.maskedText).toContain('[人1]さん');
    expect(s.maskedText).toContain('[電話]');
    expect(s.maskStats).toMatchObject({ person: 1, phone: 1, email: 1 });
    const stored = JSON.stringify(fake.rows('flowDesignSession'));
    for (const p of PLANTED) expect(stored).not.toContain(p);
    expect(JSON.stringify(res.json())).not.toContain('山田テスト子');
  });

  it('ログに文章を出さない（sessionId と状態だけ）', async () => {
    const spy = vi.spyOn(console, 'log');
    const id = await startSession();
    await post(`/sessions/${id}/asis`);
    const logged = spy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain(id);
    expect(logged).not.toContain('管理画面');
    for (const p of PLANTED) expect(logged).not.toContain(p);
  });

  it('文章 4,000 字まで・使い方の形・知らないキーは 400', async () => {
    expect((await post('/sessions', { text: 'あ'.repeat(4001), profile: PROFILE })).statusCode).toBe(400);
    expect((await post('/sessions', { text: 'x', profile: { ...PROFILE, device: 'watch' } })).statusCode).toBe(400);
    expect((await post('/sessions', { text: 'x', profile: PROFILE, raw: 'y' })).statusCode).toBe(400);
  });

  it('MEMBER は使えない（403）', async () => {
    expect((await post('/sessions', { text: 'x', profile: PROFILE }, as('u-member'))).statusCode).toBe(403);
  });
});

describe('As-Is（POST /asis・/asis/confirm）', () => {
  it('LLM には伏せ字済みの文章だけが渡り、図と欠けを返す', async () => {
    const id = await startSession();
    const res = await post(`/sessions/${id}/asis`);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.graph.nodes).toHaveLength(4);
    expect(res.json().data.gaps.map((g: any) => g.nodeId)).toEqual(['t_notice']);
    const sent = JSON.stringify(llm.calls.map((c) => c.request));
    expect(sent).toContain('[人1]');
    for (const p of PLANTED) expect(sent).not.toContain(p);
    expect(fake.rows('flowDesignSession')[0].status).toBe('ASIS_DRAFT');
  });

  it('確認を押すまで案には進めない（409）', async () => {
    const id = await startSession();
    await post(`/sessions/${id}/asis`);
    expect((await post(`/sessions/${id}/proposal`)).statusCode).toBe(409);
    expect(llm.calls.filter((c) => c.kind === 'tobe')).toHaveLength(0);
  });

  it('人が直した図も検査し、打ち込んだ名前は伏せて保存する。文章に無い根拠は推測の印', async () => {
    const id = await startSession();
    await post(`/sessions/${id}/asis`);
    const edited = structuredClone(GRAPH);
    edited.nodes.push({ id: 't_call', kind: 'task', label: '山田テスト子さんに電話', evidence: '山田テスト子さんが書いた' });
    const res = await post(`/sessions/${id}/asis/confirm`, { graph: edited });
    expect(res.statusCode).toBe(200);
    expect(JSON.stringify(fake.rows('flowDesignSession'))).not.toContain('山田テスト子');
    expect(res.json().data.graph.inferred).toEqual(['t_call']);
    const broken = await post(`/sessions/${id}/asis/confirm`, { graph: { nodes: [], edges: [] } });
    expect(broken.statusCode).toBe(409);
  });

  it('壊れた図は 400（形の検査）', async () => {
    const id = await startSession();
    await post(`/sessions/${id}/asis`);
    const res = await post(`/sessions/${id}/asis/confirm`, { graph: { nodes: [{ id: 'x', kind: 'person', label: 'a', evidence: 'a' }], edges: [] } });
    expect(res.statusCode).toBe(400);
  });

  it('LLM が 2 回とも形を守らなければ 502（黙って通さない）', async () => {
    llm = fixtureLlm({ asIs: ['ただの文'], toBe: [] });
    const id = await startSession();
    const res = await post(`/sessions/${id}/asis`);
    expect(res.statusCode).toBe(502);
    expect(res.json().error.code).toBe('FLOW_DESIGN_INVALID_OUTPUT');
    expect(fake.rows('flowDesignSession')[0].status).toBe('INTAKE');
  });

  it('LLM の口が設定されていなければ 503', async () => {
    const created = await noLlmApp.inject({ method: 'POST', url: '/api/flow-design/sessions', headers: ADMIN(), payload: { text: 'x', profile: PROFILE } });
    const id = created.json().data.session.id;
    const res = await noLlmApp.inject({ method: 'POST', url: `/api/flow-design/sessions/${id}/asis`, headers: ADMIN() });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('FLOW_DESIGN_LLM_UNAVAILABLE');
  });
});

describe('To-Be の案と採用（POST /proposal・/proposal/adopt）', () => {
  it('案と画面の並びを返す。案を作っても Flow 表は変わらない', async () => {
    const id = await startSession();
    await post(`/sessions/${id}/asis`);
    await post(`/sessions/${id}/asis/confirm`, {});
    const res = await post(`/sessions/${id}/proposal`);
    expect(res.statusCode).toBe(200);
    const d = res.json().data;
    expect(d.fallback).toBe(false);
    expect(d.proposal.flows[0].name).toBe('お知らせのメール');
    expect(d.views[0].profileKey).toBe('OWNER.phone');
    // LLM に渡すのは図と候補（文章そのものは渡さない）
    expect(Object.keys(llm.calls.find((c) => c.kind === 'tobe')!.request)).not.toContain('maskedText');
    expect(fake.rows('flow')).toHaveLength(0);
    expect(fake.rows('flowVersion')).toHaveLength(0);
  });

  it('採用すると既存の経路でフローが 1 つでき、必ず無効（止まった状態）', async () => {
    const id = await toProposed();
    const res = await post(`/sessions/${id}/proposal/adopt`, { flowIndex: 0 });
    expect(res.statusCode).toBe(201);
    expect(res.json().data.flow.enabled).toBe(false);
    const flows = fake.rows('flow');
    expect(flows).toHaveLength(1);
    expect(flows[0]).toMatchObject({ orgId: 'org-A', enabled: false, name: 'お知らせのメール', version: 1 });
    expect(fake.rows('flowVersion')).toHaveLength(1);
    const audit = fake.rows('auditEvent').find((e) => e.action === 'flow.create');
    expect(audit?.meta).toMatchObject({ origin: 'flow-design' });
    const s = fake.rows('flowDesignSession')[0];
    expect(s.status).toBe('ADOPTED');
    expect(s.adoptedFlowIds).toEqual([flows[0].id]);
  });

  it('採用したフローは外へ送るノードの直前に確認がある（既存のランナーの規則と同じ検査を通る）', async () => {
    const id = await toProposed();
    await post(`/sessions/${id}/proposal/adopt`, { flowIndex: 0 });
    const def = fake.rows('flow')[0].definition as FlowDefinition;
    expect(flowDefinitionSchema.safeParse(def).success).toBe(true);
    const sends = def.nodes.filter((n) => isExternalSendNode(n, FLOW_PARTS));
    expect(sends.map((n) => n.id)).toEqual(['send']);
    for (const n of sends) {
      const preds = predecessorsOf(def, n.id);
      expect(preds.length).toBeGreaterThan(0);
      expect(preds.every((p) => def.nodes.find((x) => x.id === p)?.type === 'approval')).toBe(true);
    }
  });

  it('LLM が確認を外した案を 2 回出しても、保存されるのはテンプレートとできない所だけ（外へ送る定義は残らない）', async () => {
    const bad = structuredClone(PROPOSAL) as any;
    bad.flows[0].definition.nodes.splice(2, 1);
    bad.flows[0].definition.edges = [
      { from: 'start', to: 'draft' },
      { from: 'draft', to: 'send' },
    ];
    llm = fixtureLlm({ asIs: [GRAPH], toBe: [bad] });
    const id = await startSession();
    await post(`/sessions/${id}/asis`);
    await post(`/sessions/${id}/asis/confirm`, {});
    const res = await post(`/sessions/${id}/proposal`);
    expect(res.json().data.fallback).toBe(true);
    const stored = fake.rows('flowDesignSession')[0].proposal as any;
    const defs = stored.proposal.flows.map((f: any) => f.definition as FlowDefinition);
    for (const d of defs) expect(d.nodes.some((n: FlowDefinition['nodes'][number]) => isExternalSendNode(n, FLOW_PARTS))).toBe(false);
  });

  it('保存した案が（書き換えなどで）検証を通らなければ採用しない（422・Flow 表は変わらない）', async () => {
    const id = await toProposed();
    const row = fake.rows('flowDesignSession')[0] as any;
    const def = row.proposal.proposal.flows[0].definition;
    def.nodes.splice(2, 1);
    def.edges = [
      { from: 'start', to: 'draft' },
      { from: 'draft', to: 'send' },
    ];
    const res = await post(`/sessions/${id}/proposal/adopt`, { flowIndex: 0 });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('FLOW_DESIGN_INVALID_PROPOSAL');
    expect(fake.rows('flow')).toHaveLength(0);
  });

  it('案の前に採用はできない・無い案は 404・MEMBER は 403', async () => {
    const id = await startSession();
    expect((await post(`/sessions/${id}/proposal/adopt`, { flowIndex: 0 })).statusCode).toBe(409);
    const pid = await toProposed();
    expect((await post(`/sessions/${pid}/proposal/adopt`, { flowIndex: 2 })).statusCode).toBe(404);
    expect((await post(`/sessions/${pid}/proposal/adopt`, { flowIndex: 0 }, as('u-member'))).statusCode).toBe(403);
    expect(fake.rows('flow')).toHaveLength(0);
  });
});

describe('テナント分離', () => {
  it('他組織の設計は id を指定しても 404（存在を漏らさない）、書き込みは 0 件', async () => {
    const id = await toProposed();
    const B = as('u-b', 'org-B');
    expect((await app.inject({ method: 'GET', url: `/api/flow-design/sessions/${id}`, headers: B })).statusCode).toBe(404);
    for (const path of ['/asis', '/asis/confirm', '/proposal', '/proposal/adopt']) {
      const res = await post(`/sessions/${id}${path}`, path.endsWith('adopt') ? { flowIndex: 0 } : path.endsWith('confirm') ? {} : undefined, B);
      expect(res.statusCode, path).toBe(404);
    }
    expect(fake.rows('flow')).toHaveLength(0);
    expect(fake.rows('flowDesignSession')[0].orgId).toBe('org-A');
  });
});

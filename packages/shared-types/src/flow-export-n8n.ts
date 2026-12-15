/**
 * FLOW のフロー定義 → n8n のワークフロー JSON（docs/design/dynamic-workflow.md 実装メモ「n8n への書き出し」）。
 *
 * - **正本は FLOW の DSL**（FlowDefinition）。これは人が承認した（採用した）定義を、n8n で動きを見せるための写しに変えるだけ。
 *   大学の発表用（非商用）。FLOW の実行経路（gateway のランナー・services/flows・routes/flows・routes/canvas）からは呼ばない
 *   （index.ts から export しない。import はファイルを直接指す。gateway の architecture.test.ts で固定）。
 * - **外へは何も送らない**。AI・部品・送信・データはすべて Code / Set のスタブ（固定の文を返すだけ）。
 *   HTTP Request・Slack・Gmail などの本物の連携ノードは出さない（`N8N_EXPORT_NODE_TYPES` の許可リストだけ）。
 * - **人の承認は必ず Wait**（resume: webhook ＝承認 URL を叩くと再開）。外へ送るノードの直前は、元の定義に確認ノードが
 *   無くても Wait を挟む（ランナーの K12 と同じ fail-closed）。`demo: true` なら Wait を 1 秒で再開にする（承認はデモでは自動）。
 * - 同じ入力なら同じ JSON（ID は名前と ID からの決まったハッシュ。乱数・時刻を使わない）。
 * ⚠️ zod を import しない（純粋関数。型は `import type` だけ）。
 */
import type { FlowDefinition, FlowNode } from './flows';
import { isExternalSendNode, topoOrder, type FlowPartSpec } from './flows-core';

/** 書き出しに使ってよい n8n のノード型（外へ出るものは無い） */
export const N8N_EXPORT_NODE_TYPES = [
  'n8n-nodes-base.manualTrigger',
  'n8n-nodes-base.scheduleTrigger',
  'n8n-nodes-base.formTrigger',
  'n8n-nodes-base.code',
  'n8n-nodes-base.wait',
  'n8n-nodes-base.set',
  'n8n-nodes-base.if',
  'n8n-nodes-base.stickyNote',
] as const;
export type N8nExportNodeType = (typeof N8N_EXPORT_NODE_TYPES)[number];

export interface N8nNode {
  id: string;
  name: string;
  type: N8nExportNodeType;
  typeVersion: number;
  position: [number, number];
  parameters: Record<string, unknown>;
  notes?: string;
  notesInFlow?: boolean;
  webhookId?: string;
}

export interface N8nConnection {
  node: string;
  type: 'main';
  index: number;
}

export interface N8nWorkflow {
  name: string;
  nodes: N8nNode[];
  connections: Record<string, { main: N8nConnection[][] }>;
  active: false;
  settings: { executionOrder: 'v1'; timezone: string };
  pinData: Record<string, never>;
  tags: never[];
  meta: { generatedBy: string; flowSchema: number };
}

export interface N8nExportOptions {
  /** ワークフローの名前（既定 'FLOW のフロー'） */
  name?: string;
  /** 部品のカタログ（外へ送る部品の判定。知らない部品は送る側に倒す） */
  parts?: readonly FlowPartSpec[];
  /** true なら承認の Wait を 1 秒で再開（承認はデモでは自動）。既定 false（承認 URL を叩くまで止まる） */
  demo?: boolean;
}

/** 承認の Wait に付ける説明（デモ） */
export const N8N_DEMO_APPROVAL_NOTE = '承認（デモでは自動）';
const STUB_SEND = '[stub] 送信したことにする';

// ── 決まった ID（FNV-1a を 4 回。UUID の形にする） ─────────────────────

function fnv1a(text: string, seed: number): number {
  let h = 0x811c9dc5 ^ seed;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function stableUuid(text: string): string {
  const hex = [0, 1, 2, 3].map((s) => fnv1a(text, s).toString(16).padStart(8, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

// ── ノードの写し ───────────────────────────────────────────

const jsString = (s: string) => JSON.stringify(s);

function codeNode(lines: string[]): { type: N8nExportNodeType; typeVersion: number; parameters: Record<string, unknown> } {
  return { type: 'n8n-nodes-base.code', typeVersion: 2, parameters: { jsCode: lines.join('\n') } };
}

function setNode(values: Record<string, string>): { type: N8nExportNodeType; typeVersion: number; parameters: Record<string, unknown> } {
  return {
    type: 'n8n-nodes-base.set',
    typeVersion: 3.4,
    parameters: {
      mode: 'manual',
      assignments: {
        assignments: Object.entries(values).map(([name, value]) => ({ id: stableUuid(`set:${name}:${value}`), name, value, type: 'string' })),
      },
      options: {},
    },
  };
}

function waitNode(demo: boolean): { type: N8nExportNodeType; typeVersion: number; parameters: Record<string, unknown> } {
  return {
    type: 'n8n-nodes-base.wait',
    typeVersion: 1.1,
    parameters: demo ? { resume: 'timeInterval', amount: 1, unit: 'seconds' } : { resume: 'webhook', httpMethod: 'POST', options: {} },
  };
}

const FORM_FIELD_TYPE: Record<string, string> = {
  text: 'text',
  textarea: 'textarea',
  number: 'number',
  date: 'date',
  select: 'dropdown',
  email: 'email',
  tel: 'text',
  checkbox: 'text',
};

function triggerParams(node: Extract<FlowNode, { type: 'trigger' }>) {
  const c = node.config;
  if (c.mode === 'schedule') {
    const rule =
      c.frequency === 'daily'
        ? { field: 'days', triggerAtHour: c.hourJst }
        : c.frequency === 'weekly'
          ? { field: 'weeks', triggerAtDay: [c.dayOfWeek ?? 1], triggerAtHour: c.hourJst }
          : { field: 'months', triggerAtDayOfMonth: c.dayOfMonth ?? 1, triggerAtHour: c.hourJst };
    return { type: 'n8n-nodes-base.scheduleTrigger' as const, typeVersion: 1.2, parameters: { rule: { interval: [rule] } } };
  }
  if (c.mode === 'form') {
    return {
      type: 'n8n-nodes-base.formTrigger' as const,
      typeVersion: 2.2,
      parameters: {
        formTitle: node.label,
        formFields: {
          values: c.fields.map((f) => ({
            fieldLabel: f.label,
            fieldType: FORM_FIELD_TYPE[f.type] ?? 'text',
            ...(f.required ? { requiredField: true } : {}),
            ...(f.type === 'select' && f.options ? { fieldOptions: { values: f.options.map((o) => ({ option: o.label })) } } : {}),
          })),
        },
        options: {},
      },
    };
  }
  return { type: 'n8n-nodes-base.manualTrigger' as const, typeVersion: 1, parameters: {} };
}

function mapNode(node: FlowNode, parts: readonly FlowPartSpec[], demo: boolean) {
  switch (node.type) {
    case 'trigger':
      return { ...triggerParams(node), notes: `きっかけ（${node.config.mode}）` };
    case 'ai': {
      const c = node.config;
      const out: Record<string, unknown> =
        c.op === 'extract'
          ? Object.fromEntries((c.fields ?? []).map((f) => [f.key, `[stub] ${f.label}`]))
          : c.op === 'classify'
            ? { choice: (c.choices ?? [''])[0] }
            : { text: `[stub] 「${node.label}」の下書き（本物の LLM は呼ばない）` };
      return { ...codeNode([`// AI（${c.op}）のスタブ。FLOW では指示: ${c.instruction.split('\n')[0].slice(0, 80)}`, `return [{ json: ${JSON.stringify(out)} }];`]), notes: 'AI（スタブ）' };
    }
    case 'approval':
      return { ...waitNode(demo), notes: demo ? N8N_DEMO_APPROVAL_NOTE : `承認: ${node.config.message}（承認 URL を叩くと再開）` };
    case 'data':
      return { ...setNode({ stub: `[stub] データ ${node.config.resource} の ${node.config.op}` }), notes: 'データ（スタブ。FLOW の DB には触れない）' };
    case 'part': {
      const send = isExternalSendNode(node, parts);
      const spec = parts.find((p) => p.key === node.config.part);
      const out: Record<string, unknown> = send
        ? { sent: false, stub: STUB_SEND, part: node.config.part }
        : Object.fromEntries((spec?.output ?? []).map((o) => [o.key, `[stub] ${o.key}`]));
      return { ...codeNode([`// 部品 ${node.config.part} のスタブ（外へは送らない）`, `return [{ json: ${JSON.stringify(out)} }];`]), notes: send ? STUB_SEND : '部品（スタブ）' };
    }
    case 'branch':
      return {
        type: 'n8n-nodes-base.if' as const,
        typeVersion: 2,
        parameters: {
          conditions: {
            options: { caseSensitive: true, leftValue: '', typeValidation: 'loose' },
            conditions: [
              { id: stableUuid(`if:${node.id}`), leftValue: '={{ true }}', rightValue: '', operator: { type: 'boolean', operation: 'true', singleValue: true } },
            ],
            combinator: 'and',
          },
          options: {},
        },
        notes: `分岐（スタブで常に yes）。FLOW では ${node.config.left} ${node.config.op}${node.config.right === undefined ? '' : ` ${String(node.config.right)}`}`,
      };
    case 'output': {
      const c = node.config;
      if (c.kind === 'notify') {
        return { ...codeNode([`// ${c.channel} への送信のスタブ（外へは送らない）`, `return [{ json: { sent: false, stub: ${jsString(STUB_SEND)}, channel: ${jsString(c.channel)} } }];`]), notes: STUB_SEND };
      }
      if (c.kind === 'document') return { ...setNode({ title: c.title, body: c.body }), notes: '成果物（スタブ）' };
      return { ...setNode({ ...c.values }), notes: '結果ページの値（スタブ）' };
    }
    default:
      return { ...codeNode(['return $input.all();']), notes: '' };
  }
}

// ── 本体 ────────────────────────────────────────────────

interface Expanded {
  key: string;
  label: string;
  flowNode: FlowNode | null;
}

/**
 * フロー定義を n8n のワークフロー JSON に変える。定義は呼ぶ側で `flowDefinitionSchema` に通したもの（採用済みの定義）。
 * 線が輪になっているなど並べられない定義は例外（書き出さない）。
 */
export function exportFlowToN8n(def: FlowDefinition, opts: N8nExportOptions = {}): N8nWorkflow {
  const parts = opts.parts ?? [];
  const demo = opts.demo === true;
  if (topoOrder(def) === null) throw new Error('線が輪になっている定義は書き出せません');

  // 1) 外へ送るノードの直前に、確認でない前があれば承認の Wait を挟む
  const nodes: Expanded[] = def.nodes.map((n) => ({ key: n.id, label: n.label, flowNode: n }));
  const byId = new Map(def.nodes.map((n) => [n.id, n]));
  let edges: { from: string; to: string; when?: 'yes' | 'no' }[] = def.edges.map((e) => ({ ...e }));
  for (const n of def.nodes) {
    if (!isExternalSendNode(n, parts)) continue;
    const incoming = edges.filter((e) => e.to === n.id);
    if (incoming.length > 0 && incoming.every((e) => byId.get(e.from)?.type === 'approval')) continue;
    const gate = `__gate_${n.id}`;
    nodes.splice(nodes.findIndex((x) => x.key === n.id), 0, { key: gate, label: '送る前の承認', flowNode: null });
    edges = edges.map((e) => (e.to === n.id ? { ...e, to: gate } : e));
    edges.push({ from: gate, to: n.id });
  }

  // 2) 並び（左から右）: きっかけからの最長の段で x、同じ段の中の順で y
  const order = topoOrder({ nodes: nodes.map((n) => ({ id: n.key })) as FlowNode[], edges }) ?? nodes.map((n) => n.key);
  const depth = new Map<string, number>();
  for (const id of order) {
    const d = Math.max(-1, ...edges.filter((e) => e.to === id).map((e) => depth.get(e.from) ?? 0)) + 1;
    depth.set(id, d);
  }
  const rowInLayer = new Map<number, number>();
  const position = new Map<string, [number, number]>();
  for (const id of order) {
    const d = depth.get(id) ?? 0;
    const r = rowInLayer.get(d) ?? 0;
    rowInLayer.set(d, r + 1);
    position.set(id, [240 + d * 240, 300 + r * 180]);
  }

  // 3) 名前（日本語のラベル。重なれば番号を付ける）
  const names = new Map<string, string>();
  const used = new Set<string>(['FLOW について']);
  for (const id of order) {
    const base = nodes.find((n) => n.key === id)?.label ?? id;
    let name = base;
    for (let i = 2; used.has(name); i += 1) name = `${base} ${i}`;
    used.add(name);
    names.set(id, name);
  }

  const flowName = opts.name ?? 'FLOW のフロー';
  const out: N8nNode[] = order.map((id) => {
    const x = nodes.find((n) => n.key === id) as Expanded;
    const mapped = x.flowNode
      ? mapNode(x.flowNode, parts, demo)
      : { ...waitNode(demo), notes: demo ? N8N_DEMO_APPROVAL_NOTE : '送る前の承認（元の定義に確認が無かったので書き出しで足した。承認 URL を叩くと再開）' };
    const node: N8nNode = {
      id: stableUuid(`${flowName}:${id}`),
      name: names.get(id) as string,
      type: mapped.type,
      typeVersion: mapped.typeVersion,
      position: position.get(id) as [number, number],
      parameters: mapped.parameters,
      ...(mapped.notes ? { notes: mapped.notes, notesInFlow: true } : {}),
    };
    if (mapped.type === 'n8n-nodes-base.wait' || mapped.type === 'n8n-nodes-base.formTrigger') node.webhookId = stableUuid(`${flowName}:${id}:webhook`);
    return node;
  });
  out.push({
    id: stableUuid(`${flowName}:__note`),
    name: 'FLOW について',
    type: 'n8n-nodes-base.stickyNote',
    typeVersion: 1,
    position: [240, 60],
    parameters: {
      content: [
        `## ${flowName}`,
        'FLOW の DSL（フロー定義）が正本で、これは書き出した写しです。',
        'AI・部品・送信・データはスタブで、外へは何も送りません。',
        demo ? '承認はデモでは自動（Wait 1 秒）です。' : '承認の Wait は、承認 URL（$execution.resumeUrl）を叩くと再開します。',
      ].join('\n'),
      height: 200,
      width: 420,
    },
  });

  // 4) 接続（分岐の yes は出口 0、no は出口 1）
  const connections: N8nWorkflow['connections'] = {};
  for (const id of order) {
    const outs = edges.filter((e) => e.from === id);
    if (outs.length === 0) continue;
    const isBranch = nodes.find((n) => n.key === id)?.flowNode?.type === 'branch';
    const main: N8nConnection[][] = isBranch ? [[], []] : [[]];
    for (const e of outs) {
      const slot = isBranch && e.when === 'no' ? 1 : 0;
      main[slot].push({ node: names.get(e.to) as string, type: 'main', index: 0 });
    }
    connections[names.get(id) as string] = { main };
  }

  return {
    name: flowName,
    nodes: out,
    connections,
    active: false,
    settings: { executionOrder: 'v1', timezone: 'Asia/Tokyo' },
    pinData: {},
    tags: [],
    meta: { generatedBy: 'flow-export-n8n', flowSchema: 1 },
  };
}

import { describe, it, expect } from 'vitest';
import {
  FLOW_PARTS,
  FLOW_TEMPLATES,
  FLOW_VIEW_APPROVAL_TEXT,
  VIEW_RULES,
  ViewPresetError,
  applyPreset,
  canonicalFlowPage,
  checkFlowPageDefinition,
  checkViewPreset,
  composePage,
  pageDefinitionSchema,
  presetFor,
  profileKeyOf,
  purposeOf,
  viewPresetSchema,
  viewProfileSchema,
  visibleBlockTypes,
  type FlowDefinition,
  type ViewProfile,
} from '../index';

const OWNER_PHONE: ViewProfile = { workRole: 'オーナー', orgRole: 'OWNER', device: 'phone', frequency: 'daily' };
const STAFF_TABLET: ViewProfile = { workRole: 'スタッフ', orgRole: 'MEMBER', device: 'tablet', frequency: 'daily' };
const OWNER_PC: ViewProfile = { workRole: 'オーナー', orgRole: 'OWNER', device: 'pc', frequency: 'weekly' };
const APPROVER_PHONE: ViewProfile = { orgRole: 'ADMIN', device: 'phone', frequency: 'daily', purpose: 'approve' };

/** フォーム → AI → 確認 → ページ出力（値 2 つ） */
const FLOW: FlowDefinition = {
  nodes: [
    { id: 'form', type: 'trigger', label: '入力', config: { mode: 'form', fields: [{ key: 'memo', label: 'メモ', type: 'textarea', required: true }] } },
    { id: 'read', type: 'ai', label: '読み取り', config: { op: 'extract', instruction: '取り出す', input: '{{form.memo}}', fields: [{ key: 'temp', label: '温度', type: 'text' }] } },
    { id: 'check', type: 'approval', label: '確認', config: { message: '残しますか' } },
    { id: 'save', type: 'output', label: '保存', config: { kind: 'page', values: { temp: '{{read.temp}}', memo: '{{form.memo}}' } } },
  ],
  edges: [
    { from: 'form', to: 'read' },
    { from: 'read', to: 'check' },
    { from: 'check', to: 'save' },
  ],
};

describe('正本（canonicalFlowPage）', () => {
  it('業務ページのスキーマとフローの結果ページの検査を通る（ブロック 7 種・flow_query / flow_submit だけ）', () => {
    const page = canonicalFlowPage(FLOW, 'カルテ');
    expect(pageDefinitionSchema.safeParse(page).success).toBe(true);
    expect(checkFlowPageDefinition(page, FLOW)).toEqual([]);
    expect(page.blocks.map((b) => b.type)).toEqual(['heading', 'form', 'kpi', 'table', 'list', 'text']);
    expect(page.blocks.at(-1)).toEqual({ type: 'text', text: FLOW_VIEW_APPROVAL_TEXT });
  });

  it('全テンプレートでも検査を通る・人の確認が無いフローには案内を出さない', () => {
    for (const tpl of Object.values(FLOW_TEMPLATES)) {
      const page = canonicalFlowPage(tpl.definition, tpl.name, FLOW_PARTS);
      expect(pageDefinitionSchema.safeParse(page).success, tpl.key).toBe(true);
      expect(checkFlowPageDefinition(page, tpl.definition, FLOW_PARTS), tpl.key).toEqual([]);
    }
    const plain: FlowDefinition = {
      nodes: [
        { id: 'start', type: 'trigger', label: '手動', config: { mode: 'manual' } },
        { id: 'out', type: 'output', label: '結果', config: { kind: 'page', values: { a: '{{run.date}}' } } },
      ],
      edges: [{ from: 'start', to: 'out' }],
    };
    expect(canonicalFlowPage(plain, '結果').blocks.map((b) => b.type)).toEqual(['heading', 'buttons', 'kpi', 'table', 'list']);
  });

  it('同じフローなら毎回同じ（LLM も乱数も使わない）', () => {
    expect(JSON.stringify(composePage(FLOW, OWNER_PHONE, { title: 'カルテ' }))).toBe(JSON.stringify(composePage(FLOW, OWNER_PHONE, { title: 'カルテ' })));
  });
});

describe('並べる規則（composePage）', () => {
  const typesFor = (p: ViewProfile) => {
    const c = composePage(FLOW, p, { title: 'カルテ' });
    return visibleBlockTypes(c.page, c.preset);
  };

  it('スマホで毎日入れる人: form → list の順・table は隠す', () => {
    expect(typesFor(OWNER_PHONE)).toEqual(['heading', 'form', 'list', 'kpi', 'text']);
  });

  it('タブレット・PC: heading → kpi → table → form、list は隠す', () => {
    expect(typesFor(STAFF_TABLET)).toEqual(['heading', 'kpi', 'table', 'form', 'text']);
    expect(typesFor(OWNER_PC)).toEqual(['heading', 'kpi', 'table', 'form', 'text']);
  });

  it('スマホで承認する人: 案内 → 一覧、入力は隠す', () => {
    expect(typesFor(APPROVER_PHONE)).toEqual(['text', 'list', 'heading', 'kpi']);
  });

  it('正本は人によって変わらない（違いは並びだけ）', () => {
    const a = composePage(FLOW, OWNER_PHONE, { title: 'カルテ' });
    const b = composePage(FLOW, OWNER_PC, { title: 'カルテ' });
    expect(a.page).toEqual(b.page);
    expect(a.preset.profileKey).toBe('OWNER.phone');
    expect(b.preset.profileKey).toBe('OWNER.pc');
    expect([a.ruleId, b.ruleId]).toEqual(['phone_input', 'wide']);
  });

  it('使い方の省略時は頻度から（毎日・都度＝入力、週・月＝見返し）', () => {
    expect(purposeOf({ frequency: 'daily' })).toBe('input');
    expect(purposeOf({ frequency: 'per_event' })).toBe('input');
    expect(purposeOf({ frequency: 'monthly' })).toBe('review');
    expect(purposeOf({ frequency: 'monthly', purpose: 'approve' })).toBe('approve');
  });

  it('規則の表の型は業務ページのブロック 7 種だけ', () => {
    const types = ['heading', 'text', 'kpi', 'table', 'list', 'form', 'buttons'];
    for (const r of VIEW_RULES) for (const t of [...r.order, ...r.hide]) expect(types, r.id).toContain(t);
  });
});

describe('applyPreset（正本に無いブロックは足せない）', () => {
  const page = canonicalFlowPage(FLOW, 'カルテ');

  it('見えるブロックはすべて正本のブロックそのもの', () => {
    const preset = presetFor(page, OWNER_PHONE);
    const shown = applyPreset(page, preset);
    for (const b of shown.blocks) expect(page.blocks).toContain(b);
    expect(shown.actions).toBe(page.actions);
    expect(pageDefinitionSchema.safeParse(shown).success).toBe(true);
  });

  it('範囲外の添字・重複・抜けは足せない（ViewPresetError）', () => {
    const n = page.blocks.length;
    const all = Array.from({ length: n }, (_, i) => i);
    expect(() => applyPreset(page, { order: [...all, n], hidden: [] })).toThrow(ViewPresetError);
    expect(() => applyPreset(page, { order: [0, 0, ...all.slice(2)], hidden: [] })).toThrow(ViewPresetError);
    expect(() => applyPreset(page, { order: all.slice(1), hidden: [] })).toThrow(ViewPresetError);
    expect(() => applyPreset(page, { order: all, hidden: [99] })).toThrow(ViewPresetError);
    expect(checkViewPreset(page, { order: [...all, n], hidden: [] })).toEqual([`並びの ${n} は正本にありません`]);
  });

  it('並びの形は添字だけ（ブロックの中身を持てない）', () => {
    expect(viewPresetSchema.safeParse({ profileKey: 'OWNER.phone', order: [0, 1], hidden: [] }).success).toBe(true);
    expect(viewPresetSchema.safeParse({ profileKey: 'OWNER.phone', order: [0], hidden: [], blocks: [{ type: 'text', text: 'x' }] }).success).toBe(false);
    expect(viewPresetSchema.safeParse({ profileKey: 'GUEST.phone', order: [0], hidden: [] }).success).toBe(false);
  });

  it('使い方の形', () => {
    expect(viewProfileSchema.safeParse(OWNER_PHONE).success).toBe(true);
    expect(viewProfileSchema.safeParse({ ...OWNER_PHONE, device: 'watch' }).success).toBe(false);
    expect(profileKeyOf(STAFF_TABLET)).toBe('MEMBER.tablet');
  });
});

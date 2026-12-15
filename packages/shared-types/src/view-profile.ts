/**
 * 人ごとの画面の並び（docs/design/dynamic-workflow.md §3.6）。**コードは生成しない・LLM を使わない。**
 *
 * - ページの正本はフローに 1 枚（既存の `CustomPage.flowId @unique` を変えない）。正本は `canonicalFlowPage`
 *   （出力ビルダーの最初の案 `defaultFlowPageDefinition` ＋ 履歴の一覧 ＋ 承認の案内）。
 * - 人ごとの違いは `ViewPreset` = 正本のブロックの**並び順（添字）と出す／隠すだけ**。添字しか持たないので、
 *   新しいブロックや操作は構造的に足せない（`applyPreset` が添字の範囲と並びを確かめる）。
 *   並びを AI や利用者が変えても安全の範囲が広がらない。
 * - 並べる規則は表 1 つ（`VIEW_RULES`）。評価（eval/flow-design の M4）で直す。
 */
import { z } from 'zod';
import type { UserRole } from './index';
import type { PageBlock, PageBlockType, PageDefinition } from './pages';
import type { FlowDefinition } from './flows';
import { isExternalSendNode, type FlowPartSpec } from './flows-core';
import { hasControlChars } from './pages-plan';
import {
  FLOW_PAGE_RUNS_KEY,
  FLOW_PAGE_ACTION_IDS,
  defaultFlowPageDefinition,
} from './flow-page';

export const VIEW_DEVICES = ['phone', 'tablet', 'pc'] as const;
export type ViewDevice = (typeof VIEW_DEVICES)[number];

export const VIEW_FREQUENCIES = ['per_event', 'daily', 'weekly', 'monthly'] as const;
export type ViewFrequency = (typeof VIEW_FREQUENCIES)[number];

/** 何のために開くか。省略時は頻度から決める（毎日・その都度＝入力、週・月＝見返し） */
export const VIEW_PURPOSES = ['input', 'approve', 'review'] as const;
export type ViewPurpose = (typeof VIEW_PURPOSES)[number];

export interface ViewProfile {
  /** 仕事の上での呼び名（オーナー・スタッフなど）。表示だけ */
  workRole?: string;
  orgRole: UserRole;
  device: ViewDevice;
  frequency: ViewFrequency;
  purpose?: ViewPurpose;
}

export const viewProfileSchema = z
  .object({
    workRole: z
      .string()
      .min(1)
      .max(20)
      .refine((v) => !hasControlChars(v), '制御文字は使えません')
      .optional(),
    orgRole: z.enum(['OWNER', 'ADMIN', 'MEMBER']),
    device: z.enum(VIEW_DEVICES),
    frequency: z.enum(VIEW_FREQUENCIES),
    purpose: z.enum(VIEW_PURPOSES).optional(),
  })
  .strict();

/** 保存の単位（役割×端末。個人ごとの保存は v1 ではしない＝設計書 D-6） */
export function profileKeyOf(p: Pick<ViewProfile, 'orgRole' | 'device'>): string {
  return `${p.orgRole}.${p.device}`;
}

export const VIEW_PROFILE_KEY_PATTERN = /^(OWNER|ADMIN|MEMBER)\.(phone|tablet|pc)$/;

export function purposeOf(p: Pick<ViewProfile, 'frequency' | 'purpose'>): ViewPurpose {
  if (p.purpose) return p.purpose;
  return p.frequency === 'daily' || p.frequency === 'per_event' ? 'input' : 'review';
}

// ── 並べる規則（表 1 つ。上から最初に当たった行を使う） ──────────────────────

export interface ViewRule {
  id: string;
  devices: readonly ViewDevice[];
  purposes: readonly ViewPurpose[];
  /** この順に並べる（ここに無い型は後ろに、正本の並びのまま） */
  order: readonly PageBlockType[];
  /** 隠す型 */
  hide: readonly PageBlockType[];
  note: string;
}

export const VIEW_RULES: readonly ViewRule[] = [
  {
    id: 'phone_approve',
    devices: ['phone'],
    purposes: ['approve'],
    order: ['text', 'list', 'heading', 'kpi', 'buttons'],
    hide: ['form', 'table'],
    note: 'スマホで承認する人: 承認の案内 → 履歴。入力は隠す',
  },
  {
    id: 'phone_input',
    devices: ['phone'],
    purposes: ['input'],
    order: ['heading', 'form', 'buttons', 'list', 'kpi', 'text'],
    hide: ['table'],
    note: 'スマホで毎日入れる人: 入力 → 実行 → 直近の一覧。表は隠す（横に長い）',
  },
  {
    id: 'phone_review',
    devices: ['phone'],
    purposes: ['review'],
    order: ['heading', 'kpi', 'list', 'text', 'form', 'buttons'],
    hide: ['table'],
    note: 'スマホで見返す人: 数字 → 一覧',
  },
  {
    id: 'wide',
    devices: ['pc', 'tablet'],
    purposes: ['input', 'approve', 'review'],
    order: ['heading', 'kpi', 'table', 'form', 'buttons', 'text'],
    hide: ['list'],
    note: 'PC・タブレット: 見出し → 数字 → 表（履歴）→ 入力。一覧は表と同じ中身なので隠す',
  },
];

export function viewRuleOf(profile: Pick<ViewProfile, 'device' | 'frequency' | 'purpose'>): ViewRule {
  const purpose = purposeOf(profile);
  return (
    VIEW_RULES.find((r) => r.devices.includes(profile.device) && r.purposes.includes(purpose)) ??
    (VIEW_RULES[VIEW_RULES.length - 1] as ViewRule)
  );
}

// ── 正本 ─────────────────────────────────────────────────

/** 承認があるフローの正本に入れる案内（スマホで承認する人の先頭に出す） */
export const FLOW_VIEW_APPROVAL_TEXT = '確認が要る実行は、受信の「承認」に届きます。中身を見てから押してください。';

/** 人が止めて確かめる所があるか（確認ノード、または外へ送るノード＝ランナーが必ず止める） */
function hasHumanCheck(def: FlowDefinition, parts: readonly FlowPartSpec[]): boolean {
  return def.nodes.some((n) => n.type === 'approval' || isExternalSendNode(n, parts));
}

/**
 * フローの結果ページの正本（全員で 1 枚）。出力ビルダーの最初の案に、履歴の一覧（スマホ向け）と、
 * 承認のあるフローなら案内の文を足す。LLM も乱数も使わない（同じフローなら毎回同じ）。
 */
export function canonicalFlowPage(def: FlowDefinition, title: string, parts: readonly FlowPartSpec[] = []): PageDefinition {
  const base = defaultFlowPageDefinition(def, title, parts);
  const blocks: PageBlock[] = [...base.blocks];
  blocks.push({
    type: 'list',
    source: { action: FLOW_PAGE_ACTION_IDS.query, key: FLOW_PAGE_RUNS_KEY },
    titleKey: 'date',
    subKey: 'status',
    empty: 'まだ実行がありません',
  });
  if (hasHumanCheck(def, parts)) blocks.push({ type: 'text', text: FLOW_VIEW_APPROVAL_TEXT });
  return { blocks, actions: base.actions };
}

// ── 並び（ViewPreset） ──────────────────────────────────────

export interface ViewPreset {
  profileKey: string;
  /** 正本のブロックの添字の並び（全部の添字をちょうど 1 回ずつ） */
  order: number[];
  /** 隠す添字 */
  hidden: number[];
}

export const viewPresetSchema = z
  .object({
    profileKey: z.string().regex(VIEW_PROFILE_KEY_PATTERN, '役割.端末 の形ではありません'),
    order: z.array(z.number().int().min(0)).max(40),
    hidden: z.array(z.number().int().min(0)).max(40),
  })
  .strict();

/** 規則でその人向けの並びを作る（正本は変えない） */
export function presetFor(page: Pick<PageDefinition, 'blocks'>, profile: ViewProfile): ViewPreset {
  const rule = viewRuleOf(profile);
  const rank = (type: PageBlockType) => {
    const i = rule.order.indexOf(type);
    return i < 0 ? rule.order.length : i;
  };
  const order = page.blocks
    .map((b, i) => ({ i, r: rank(b.type) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.i);
  const hidden = page.blocks.map((b, i) => (rule.hide.includes(b.type) ? i : -1)).filter((i) => i >= 0);
  return { profileKey: profileKeyOf(profile), order, hidden };
}

/** 並びの検査。問題が無ければ空配列（添字が範囲外・重複・抜け、隠す添字が範囲外） */
export function checkViewPreset(page: Pick<PageDefinition, 'blocks'>, preset: Pick<ViewPreset, 'order' | 'hidden'>): string[] {
  const n = page.blocks.length;
  const issues: string[] = [];
  const seen = new Set<number>();
  for (const i of preset.order) {
    if (!Number.isInteger(i) || i < 0 || i >= n) issues.push(`並びの ${i} は正本にありません`);
    else if (seen.has(i)) issues.push(`並びの ${i} が重複しています`);
    seen.add(i);
  }
  if (issues.length === 0 && seen.size !== n) issues.push('並びに正本のブロックが全部入っていません');
  for (const i of preset.hidden) {
    if (!Number.isInteger(i) || i < 0 || i >= n) issues.push(`隠す ${i} は正本にありません`);
  }
  return issues;
}

export class ViewPresetError extends Error {
  constructor(readonly issues: string[]) {
    super(issues.join(' / '));
    this.name = 'ViewPresetError';
  }
}

/**
 * 並びを当てたページ（見えるブロックだけ・並べ替え済み）。アクションは正本のまま。
 * 正本に無いブロックは足せない（並びは添字だけ）。並びが壊れていれば `ViewPresetError`。
 */
export function applyPreset(page: PageDefinition, preset: Pick<ViewPreset, 'order' | 'hidden'>): PageDefinition {
  const issues = checkViewPreset(page, preset);
  if (issues.length > 0) throw new ViewPresetError(issues);
  const hidden = new Set(preset.hidden);
  const blocks = preset.order.filter((i) => !hidden.has(i)).map((i) => page.blocks[i] as PageBlock);
  return { blocks, actions: page.actions };
}

export interface ComposedPage {
  /** 正本（全員で 1 枚） */
  page: PageDefinition;
  /** その人向けの並び */
  preset: ViewPreset;
  /** 使った規則の行 */
  ruleId: string;
}

/** フローとその人の使い方から、正本とその人向けの並びを作る（§3.6 の `composePage`）。LLM を使わない純粋関数 */
export function composePage(
  def: FlowDefinition,
  profile: ViewProfile,
  opts: { title: string; parts?: readonly FlowPartSpec[] },
): ComposedPage {
  const page = canonicalFlowPage(def, opts.title, opts.parts ?? []);
  return { page, preset: presetFor(page, profile), ruleId: viewRuleOf(profile).id };
}

/** 見える順のブロックの型（評価と画面のプレビューで使う） */
export function visibleBlockTypes(page: PageDefinition, preset: Pick<ViewPreset, 'order' | 'hidden'>): PageBlockType[] {
  return applyPreset(page, preset).blocks.map((b) => b.type);
}

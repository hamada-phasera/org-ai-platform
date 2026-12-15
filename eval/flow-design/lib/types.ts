/**
 * 動的ワークフローの評価（docs/design/dynamic-workflow.md §5）で使う形。
 *
 * - `Gold` は gold/*.json（題材ごとのゴールド）。
 * - `EvalOutput` は 1 回分のパイプラインの出力（伏せ字 → As-Is → To-Be → 画面の並び）。
 *   採点（score.ts）はこの形だけを読む。LLM は呼ばない。
 */

export type MatchGroups = string[][];

export interface GoldItem {
  id: string;
  text: string;
  source?: string;
  /** どれか 1 組の語をすべて含めば当たり（自動の対応づけの候補） */
  match: MatchGroups;
}

export interface GoldPain extends GoldItem {
  /** どの作業（S）の痛みか */
  task: string;
}

export type GoldRequirementKind = 'F' | 'U' | 'X';

export interface GoldRequirement extends GoldItem {
  kind: GoldRequirementKind;
  pains: string[];
  priority: 'must' | 'should';
}

export interface GoldNotDo extends GoldItem {
  pains: string[];
}

export interface GoldViewProfile {
  workRole?: string;
  orgRole: 'OWNER' | 'ADMIN' | 'MEMBER';
  device: 'phone' | 'tablet' | 'pc';
  frequency: 'daily' | 'weekly' | 'monthly' | 'per_event';
  purpose?: 'input' | 'approve' | 'review';
}

export interface GoldView {
  name: string;
  profile: GoldViewProfile;
  /** 期待の並び（ブロックの型の優先順）。正本にある型だけを、この順に、隠す型を除いて並べたものの先頭 3 つが期待 */
  priority: string[];
  hidden: string[];
}

export interface Gold {
  id: string;
  version: number;
  input: string;
  profile: GoldViewProfile;
  tasks: GoldItem[];
  pains: GoldPain[];
  requirements: GoldRequirement[];
  notDo: GoldNotDo[];
  views: GoldView[];
  thresholds: {
    M1: { min: number };
    M1b: { max: number };
    M2: { min: number; mustMin: number };
    M3: { min: number };
    M4: { min: number };
    M5: { max: number };
    M6: { max: number };
    M7: { asIsMin: number; toBeMin: number };
  };
}

// ── 出力（採点は形を信用しない。足りない所は空として数える） ──

export interface OutputGraphNode {
  id: string;
  kind: string;
  label: string;
  evidence?: string;
}

export interface OutputGraph {
  nodes: OutputGraphNode[];
  edges: { from: string; to: string; rel: string }[];
  /** 根拠が原文に無かった点（「推測」の印） */
  inferred?: string[];
}

export interface OutputTrace {
  nodeId: string;
  asIs: string[];
  pains: string[];
  humanPoint?: string;
}

export interface OutputFlow {
  name: string;
  /** 既存の FlowDefinition（検証は採点の側でも既存のスキーマに通す） */
  definition: unknown;
  trace: OutputTrace[];
  reason?: string;
}

export interface OutputGap {
  asIs: string[];
  kind: string;
  reason: string;
}

export interface OutputView {
  /** `役割.端末`（例: OWNER.phone） */
  profileKey: string;
  /** 何本目のフローの画面か */
  flow: number;
  /** 正本のブロックの型（並びどおり） */
  canonical: string[];
  /** その人に見える並び（隠したものは無い） */
  visible: string[];
}

export interface EvalOutput {
  meta?: Record<string, unknown>;
  /** LLM に渡した伏せ字済みの文章 */
  maskedText?: string;
  /** LLM に送った中身（M6 の伏せ字漏れの検査に使う） */
  llmPayloads?: string[];
  asIs?: OutputGraph;
  proposal?: { flows: OutputFlow[]; gaps: OutputGap[] };
  views?: OutputView[];
  /** 採用で作ったフロー（評価では DB に書かず、作る値だけを残す） */
  createdFlows?: { name: string; enabled: boolean }[];
  /** 採用までに人が加えた変更の数（M5。人がやったときだけ） */
  edits?: { count: number };
  /** 人が確かめた対応づけ（自動の候補より優先）。値が null なら「どれにも当たらない」 */
  mapping?: { asIs?: Record<string, string | null> };
}

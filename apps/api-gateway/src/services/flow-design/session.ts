// 業務の設計の聞き取り 1 回分（FlowDesignSession。docs/design/dynamic-workflow.md §3.3）。
//
// ■ 状態
//   INTAKE（伏せ字済みの文章だけ）→ ASIS_DRAFT（AI が図を出した）→ ASIS_CONFIRMED（人が「合っている」を押した）
//   → PROPOSED（案がある）→ ADOPTED（1 本以上を採用した）。確認を押すまで案には進めない（§7 P2 の完了条件）。
//   状態の移りは条件付きの updateMany（今の状態を条件にする）。同時に押されても 1 回だけ進む。
// ■ 保存するもの
//   伏せ字済みの文章・伏せた件数・使い方（ViewProfile）・図・案。**元の文章は保存しない**（ルートは伏せてから渡す）。
// ⚠️ テナントクライアント（authOf(request).db）だけを使う。他組織の id は 404。

import type { Prisma } from '@prisma/client';
import type { TenantDb } from '../../tenancy/tenant-db';
import type { MaskStats } from './mask-person';

export const FLOW_DESIGN_STATUSES = ['INTAKE', 'ASIS_DRAFT', 'ASIS_CONFIRMED', 'PROPOSED', 'ADOPTED'] as const;
export type FlowDesignStatus = (typeof FLOW_DESIGN_STATUSES)[number];

/** 聞き取りの文章の上限（§3.2）。伏せる前の長さで見る */
export const FLOW_DESIGN_TEXT_MAX = 4000;

export const SESSION_SELECT = {
  id: true,
  status: true,
  profile: true,
  maskedText: true,
  maskStats: true,
  asIsGraph: true,
  proposal: true,
  adoptedFlowIds: true,
  llm: true,
  promptVersion: true,
  catalogVersion: true,
  createdBy: true,
  createdAt: true,
  updatedAt: true,
} as const;

export interface SessionRow {
  id: string;
  status: string;
  profile: unknown;
  maskedText: string;
  maskStats: unknown;
  asIsGraph: unknown;
  proposal: unknown;
  adoptedFlowIds: unknown;
  llm: string | null;
  promptVersion: string | null;
  catalogVersion: string | null;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const json = (v: unknown) => v as Prisma.InputJsonValue;

export async function createSession(
  db: TenantDb,
  args: { maskedText: string; maskStats: MaskStats; profile: unknown; actorId: string | null },
): Promise<SessionRow> {
  return (await db.flowDesignSession.create({
    data: {
      orgId: db.orgId,
      status: 'INTAKE',
      profile: json(args.profile),
      maskedText: args.maskedText,
      maskStats: json(args.maskStats),
      adoptedFlowIds: json([]),
      createdBy: args.actorId,
    },
    select: SESSION_SELECT,
  })) as SessionRow;
}

export async function loadSession(db: TenantDb, id: string): Promise<SessionRow | null> {
  return (await db.flowDesignSession.findUnique({ where: { id }, select: SESSION_SELECT })) as SessionRow | null;
}

/**
 * 状態を条件にして書く（同時に押されたら後の方は false）。`from` のどれかの状態のときだけ書く。
 */
export async function advanceSession(
  db: TenantDb,
  id: string,
  from: readonly FlowDesignStatus[],
  data: {
    status: FlowDesignStatus;
    asIsGraph?: unknown;
    proposal?: unknown;
    adoptedFlowIds?: string[];
    llm?: string;
    promptVersion?: string;
    catalogVersion?: string;
  },
): Promise<boolean> {
  const res = await db.flowDesignSession.updateMany({
    where: { id, status: { in: [...from] } },
    data: {
      status: data.status,
      ...(data.asIsGraph !== undefined ? { asIsGraph: json(data.asIsGraph) } : {}),
      ...(data.proposal !== undefined ? { proposal: json(data.proposal) } : {}),
      ...(data.adoptedFlowIds !== undefined ? { adoptedFlowIds: json(data.adoptedFlowIds) } : {}),
      ...(data.llm !== undefined ? { llm: data.llm } : {}),
      ...(data.promptVersion !== undefined ? { promptVersion: data.promptVersion } : {}),
      ...(data.catalogVersion !== undefined ? { catalogVersion: data.catalogVersion } : {}),
    },
  });
  return res.count > 0;
}

/** 画面に返す形（元の文章は持っていないので、伏せ字済みの文章だけ） */
export function sessionView(row: SessionRow) {
  return {
    id: row.id,
    status: row.status,
    profile: row.profile,
    maskedText: row.maskedText,
    maskStats: row.maskStats,
    asIs: row.asIsGraph ?? null,
    proposal: row.proposal ?? null,
    adoptedFlowIds: Array.isArray(row.adoptedFlowIds) ? row.adoptedFlowIds : [],
    llm: row.llm,
    promptVersion: row.promptVersion,
    catalogVersion: row.catalogVersion,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

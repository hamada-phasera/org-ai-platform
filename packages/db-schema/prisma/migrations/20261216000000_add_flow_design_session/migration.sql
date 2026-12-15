-- 動的ワークフローの聞き取り。設計: docs/design/dynamic-workflow.md §3.3〜§3.5・§4
--
-- ■ 中身
--   FlowDesignSession（聞き取り 1 回分: 伏せ字済みの文章・As-Is の業務グラフ・To-Be の案・採用したフローの id）を新規に作る。
--   追加のみ（既存の表は変えない。アプリを前の版に戻してもこの表を読まないだけで動く）。
-- ■ 保存しないもの
--   聞き取りの元の文章（伏せ字の前）。gateway の mask-person を通した文章だけを maskedText に入れる。
-- ■ 消え方
--   組織を消すと消える（CASCADE）。adoptedFlowIds は FK にしない（フローを消しても設計の記録は残す）。
-- ■ RLS: Phase 2a には足さない（tenantDb で強制、raw SQL なし）。
--
-- ■ ロールバック（Prisma migrate に down は無いので手で流す）
--   DROP TABLE "FlowDesignSession";
--   DELETE FROM "_prisma_migrations" WHERE migration_name = '20261216000000_add_flow_design_session';

-- CreateTable
CREATE TABLE "FlowDesignSession" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'INTAKE',
    "profile" JSONB NOT NULL,
    "maskedText" TEXT NOT NULL,
    "maskStats" JSONB NOT NULL,
    "asIsGraph" JSONB,
    "proposal" JSONB,
    "adoptedFlowIds" JSONB NOT NULL DEFAULT '[]',
    "llm" TEXT,
    "promptVersion" TEXT,
    "catalogVersion" TEXT,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FlowDesignSession_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FlowDesignSession_orgId_updatedAt_idx" ON "FlowDesignSession"("orgId", "updatedAt");

-- AddForeignKey
ALTER TABLE "FlowDesignSession" ADD CONSTRAINT "FlowDesignSession_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;


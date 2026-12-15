import { defineConfig } from 'vitest/config';

// 評価の採点・パイプラインの単体テスト（npm run test:eval）。LLM・DB・外部 API は使わない（フィクスチャとスタブだけ）。
export default defineConfig({
  test: {
    include: ['__tests__/**/*.test.ts'],
  },
});

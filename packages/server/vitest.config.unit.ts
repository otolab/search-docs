import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: [
      'src/splitter/__tests__/**/*.test.ts',
      'src/discovery/__tests__/**/*.test.ts',
      'src/__tests__/watcher-process.test.ts',
      'src/__tests__/watcher-document-admission.test.ts',
      'src/__tests__/index-worker.test.ts',
      'src/embedding/__tests__/**/*.test.ts',
      'src/bin/__tests__/**/*.test.ts',
    ],
    exclude: ['**/node_modules/**', '**/dist/**', 'src/embedding/__tests__/openai-integration.test.ts'],
  },
});

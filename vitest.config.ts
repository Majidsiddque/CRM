import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // Refuse to start unless TEST_DATABASE_URL is a safe, local *_test database.
    globalSetup: ['./tests/global-setup.ts'],
    // Test files share tables, a global storage quota row and the job queue,
    // so they must not run at the same time.
    fileParallelism: false,
  },
});

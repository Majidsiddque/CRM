import { getTestDatabaseUrl } from './helpers/testDatabase.js';

// Runs once before any test file is loaded. If the test database configuration
// is missing or unsafe this throws, and Vitest aborts the whole run.
export function setup(): void {
  getTestDatabaseUrl();
}

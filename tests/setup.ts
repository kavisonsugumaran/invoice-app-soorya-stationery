import { vi } from "vitest";
import { existsSync } from "node:fs";

// Locally, DATABASE_URL/AUTH_SECRET come from .env.test (gitignored, same
// pattern as .env/.env.production). In CI these are already set directly
// by the workflow's `env:` block, so there's no file to load.
if (existsSync(".env.test")) {
  process.loadEnvFile(".env.test");
}

// unstable_cache/updateTag need a running Next.js server and throw without
// one. Tests read straight through to the database; updateTag is a spy so
// tests can assert that a write invalidates the right cache.
vi.mock("next/cache", () => ({
  unstable_cache: <T>(fn: T): T => fn,
  updateTag: vi.fn(),
}));

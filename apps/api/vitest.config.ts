import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig(async () => ({
  plugins: [
    cloudflareTest({
      wrangler: {
        configPath: "./wrangler.jsonc",
      },
      miniflare: {
        r2Buckets: ["ATTACHMENTS"],
        bindings: {
          GEMINI_API_KEY: "test-only",
          PUBLIC_API_URL: "https://api.example.test",
          DISCORD_API_BASE_URL: "https://discord.invalid/api/v10",
          TRANSLATION_ENABLED_INBOXES: '["inbox_public_test"]',
          DISCORD_BOT_TOKEN: "test-only",
          DISCORD_APPLICATION_ID: "100000000000000002",
          DISCORD_PUBLIC_KEY: "00".repeat(32),
          SESSION_SIGNING_KEY: "test-only-session-signing-key",
        },
      },
    }),
  ],
  test: {
    setupFiles: ["./test/setup.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts"],
      reporter: ["text", "html", "json", "json-summary"],
      reportsDirectory: "coverage",
      thresholds: {
        lines: 85,
        functions: 88,
        branches: 70,
        statements: 82,
        autoUpdate: (value) => Math.floor(value),
      },
    },
  },
  define: {
    __D1_MIGRATIONS__: JSON.stringify(await readD1Migrations("./migrations")),
  },
}));

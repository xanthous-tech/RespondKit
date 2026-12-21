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
          PUBLIC_API_URL: "https://api.example.test",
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
        lines: 95,
        functions: 100,
        branches: 86,
        statements: 95,
        autoUpdate: (value) => Math.floor(value),
      },
    },
  },
  define: {
    __D1_MIGRATIONS__: JSON.stringify(await readD1Migrations("./migrations")),
  },
}));

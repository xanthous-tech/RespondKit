import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts"],
      reporter: ["text", "html", "json", "json-summary"],
      reportsDirectory: "coverage",
      thresholds: {
        lines: 48,
        functions: 41,
        branches: 40,
        statements: 47,
        autoUpdate: (value) => Math.floor(value),
      },
    },
  },
});

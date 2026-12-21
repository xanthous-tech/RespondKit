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
        lines: 85,
        functions: 76,
        branches: 79,
        statements: 85,
        autoUpdate: (value) => Math.floor(value),
      },
    },
  },
});

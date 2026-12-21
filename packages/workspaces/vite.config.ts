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
        lines: 54,
        functions: 36,
        branches: 35,
        statements: 53,
        autoUpdate: (value) => Math.floor(value),
      },
    },
  },
});

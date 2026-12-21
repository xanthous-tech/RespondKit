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
        lines: 84,
        functions: 75,
        branches: 77,
        statements: 84,
        autoUpdate: (value) => Math.floor(value),
      },
    },
  },
});

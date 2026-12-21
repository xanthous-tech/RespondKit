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
        lines: 91,
        functions: 77,
        branches: 90,
        statements: 90,
        autoUpdate: (value) => Math.floor(value),
      },
    },
  },
});

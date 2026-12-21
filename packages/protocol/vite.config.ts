import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: {
    attw: {
      level: "error",
      profile: "esm-only",
    },
    clean: true,
    dts: true,
    entry: ["src/index.ts"],
    format: ["esm"],
    platform: "neutral",
    publint: {
      strict: true,
    },
    sourcemap: true,
    target: "es2022",
  },
  test: {
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts"],
      reporter: ["text", "html", "json", "json-summary"],
      reportsDirectory: "coverage",
      thresholds: {
        lines: 91,
        functions: 88,
        branches: 86,
        statements: 91,
        autoUpdate: (value) => Math.floor(value),
      },
    },
  },
});

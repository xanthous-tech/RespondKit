import { recommended as effectRecommended } from "@effect/tsgo/oxlint-presets";
import { defineConfig } from "vite-plus";

const generatedAndOutputIgnorePatterns = [
  "**/*.gen.*",
  "**/.source/**",
  "**/worker-configuration.d.ts",
  "**/coverage/**",
  "**/dist/**",
  "**/dist-ssr/**",
  "**/build/**",
  "**/.output/**",
  "**/.tanstack/**",
  "**/.wrangler/**",
  "**/artifacts/**",
  "localization/generated/**",
  "native/**",
];

const effectOnlyInTheBackend = {
  patterns: [
    {
      group: ["effect", "effect/*", "@effect/*"],
      message:
        "Effect code lives in apps/api/src/backend. Everything else calls it through the boundary.",
    },
  ],
};

const operationsReachTheOutsideThroughServices = {
  patterns: [
    {
      group: [
        "drizzle-orm",
        "drizzle-orm/*",
        "../services/db",
        "../services/db.*",
        "../schema",
        "../schema/*",
        "../boundary",
        "../boundary.*",
        "../../db",
        "../../db.*",
      ],
      message:
        "An operation never touches Drizzle or raw D1 directly. Use a repository or service from apps/api/src/backend.",
    },
  ],
};

const legacyComplexityFiles = [
  "apps/widget/src/demo-api.ts",
  "packages/api-client/src/client.ts",
  "packages/paraglide-resources/src/index.ts",
  "packages/react-native/src/screen.tsx",
  "packages/react/src/widget/respondkit-widget.tsx",
  "packages/react/src/widget/unread-replies.test.tsx",
  "packages/react/src/widget/use-respondkit.ts",
];

const legacyCurlyFiles = [
  "apps/native-example/App.tsx",
  "apps/native-example/demo-client.ts",
  "apps/web/scripts/agent-docs.ts",
  "apps/web/src/routes/docs/$.tsx",
  "apps/widget/src/demo-api.ts",
  "packages/api-client/src/client.ts",
  "packages/api-client/src/uploads.ts",
  "packages/paraglide-resources/src/index.test.ts",
  "packages/paraglide-resources/src/index.ts",
  "packages/protocol/src/ids.ts",
  "packages/react-native/src/attachment-picker.tsx",
  "packages/react-native/src/files.ts",
  "packages/react-native/src/messages.ts",
  "packages/react-native/src/native.ts",
  "packages/react-native/src/screen.test.tsx",
  "packages/react-native/src/screen.tsx",
  "packages/react-native/src/store.test.ts",
  "packages/react-native/src/store.ts",
  "packages/react/src/widget/browser-identity.ts",
  "packages/react/src/widget/customer-history.test.tsx",
  "packages/react/src/widget/email-prompt.tsx",
  "packages/react/src/widget/message-composer.tsx",
  "packages/react/src/widget/message-list.tsx",
  "packages/react/src/widget/messages.test.ts",
  "packages/react/src/widget/messages.ts",
  "packages/react/src/widget/respondkit-widget.test.tsx",
  "packages/react/src/widget/respondkit-widget.tsx",
  "packages/react/src/widget/unread-replies.test.tsx",
  "packages/react/src/widget/use-reply-status.ts",
  "packages/react/src/widget/use-respondkit.ts",
  "scripts/check-npm-packages.ts",
  "scripts/generate-localizations.ts",
  "scripts/lib/npm-release.mjs",
  "scripts/native-strings.test.mjs",
  "scripts/publish-npm.mjs",
  "scripts/validate-npm-release.ts",
];

const legacyMaxDepthFiles = [
  "packages/api-client/src/client.ts",
  "packages/paraglide-resources/src/index.ts",
  "packages/react/src/widget/use-respondkit.ts",
];

const legacyNestedTernaryFiles = [
  "packages/paraglide-android/src/index.ts",
  "packages/paraglide-resources/src/index.ts",
  "packages/react-native/src/attachment-picker.tsx",
  "packages/react-native/src/files.ts",
  "packages/react-native/src/messages.ts",
  "packages/react-native/src/screen.tsx",
  "packages/react-native/src/store.ts",
  "packages/react/src/widget/customer-history.test.tsx",
  "packages/react/src/widget/messages.ts",
  "packages/react/src/widget/unread-replies.test.tsx",
  "packages/react/src/widget/use-respondkit.ts",
];

const legacyOneDeclaratorFiles = [
  "packages/api-client/src/uploads.ts",
  "packages/react-native/src/files.ts",
];

export default defineConfig({
  fmt: {
    ignorePatterns: [
      "docs/**",
      "packages/react/src/widget/messages.ts",
      "packages/react-native/src/messages.ts",
      ...generatedAndOutputIgnorePatterns,
      "**/node_modules/**",
    ],
  },
  lint: {
    categories: {
      correctness: "error",
    },
    ignorePatterns: generatedAndOutputIgnorePatterns,
    plugins: [
      "typescript",
      "react",
      "jsx-a11y",
      "unicorn",
      "import",
      ...(effectRecommended.plugins ?? []),
    ],
    jsPlugins: [
      { name: "vite-plus", specifier: "vite-plus/oxlint-plugin" },
      { name: "project", specifier: "./tooling/vite-plus/project-plugin.mjs" },
    ],
    overrides: [
      {
        files: ["**/test/**", "**/*.test.{ts,tsx,js,jsx,mjs}", "**/*.spec.{ts,tsx,js,jsx,mjs}"],
        rules: {
          "effecttsgo/unstable-api-usage": "off",
          "project/no-effect-run": "off",
        },
      },
      {
        files: ["apps/**", "packages/**", "scripts/**"],
        rules: { "no-restricted-imports": ["error", effectOnlyInTheBackend] },
      },
      {
        files: ["apps/api/src/backend/**"],
        rules: { "no-restricted-imports": "off", "project/no-throw": "error" },
      },
      {
        files: ["apps/api/src/backend/operations/**"],
        rules: { "no-restricted-imports": ["error", operationsReachTheOutsideThroughServices] },
      },
      {
        files: ["apps/api/src/backend/boundary.ts"],
        rules: { "effecttsgo/strict-effect-provide": "off", "project/no-effect-run": "off" },
      },
      {
        files: ["apps/api/src/backend/**/*.test.ts"],
        rules: { "effecttsgo/strict-effect-provide": "off", "project/no-throw": "off" },
      },
      {
        files: legacyComplexityFiles,
        rules: { complexity: "off" },
      },
      {
        files: legacyCurlyFiles,
        rules: { curly: "off" },
      },
      {
        files: legacyMaxDepthFiles,
        rules: { "max-depth": "off" },
      },
      {
        files: legacyNestedTernaryFiles,
        rules: { "no-nested-ternary": "off" },
      },
      {
        files: legacyOneDeclaratorFiles,
        rules: { "project/one-declarator": "off" },
      },
      {
        files: ["apps/widget/src/playground.tsx"],
        rules: { "jsx-a11y/label-has-associated-control": "off" },
      },
      {
        files: ["packages/react/src/widget/respondkit-widget.tsx"],
        rules: { "jsx-a11y/prefer-tag-over-role": "off" },
      },
      {
        files: [
          "packages/react-native/src/attachment-picker.tsx",
          "packages/react-native/src/screen.tsx",
          "packages/react/src/widget/use-reply-status.ts",
        ],
        rules: { "react/exhaustive-deps": "off" },
      },
      {
        files: ["packages/react/src/widget/message-text.tsx"],
        rules: { "react/immutability": "off" },
      },
      {
        files: ["packages/react-native/src/screen.test.tsx"],
        rules: { "react/no-array-index-key": "off" },
      },
      {
        files: [
          "packages/react-native/src/screen.tsx",
          "packages/react/src/widget/respondkit-widget.tsx",
          "packages/react/src/widget/use-respondkit.ts",
        ],
        rules: { "react/refs": "off" },
      },
      {
        files: [
          "packages/react-native/src/screen.tsx",
          "packages/react/src/widget/message-composer.tsx",
          "packages/react/src/widget/use-reply-status.ts",
          "packages/react/src/widget/use-respondkit.ts",
        ],
        rules: { "react/set-state-in-effect": "off" },
      },
    ],
    options: {
      denyWarnings: true,
      reportUnusedDisableDirectives: "error",
      typeAware: true,
      typeCheck: true,
    },
    rules: {
      ...effectRecommended.rules,
      "effecttsgo/any-unknown-in-error-context": "error",
      "effecttsgo/effect-try-without-catch": "error",
      "effecttsgo/global-console-in-effect": "error",
      "effecttsgo/global-date-in-effect": "error",
      "effecttsgo/global-fetch-in-effect": "error",
      "effecttsgo/global-random-in-effect": "error",
      "effecttsgo/global-timers-in-effect": "error",
      "effecttsgo/process-env-in-effect": "error",
      "effecttsgo/strict-effect-provide": "error",
      "effecttsgo/try-catch-in-effect-gen": "error",
      "effecttsgo/unknown-in-effect-catch": "error",
      "effecttsgo/unsafe-effect-type-assertion": "error",
      complexity: ["error", { max: 20, variant: "modified" }],
      curly: ["error", "all"],
      "max-depth": ["error", 3],
      "max-params": ["error", 4],
      "no-else-return": ["error", { allowElseIf: false }],
      "no-nested-ternary": "error",
      "import/no-cycle": "error",
      "project/no-effect-die": "error",
      "project/no-effect-run": "error",
      "project/no-exact-forwarder": "error",
      "project/no-forwarding-module": "error",
      "project/one-declarator": "error",
      "project/require-targeted-disable": "error",
      "project/jsx-no-leaked-condition": "error",
      "react/exhaustive-deps": "error",
      "react/no-array-index-key": "error",
      "react/no-danger": "error",
      "react/rules-of-hooks": "error",
      "typescript/ban-ts-comment": [
        "error",
        {
          "ts-check": false,
          "ts-expect-error": "allow-with-description",
          "ts-ignore": true,
          "ts-nocheck": true,
          minimumDescriptionLength: 3,
        },
      ],
      "unicorn/no-document-cookie": "error",
      "vite-plus/prefer-vite-plus-imports": "error",
    },
  },
  staged: {
    "*.{js,ts,cjs,mjs,cts,mts,jsx,tsx,json,jsonc,css}": [
      "vp fmt --write --no-error-on-unmatched-pattern",
      "vp lint --fix --no-error-on-unmatched-pattern",
    ],
  },
  run: {
    cache: true,
  },
});

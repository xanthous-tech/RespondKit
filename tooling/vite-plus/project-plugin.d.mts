import type { RuleTester } from "vite-plus/lint/plugins-dev";

type ProjectRule = Parameters<RuleTester["run"]>[1];

export declare const effectDiagnosticDirective: RegExp;

declare const projectPlugin: {
  rules: Record<string, ProjectRule> & {
    "require-targeted-disable": ProjectRule;
    "no-exact-forwarder": ProjectRule;
    "no-forwarding-module": ProjectRule;
    "no-effect-die": ProjectRule;
    "no-effect-run": ProjectRule;
    "no-throw": ProjectRule;
  };
};

export default projectPlugin;

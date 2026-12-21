/// <reference types="node" />

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import {
  inboxConfigurationSchema,
  productConfigurationSchema,
  workspaceConfigurationSchema,
} from "@respondkit/workspaces";
import { z } from "zod";

const configuredInboxSchema = inboxConfigurationSchema
  .extend({
    discord: z.unknown().optional(),
  })
  .transform(({ discord: _discord, ...inbox }) => inbox);

const configuredProductSchema = productConfigurationSchema.extend({
  inboxes: z.array(configuredInboxSchema).min(1).max(100),
});

const configuredWorkspaceSchema = workspaceConfigurationSchema.extend({
  products: z.array(configuredProductSchema).min(1).max(100),
});

export const topologyConfigurationSchema = z
  .strictObject({
    workspaces: z.array(configuredWorkspaceSchema).min(1).max(100),
  })
  .superRefine((configuration, context) => {
    const workspaceIds = new Set<string>();
    const workspaceSlugs = new Set<string>();
    const seen = { productIds: new Set<string>(), inboxIds: new Set<string>() };

    for (const [workspaceIndex, workspace] of configuration.workspaces.entries()) {
      addUniqueIssue(context, workspaceIds, workspace.id, ["workspaces", workspaceIndex, "id"]);
      addUniqueIssue(context, workspaceSlugs, workspace.slug, [
        "workspaces",
        workspaceIndex,
        "slug",
      ]);

      validateProducts(context, workspace.products, workspaceIndex, seen);
    }
  });

function validateProducts(
  context: z.RefinementCtx,
  products: TopologyConfiguration["workspaces"][number]["products"],
  workspaceIndex: number,
  seen: { readonly productIds: Set<string>; readonly inboxIds: Set<string> },
): void {
  const productSlugs = new Set<string>();

  for (const [productIndex, product] of products.entries()) {
    addUniqueIssue(context, seen.productIds, product.id, [
      "workspaces",
      workspaceIndex,
      "products",
      productIndex,
      "id",
    ]);
    addUniqueIssue(context, productSlugs, product.slug, [
      "workspaces",
      workspaceIndex,
      "products",
      productIndex,
      "slug",
    ]);

    validateInboxes(
      context,
      product.inboxes,
      ["workspaces", workspaceIndex, "products", productIndex],
      seen.inboxIds,
    );
  }
}

function validateInboxes(
  context: z.RefinementCtx,
  inboxes: TopologyConfiguration["workspaces"][number]["products"][number]["inboxes"],
  productPath: readonly PropertyKey[],
  inboxIds: Set<string>,
): void {
  for (const [inboxIndex, inbox] of inboxes.entries()) {
    const path = [...productPath, "inboxes", inboxIndex] as const;
    addUniqueIssue(context, inboxIds, inbox.id, [...path, "id"]);

    const origins = new Set<string>();
    for (const [originIndex, origin] of inbox.allowedOrigins.entries()) {
      addUniqueIssue(context, origins, origin, [...path, "allowedOrigins", originIndex]);
    }
  }
}

export type TopologyConfiguration = z.infer<typeof topologyConfigurationSchema>;

function addUniqueIssue(
  context: z.RefinementCtx,
  values: Set<string>,
  value: string,
  path: readonly PropertyKey[],
): void {
  if (values.has(value)) {
    context.addIssue({
      code: "custom",
      message: `Duplicate configuration value: ${value}`,
      path: [...path],
    });
    return;
  }

  values.add(value);
}

export async function loadTopologyConfiguration(path: string): Promise<TopologyConfiguration> {
  const absolutePath = resolve(path);
  let source: string;

  try {
    source = await readFile(absolutePath, "utf8");
  } catch (error) {
    throw new Error(`Unable to read topology configuration at ${absolutePath}`, { cause: error });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (error) {
    throw new Error(`Topology configuration is not valid JSON: ${absolutePath}`, { cause: error });
  }

  const result = topologyConfigurationSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(z.prettifyError(result.error));
  }

  return result.data;
}

export function buildTopologySeedSql(configuration: TopologyConfiguration): string {
  const statements = ["PRAGMA foreign_keys = ON;"];

  for (const workspace of configuration.workspaces) {
    statements.push(
      `INSERT INTO workspace (id, slug, name, status) VALUES (${sqlText(workspace.id)}, ${sqlText(workspace.slug)}, ${sqlText(workspace.name)}, 'active') ON CONFLICT(id) DO UPDATE SET slug = excluded.slug, name = excluded.name, status = 'active', updated_at = unixepoch() * 1000;`,
    );

    for (const product of workspace.products) {
      statements.push(
        `INSERT INTO product (id, workspace_id, slug, name) VALUES (${sqlText(product.id)}, ${sqlText(workspace.id)}, ${sqlText(product.slug)}, ${sqlText(product.name)}) ON CONFLICT(id) DO UPDATE SET workspace_id = excluded.workspace_id, slug = excluded.slug, name = excluded.name, updated_at = unixepoch() * 1000;`,
      );

      for (const inbox of product.inboxes) {
        appendInboxSeedSql(statements, workspace.id, product.id, inbox);
      }
    }
  }

  return `${statements.join("\n")}\n`;
}

function appendInboxSeedSql(
  statements: string[],
  workspaceId: string,
  productId: string,
  inbox: TopologyConfiguration["workspaces"][number]["products"][number]["inboxes"][number],
): void {
  statements.push(
    `INSERT INTO inbox (id, workspace_id, product_id, name, status, default_locale, email_config) VALUES (${sqlText(inbox.id)}, ${sqlText(workspaceId)}, ${sqlText(productId)}, ${sqlText(inbox.name)}, 'active', ${sqlNullableText(inbox.defaultLocale)}, ${sqlNullableText(inbox.email ? JSON.stringify(inbox.email) : undefined)}) ON CONFLICT(id) DO UPDATE SET workspace_id = excluded.workspace_id, product_id = excluded.product_id, name = excluded.name, status = 'active', default_locale = excluded.default_locale, email_config = excluded.email_config, updated_at = unixepoch() * 1000;`,
  );

  const originValues = inbox.allowedOrigins.map((origin) => sqlText(origin)).join(", ");
  statements.push(
    `DELETE FROM allowed_origin WHERE workspace_id = ${sqlText(workspaceId)} AND inbox_id = ${sqlText(inbox.id)} AND origin NOT IN (${originValues});`,
  );

  for (const origin of inbox.allowedOrigins) {
    const originId = stableConfigurationId("origin", [workspaceId, inbox.id, origin]);
    statements.push(
      `INSERT INTO allowed_origin (id, workspace_id, inbox_id, origin) VALUES (${sqlText(originId)}, ${sqlText(workspaceId)}, ${sqlText(inbox.id)}, ${sqlText(origin)}) ON CONFLICT(workspace_id, inbox_id, origin) DO UPDATE SET id = excluded.id;`,
    );
  }
}

export function listPublicInboxIds(configuration: TopologyConfiguration): readonly string[] {
  const inboxIds: string[] = [];
  for (const workspace of configuration.workspaces) {
    for (const product of workspace.products) {
      for (const inbox of product.inboxes) {
        inboxIds.push(inbox.id);
      }
    }
  }
  return inboxIds;
}

function stableConfigurationId(prefix: string, parts: readonly string[]): string {
  const digest = createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 24);
  return `${prefix}_${digest}`;
}

function sqlText(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function sqlNullableText(value: string | undefined): string {
  return value === undefined ? "NULL" : sqlText(value);
}

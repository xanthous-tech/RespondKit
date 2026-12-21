import { describe, expect, it } from "vite-plus/test";

import { buildTopologySeedSql, listPublicInboxIds, topologyConfigurationSchema } from "./topology";

function baseTopology(extraInboxFields: Record<string, unknown> = {}) {
  return {
    workspaces: [
      {
        id: "workspace_test",
        slug: "test-workspace",
        name: "Test workspace",
        products: [
          {
            id: "product_test",
            slug: "test-product",
            name: "Test product",
            inboxes: [
              {
                id: "inbox_first",
                name: "First inbox",
                allowedOrigins: ["https://first.example.com"],
                ...extraInboxFields,
              },
              {
                id: "inbox_second",
                name: "Second inbox",
                allowedOrigins: ["https://second.example.com"],
                email: {
                  from: "support@example.com",
                  name: "Support",
                  replyDomain: "reply.example.com",
                },
              },
            ],
          },
        ],
      },
    ],
  };
}

describe("topologyConfigurationSchema", () => {
  it("validates topology without Discord settings and seeds only workspace, product, inbox, and origins", async () => {
    const configuration = topologyConfigurationSchema.parse(baseTopology());
    expect(listPublicInboxIds(configuration)).toEqual(["inbox_first", "inbox_second"]);

    const sql = await buildTopologySeedSql(configuration);
    expect(sql).toContain("INSERT INTO workspace");
    expect(sql).toContain("INSERT INTO product");
    expect(sql).toContain("INSERT INTO inbox");
    expect(sql).toContain("INSERT INTO allowed_origin");
    expect(sql).not.toContain("discord_integration");
    expect(sql).not.toContain("discord_operator_allowlist");
  });

  it("ignores optional legacy discord and email.operator fields without seeding them", async () => {
    const configuration = topologyConfigurationSchema.parse(
      baseTopology({
        email: {
          from: "support@example.com",
          name: "Support",
          replyDomain: "reply.example.com",
          operator: {
            forwardTo: "owner@example.net",
            allowedReplyFrom: ["owner@example.net"],
          },
        },
        discord: {
          id: "discord_legacy",
          applicationId: "100000000000000001",
        },
      }),
    );

    const sql = await buildTopologySeedSql(configuration);
    expect(sql).not.toContain("discord_integration");
    expect(sql).not.toContain("discord_operator_allowlist");
    expect(sql).not.toContain("forwardTo");
  });

  it("rejects duplicate inbox IDs", () => {
    const topology = baseTopology();
    topology.workspaces[0]!.products[0]!.inboxes[1]!.id = "inbox_first";

    const result = topologyConfigurationSchema.safeParse(topology);
    expect(result.success).toBe(false);
  });
});

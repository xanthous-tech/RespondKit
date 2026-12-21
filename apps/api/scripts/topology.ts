/// <reference types="node" />

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { z } from "zod";

import {
  buildTopologySeedSql,
  listPublicInboxIds,
  topologyConfigurationSchema,
  type TopologyConfiguration,
} from "../src/domain/topology";

export {
  buildTopologySeedSql,
  listPublicInboxIds,
  topologyConfigurationSchema,
  type TopologyConfiguration,
};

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

import { runInboundThreadEmail, runScheduledEmailDelivery } from "./backend/boundary";
import type { Env } from "./env";
import { createHttpApp } from "./http";

const app = createHttpApp();

export default {
  fetch: app.fetch,
  email: runInboundThreadEmail,
  async scheduled(_event: ScheduledController, env: Env) {
    await runScheduledEmailDelivery(env);
  },
};

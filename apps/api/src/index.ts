import { deliverPendingEmails, receiveThreadEmail } from "./email";
import type { Env } from "./env";
import { createHttpApp } from "./http";

const app = createHttpApp();

export default {
  fetch: app.fetch,
  email: receiveThreadEmail,
  async scheduled(_event: ScheduledController, env: Env) {
    await deliverPendingEmails(env);
  },
};

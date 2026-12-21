import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "sqlite",
  schema: ["./src/backend/schema/workspaces.ts", "./src/backend/schema/conversations.ts"],
  out: "./migrations",
});

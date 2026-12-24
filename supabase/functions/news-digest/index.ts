import { createHandler } from "./handler.ts";

const required = (name: string) => {
  const value = Deno.env.get(name);
  if (!value) throw new Error("Missing environment variable " + name);
  return value;
};
Deno.serve(createHandler({
  databaseUrl: required("SUPABASE_URL"),
  databaseKey: required("SUPABASE_SERVICE_ROLE_KEY"),
  cronSecret: required("DIGEST_CRON_SECRET"),
  geminiKey: required("GEMINI_API_KEY"),
  geminiModel: Deno.env.get("GEMINI_MODEL") || "gemini-3.6-flash",
  lineToken: required("LINE_CHANNEL_ACCESS_TOKEN"),
  lineRecipient: required("LINE_RECIPIENT_ID"),
}));

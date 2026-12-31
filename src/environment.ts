export const environment = Deno.env.get("RUNHOOK_ENV") ?? "development";
if (!["development", "staging", "production"].includes(environment)) {
  throw new Error("Invalid RUNHOOK_ENV");
}
export const production = environment === "production";
export const staging = environment === "staging";
if (environment !== "development" && !Deno.env.get("RUNHOOK_ADMIN_TOKEN")) {
  throw new Error("Set RUNHOOK_ADMIN_TOKEN for staging and production");
}

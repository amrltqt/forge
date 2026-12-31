import { Cron } from "croner";
import { getAction, listBindings, registryDb, saveBinding, type Schedule } from "./db.ts";
import { enqueueSchedule } from "./events.ts";
import { withModels } from "./models.ts";
import { object, prepareInput } from "./parameters.ts";
import { resumeDeliveries } from "./actions.ts";

export function nextRun(cron: string, timezone: string, now: Date) {
  if (cron.length > 256 || cron.split(/\s+/).length !== 5 || !/^[0-9*,\/ -]+$/.test(cron)) {
    throw new Error("Expected five numeric cron fields: minute hour day month weekday");
  }
  if (!timezone.trim()) throw new Error("Expected an IANA timezone");
  new Intl.DateTimeFormat("en", { timeZone: timezone });
  const next = new Cron(cron, { timezone, paused: true }).nextRun(now);
  if (!next || !(next > now)) throw new Error("Cron has no future occurrence");
  return next.toISOString();
}

export function scheduleOptions(
  action: string,
  args: Record<string, unknown>,
  enabled: boolean,
): Schedule {
  const { cron, timezone = "UTC", input = {} } = args;
  if (typeof cron !== "string" || typeof timezone !== "string" || !object(input)) {
    throw new Error("Expected cron, timezone and input object");
  }
  prepareInput(getAction(action).parameters, input);
  const next = nextRun(cron.trim(), timezone, new Date());
  return { cron: cron.trim(), timezone, input, nextRunAt: enabled ? next : null };
}

// One outstanding occurrence per binding, even after several missed intervals.
export async function tickSchedules(at?: Date) {
  const count = await withModels(() => {
    const now = at ?? new Date();
    const iso = now.toISOString();
    let queued = 0;
    for (const binding of listBindings()) {
      if (
        binding.type !== "schedule" || !binding.enabled || !binding.nextRunAt ||
        binding.nextRunAt > iso
      ) continue;
      try {
        const nextRunAt = nextRun(binding.cron, binding.timezone, now);
        const due = binding.nextRunAt;
        registryDb.atomic("schedule", () => {
          enqueueSchedule(binding, due);

          saveBinding({ ...binding, nextRunAt });
        });
        queued++;
      } catch (error) {
        console.error("Schedule failed", binding.name, error);
      }
    }
    return Promise.resolve(queued);
  });
  if (count) resumeDeliveries();
  return count;
}

export function startScheduler() {
  async function poll() {
    try {
      await tickSchedules();
    } catch (error) {
      console.error("Schedule polling failed", error);
    }
    setTimeout(poll, 60000 - Date.now() % 60000);
  }
  void poll();
}

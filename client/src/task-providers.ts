import type { HubConnection } from "./connection.js";
import {
  taskDispatchResultSchema, taskProviderCatalogSchema,
  type TaskDispatchInput, type TaskDispatchResult, type TaskProviderCatalog, type TaskTarget,
} from "../../src/client-protocol/task-providers.js";

/** Target lists are cheap to keep and expensive to refetch (a board with a few
 * hundred projects), so one catalog serves many keystrokes. */
export const TASK_CATALOG_TTL_MS = 5 * 60_000;

export async function loadTaskCatalog(connection: HubConnection, signal: AbortSignal, refresh = false): Promise<TaskProviderCatalog> {
  return taskProviderCatalogSchema.parse(await connection.http(`/api/task-providers${refresh ? "?refresh=1" : ""}`, { signal }));
}

export async function dispatchTask(connection: HubConnection, input: TaskDispatchInput, signal: AbortSignal): Promise<TaskDispatchResult> {
  return taskDispatchResultSchema.parse(await connection.http("/api/task-providers/dispatch", {
    method: "POST",
    signal,
    body: JSON.stringify(input),
  }));
}

export const taskTargetLabel = (target: TaskTarget) => {
  const base = target.name && target.name !== target.slug ? `${target.name} · ${target.slug}` : target.slug;
  return target.local ? `${base}（本机）` : base;
};

/** Ranks a target for the `@` menu. Aliases and notes are searchable, matching
 * how the board's own picker behaves (pinyin is not attempted here). A target
 * the Host reports as this machine also answers to the words people use for it. */
function score(target: TaskTarget, query: string): number {
  if (!query) return 1;
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return 1;
  const haystack = [target.slug, target.name, ...target.aliases, target.note,
    ...(target.local ? ["本机", "本地", "local", "localhost"] : [])].map(value => value.toLowerCase());
  let total = 0;
  for (const word of words) {
    let best = 0;
    for (const value of haystack) {
      if (!value) continue;
      if (value === word) best = Math.max(best, 100);
      else if (value.startsWith(word)) best = Math.max(best, 70);
      else if (value.includes(word)) best = Math.max(best, 40);
      else if (subsequence(value, word)) best = Math.max(best, 15);
    }
    // Every word must match somewhere, or the target is not a candidate.
    if (!best) return 0;
    total += best;
  }
  return total;
}

function subsequence(value: string, word: string): boolean {
  let at = 0;
  for (const character of word) {
    at = value.indexOf(character, at);
    if (at < 0) return false;
    at += 1;
  }
  return true;
}

export type TaskTargetMatch = { devices: TaskTarget[]; projects: TaskTarget[] };

/** Filters and orders both lists at once. A device narrowed first keeps working:
 * its slug is prepended to the query so the project list follows the device.
 * `limit` defaults to no cut: the menu scrolls, so a device must never drop out
 * of the list just because its slug sorts late. */
export function matchTaskTargets(catalog: TaskProviderCatalog, query: string, device?: string, limit = 0): TaskTargetMatch {
  const rank = (targets: TaskTarget[]) => targets
    .map(target => ({ target, score: score(target, query) }))
    .filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score
      || Number(!!b.target.local) - Number(!!a.target.local)
      || a.target.slug.localeCompare(b.target.slug))
    .slice(0, limit > 0 ? limit : undefined)
    .map(entry => entry.target);
  const projects = device
    ? catalog.projects.filter(target => !target.devices.length || target.devices.includes(device))
    : catalog.projects;
  return { devices: rank(catalog.devices), projects: rank(projects) };
}

/** The provider a picked target came from: the one that answered the lists. */
export const taskTargetProvider = (catalog: TaskProviderCatalog): string | undefined => catalog.targetProviderId ?? undefined;
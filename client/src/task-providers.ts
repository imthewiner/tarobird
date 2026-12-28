import type { TaskTransport } from "./task-transport.js";
import {
  taskDispatchResultSchema, taskProviderActionSchema, taskProviderAttachmentDeleteResultSchema,
  taskProviderAttachmentDownloadSchema, taskProviderAttachmentUploadResultSchema, taskProviderCatalogSchema,
  taskProviderMirrorSchema, taskProviderTaskDetailResponseSchema, taskProviderTaskRunResponseSchema, taskProviderTasksSchema, taskTitleMaxLength,
  type TaskDispatchInput, type TaskDispatchResult, type TaskProviderAction, type TaskProviderAttachmentDownload,
  type TaskProviderAttachmentUploadResult, type TaskProviderCatalog, type TaskProviderMirror, type TaskProviderTaskDetailResponse,
  type TaskProviderTaskRunResponse, type TaskProviderTasks, type TaskProviderTasksQuery, type TaskTarget,
} from "../../src/client-protocol/task-providers.js";

/** Target lists are cheap to keep and expensive to refetch (a board with a few
 * hundred projects), so one catalog serves many keystrokes. */
export const TASK_CATALOG_TTL_MS = 5 * 60_000;

export async function loadTaskCatalog(connection: TaskTransport, signal: AbortSignal, refresh = false): Promise<TaskProviderCatalog> {
  return taskProviderCatalogSchema.parse(await connection.http(`/api/task-providers${refresh ? "?refresh=1" : ""}`, { signal }));
}

export async function dispatchTask(connection: TaskTransport, input: TaskDispatchInput, signal: AbortSignal): Promise<TaskDispatchResult> {
  return taskDispatchResultSchema.parse(await connection.http("/api/task-providers/dispatch", {
    method: "POST",
    signal,
    body: JSON.stringify(input),
  }));
}

export async function mirrorTaskProvider(connection: TaskTransport, providerId: string | undefined, signal: AbortSignal): Promise<TaskProviderMirror> {
  const query = providerId ? `?${new URLSearchParams({ providerId }).toString()}` : "";
  return taskProviderMirrorSchema.parse(await connection.http(`/api/task-providers/mirror${query}`, { signal }));
}

export async function loadProviderTasks(connection: TaskTransport, query: TaskProviderTasksQuery, signal: AbortSignal): Promise<TaskProviderTasks> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== "") params.set(key, String(value));
  }
  const queryString = params.toString();
  return taskProviderTasksSchema.parse(await connection.http(`/api/task-providers/tasks${queryString ? `?${queryString}` : ""}`, { signal }));
}

export async function loadProviderTaskDetail(connection: TaskTransport, providerId: string, id: string, signal: AbortSignal): Promise<TaskProviderTaskDetailResponse> {
  const params = new URLSearchParams({ providerId, id });
  return taskProviderTaskDetailResponseSchema.parse(await connection.http(`/api/task-providers/task?${params.toString()}`, { signal }));
}

export async function loadProviderTaskRun(connection: TaskTransport, providerId: string | undefined, id: string, signal: AbortSignal): Promise<TaskProviderTaskRunResponse> {
  const params = new URLSearchParams({ id });
  if (providerId) params.set("providerId", providerId);
  return taskProviderTaskRunResponseSchema.parse(await connection.http(`/api/task-providers/task/run?${params.toString()}`, { signal }));
}

export async function sendProviderTaskAction(connection: TaskTransport, providerId: string | undefined, id: string, action: TaskProviderAction, signal: AbortSignal): Promise<TaskProviderTaskDetailResponse> {
  const parsed = taskProviderActionSchema.parse(action);
  return taskProviderTaskDetailResponseSchema.parse(await connection.http("/api/task-providers/task/action", {
    method: "POST",
    signal,
    body: JSON.stringify({ ...(providerId ? { providerId } : {}), id, action: parsed }),
  }));
}

export async function uploadProviderTaskAttachment(connection: TaskTransport, providerId: string | undefined, id: string, input: { name: string; mime?: string; data: string }, signal: AbortSignal): Promise<TaskProviderAttachmentUploadResult> {
  return taskProviderAttachmentUploadResultSchema.parse(await connection.http("/api/task-providers/task/attachment", {
    method: "POST",
    signal,
    body: JSON.stringify({ ...(providerId ? { providerId } : {}), id, name: input.name, ...(input.mime ? { mime: input.mime } : {}), data: input.data }),
  }));
}

export async function downloadProviderTaskAttachment(connection: TaskTransport, providerId: string | undefined, id: string, attachmentId: string, signal: AbortSignal): Promise<TaskProviderAttachmentDownload> {
  const params = new URLSearchParams({ id, attachmentId });
  if (providerId) params.set("providerId", providerId);
  return taskProviderAttachmentDownloadSchema.parse(await connection.http(`/api/task-providers/task/attachment?${params.toString()}`, { signal }));
}

export async function deleteProviderTaskAttachment(connection: TaskTransport, providerId: string | undefined, id: string, attachmentId: string, signal: AbortSignal): Promise<void> {
  const params = new URLSearchParams({ id, attachmentId });
  if (providerId) params.set("providerId", providerId);
  taskProviderAttachmentDeleteResultSchema.parse(await connection.http(`/api/task-providers/task/attachment?${params.toString()}`, { method: "DELETE", signal }));
}

export function fileToBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error("read_file_failed"));
    reader.readAsDataURL(file);
  });
}

export function base64ToBlob(data: string, mime = "application/octet-stream"): Blob {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes], { type: mime || "application/octet-stream" });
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

type SearchTerm = { raw: string; compact: string; ascii: boolean; weight: number };
type ScoredTarget = { target: TaskTarget; score: number };

const normalizeText = (value: string) => value.normalize("NFKC").toLowerCase();
const compactText = (value: string) => normalizeText(value).replace(/[\s\u3000_\-·]+/g, "");
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Searchable names for one target. Longer fields (name, slug, aliases) beat
 * notes and slug parts; the local device also answers to the words people use
 * for the machine they are sitting at. */
function searchTerms(target: TaskTarget): SearchTerm[] {
  const values: { raw: string; weight: number }[] = [];
  const add = (raw: string, weight: number) => { const cleaned = raw.trim(); if (cleaned) values.push({ raw: cleaned, weight }); };
  add(target.name, 100);
  add(target.slug, 100);
  for (const alias of target.aliases) add(alias, 96);
  for (const part of target.slug.split(/[-_]+/)) if (part.length >= 3) add(part, 55);
  for (const segment of target.note.split(/[\s，,。.;；、/|]+/)) add(segment, 40);
  if (target.kind === "device" && target.local) for (const word of ["本机", "本地", "localhost", "local"]) add(word, 100);
  const byCompact = new Map<string, SearchTerm>();
  for (const { raw, weight } of values) {
    const compact = compactText(raw);
    if (compact.length < 2) continue;
    const existing = byCompact.get(compact);
    if (!existing || existing.weight < weight) byCompact.set(compact, { raw, compact, ascii: /^[a-z0-9]+$/.test(compact), weight });
  }
  return [...byCompact.values()];
}

function hasBoundaryMatch(textNorm: string, candidate: string): boolean {
  let from = 0;
  while (from <= textNorm.length) {
    const at = textNorm.indexOf(candidate, from);
    if (at < 0) return false;
    const before = at === 0 ? "" : textNorm[at - 1]!;
    const after = textNorm[at + candidate.length] ?? "";
    if (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)) return true;
    from = at + 1;
  }
  return false;
}

function matchesTerm(textNorm: string, textCompact: string, term: SearchTerm): boolean {
  if (term.compact.length < 2) return false;
  if (term.ascii) {
    const raw = term.raw.replace(/\s+/g, " ").trim().toLowerCase();
    if (hasBoundaryMatch(textNorm, raw)) return true;
    const joined = raw.replace(/\s+/g, "");
    if (joined !== raw && hasBoundaryMatch(textNorm, joined)) return true;
    return joined !== term.compact && textCompact.includes(term.compact);
  }
  return textCompact.includes(term.compact);
}

function scoreTarget(target: TaskTarget, textNorm: string, textCompact: string): number {
  let best = 0;
  let hits = 0;
  for (const term of searchTerms(target)) {
    if (!matchesTerm(textNorm, textCompact, term)) continue;
    hits += 1;
    best = Math.max(best, term.weight + Math.min(term.compact.length, 12) * 2);
  }
  if (!hits) return 0;
  return best + Math.min(hits - 1, 3) * 5;
}

type Range = { start: number; end: number };

function mentionRanges(description: string, targets: TaskTarget[]): Range[] {
  const ranges: Range[] = [];
  const seen = new Set<string>();
  for (const target of targets) {
    for (const term of searchTerms(target)) {
      if (term.weight < 90 && !(term.weight >= 55 && term.compact.length >= 5)) continue;
      if (seen.has(`${term.raw}\u0000${term.compact}`)) continue;
      seen.add(`${term.raw}\u0000${term.compact}`);
      const words = term.raw.trim().split(/\s+/).map(escapeRegExp).join("\\s*");
      const pattern = new RegExp(words, "giu");
      for (const match of description.matchAll(pattern)) {
        const start = match.index ?? 0;
        const end = start + match[0].length;
        if (term.ascii) {
          const before = start === 0 ? "" : description[start - 1]!;
          const after = description[end] ?? "";
          if (/[a-z0-9]/i.test(before) || /[a-z0-9]/i.test(after)) continue;
        }
        ranges.push({ start, end });
      }
    }
  }
  if (!ranges.length) return ranges;
  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Range[] = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  return merged;
}

const LEADING_FILLERS = /^(?:请帮我|请你帮我|请帮忙|麻烦帮我|麻烦你|麻烦|帮我|帮忙|请问|请|我想|我要|需要|给我|安排一个任务|安排任务|新建一个任务|新建任务|建一个任务|建个任务|下发一个任务|下发任务|创建任务)[\s,，:：]*/u;
const EDGE_PUNCTUATION = /^[\s，。,.!?！？:：;；、~—-]+|[\s，。,.!?！？:：;；、~—-]+$/gu;

/** The task title is the user's sentence without the target names that the
 * proposer matched, and without the small connectives around them ("在 X 上",
 * "给 Y"). The original sentence still travels as the task body. */
export function taskTitleFromDescription(description: string, targets: TaskTarget[] = []): string {
  const text = description.trim();
  if (!text) return "";
  const ranges = mentionRanges(text, targets);
  const expanded: Range[] = [];
  for (const range of ranges) {
    let start = range.start;
    let end = range.end;
    let before = start - 1;
    while (before >= 0 && /\s/.test(text[before]!)) before -= 1;
    if (before >= 0 && "在给为向对到@＠把".includes(text[before]!)) start = before;
    let after = end;
    while (after < text.length && /\s/.test(text[after]!)) after += 1;
    if (after < text.length && "上里中下的".includes(text[after]!)) end = after + 1;
    const last = expanded[expanded.length - 1];
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else expanded.push({ start, end });
  }
  let title = "";
  let cursor = 0;
  for (const range of expanded) {
    if (range.start > cursor) title += text.slice(cursor, range.start);
    title += " ";
    cursor = range.end;
  }
  if (cursor < text.length) title += text.slice(cursor);
  title = title.replace(/\s+/g, " ").trim();
  for (let guard = 0; guard < 8; guard += 1) {
    const next = title.replace(EDGE_PUNCTUATION, "").replace(LEADING_FILLERS, "");
    if (next === title) break;
    title = next;
  }
  title = title.replace(/\s+([，。,.!?！？:：;；])/g, "$1");
  let previous = "";
  while (previous !== title) { previous = title; title = title.replace(/([\u3000-\u9fff])\s+([\u3000-\u9fff])/g, "$1$2"); }
  title = title.trim();
  if (!title) title = text.replace(/\s+/g, " ").trim();
  return title.slice(0, taskTitleMaxLength).trim();
}

export type TaskDraftProposal = {
  /** Stable for one device/project pair, independent of the typed wording. */
  key: string;
  title: string;
  device?: TaskTarget;
  project?: TaskTarget;
  score: number;
};

export type TaskProposalOptions = {
  /** Extra clarification from the user, used only to match targets. */
  extraText?: string;
  limit?: number;
};

const isCompatible = (device: TaskTarget, project: TaskTarget) => !project.devices.length || project.devices.includes(device.slug);

/** Turns one natural-language request into up to `limit` ranked target
 * proposals. A named device/project outranks a fallback; the local machine is
 * kept as a low-priority default, and devices registered on a matched project
 * are offered as alternatives so the user can pick instead of typing names. */
export function proposeTaskDrafts(catalog: TaskProviderCatalog, description: string, options: TaskProposalOptions = {}): TaskDraftProposal[] {
  const source = description.trim();
  if (!source) return [];
  const limit = Math.max(1, Math.min(options.limit ?? 3, 5));
  const matchText = [source, options.extraText?.trim() ?? ""].filter(Boolean).join("\n");
  const textNorm = normalizeText(matchText);
  const textCompact = compactText(matchText);
  const rankTargets = (targets: TaskTarget[]) => targets
    .map(target => ({ target, score: scoreTarget(target, textNorm, textCompact) }))
    .filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.target.slug.localeCompare(b.target.slug));
  const matchedDevices = rankTargets(catalog.devices);
  const matchedProjects = rankTargets(catalog.projects);
  const titleTargets = [...matchedDevices, ...matchedProjects].map(entry => entry.target);

  if (!matchedDevices.length && !matchedProjects.length) {
    const local = catalog.devices.find(device => device.local);
    if (!local) return [];
    return [{ key: `device:${local.slug}|project:`, title: taskTitleFromDescription(source, titleTargets), device: local, score: 0 }];
  }

  const devices = new Map<string, ScoredTarget>();
  for (const entry of matchedDevices) devices.set(entry.target.slug, entry);
  const local = catalog.devices.find(device => device.local);
  if (local && !devices.has(local.slug)) devices.set(local.slug, { target: local, score: 8 });
  const registeredDevices = new Set(matchedProjects.flatMap(entry => entry.target.devices));
  for (const device of catalog.devices) {
    if (devices.has(device.slug) || !registeredDevices.has(device.slug)) continue;
    devices.set(device.slug, { target: device, score: 12 });
  }

  const explicitDevices = new Set(matchedDevices.map(entry => entry.target.slug));
  const explicitProjects = new Set(matchedProjects.map(entry => entry.target.slug));
  const pairs: { device?: TaskTarget; project?: TaskTarget; score: number }[] = [];
  if (matchedProjects.length) {
    for (const deviceEntry of devices.values()) {
      for (const projectEntry of matchedProjects) {
        const explicitPair = explicitDevices.has(deviceEntry.target.slug) && explicitProjects.has(projectEntry.target.slug);
        if (!explicitPair && !isCompatible(deviceEntry.target, projectEntry.target)) continue;
        pairs.push({ device: deviceEntry.target, project: projectEntry.target, score: deviceEntry.score + projectEntry.score + 10 });
      }
    }
    if (!pairs.length) for (const projectEntry of matchedProjects) pairs.push({ project: projectEntry.target, score: projectEntry.score });
  } else if (devices.size) {
    for (const deviceEntry of devices.values()) pairs.push({ device: deviceEntry.target, score: deviceEntry.score });
  } else {
    pairs.push({ score: 0 });
  }

  pairs.sort((a, b) => b.score - a.score
    || Number(!!b.device?.local) - Number(!!a.device?.local)
    || (a.device?.slug ?? "").localeCompare(b.device?.slug ?? "")
    || (a.project?.slug ?? "").localeCompare(b.project?.slug ?? ""));

  const proposals: TaskDraftProposal[] = [];
  const seen = new Set<string>();
  for (const pair of pairs) {
    const key = `device:${pair.device?.slug ?? ""}|project:${pair.project?.slug ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    proposals.push({
      key,
      title: taskTitleFromDescription(source, titleTargets),
      ...(pair.device ? { device: pair.device } : {}),
      ...(pair.project ? { project: pair.project } : {}),
      score: pair.score,
    });
    if (proposals.length >= limit) break;
  }
  return proposals;
}

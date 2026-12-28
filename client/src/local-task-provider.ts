import { openDB, type IDBPDatabase } from "idb";
import { z } from "zod";
import {
  taskAttachmentMaxBytes, taskDispatchInputSchema, taskProviderActionRequestSchema,
  taskProviderAttachmentDownloadSchema, taskProviderAttachmentQuerySchema, taskProviderAttachmentSchema,
  taskProviderAttachmentUploadResultSchema, taskProviderAttachmentUploadSchema, taskProviderCatalogSchema,
  taskProviderConfigSchema, taskProviderEventSchema, taskProviderPendingSchema, taskProviderRunDetailSchema,
  taskProviderSettingsSchema, taskProviderSettingsUpdateSchema, taskProviderTaskDetailResponseSchema, taskProviderWriteSchema,
  taskProviderTaskDetailSchema, taskProviderTaskQuerySchema, taskProviderTaskRunQuerySchema,
  taskProviderTaskRunResponseSchema, taskProviderTaskSchema, taskProviderTaskStatsSchema,
  taskProviderTasksQuerySchema, taskProviderTasksSchema, taskProviderTranscriptPartSchema,
  taskTranscriptMaxBytes, taskTranscriptMaxParts, type TaskDispatchInput, type TaskDispatchResult,
  type TaskPriority, type TaskProviderAction, type TaskProviderAttachment, type TaskProviderAttachmentQuery,
  type TaskProviderAttachmentUpload, type TaskProviderCatalog, type TaskProviderConfig, type TaskProviderEvent,
  type TaskProviderFormAnswer, type TaskProviderPending, type TaskProviderQuestionField,
  type TaskProviderQuestionOption, type TaskProviderRun, type TaskProviderRunDetail,
  type TaskProviderSettingsState, type TaskProviderSettingsUpdate, type TaskProviderSummary,
  type TaskProviderTask, type TaskProviderTaskDetail, type TaskProviderTaskDetailResponse,
  type TaskProviderTaskRunQuery, type TaskProviderTaskRunResponse, type TaskProviderTaskStats,
  type TaskProviderTasks, type TaskProviderTasksQuery, type TaskProviderTranscriptPart, type TaskTarget,
} from "../../src/client-protocol/task-providers.js";
import { HubHttpError } from "./http-error.js";
import type { TaskTransport } from "./task-transport.js";

/* The Host normally owns the task-board connection. This module is the
 * device-local fallback: it stores one provider configuration on this device,
 * talks directly to the same todolist wire API and keeps bounded response
 * snapshots in IndexedDB so disconnected views can still render. The Host
 * remains the source of truth whenever the user has not configured a local
 * provider. */

const CONFIG_KEY = "tarobird.localTaskProvider.v1";
const RECEIPTS_KEY = "tarobird.localTaskProvider.receipts.v1";
const CACHE_DB = "tarobird-local-task-cache";
const CACHE_STORE = "responses";
const CACHE_LIMIT = 160;
const RECEIPTS_KEPT = 32;
const TASK_EVENT_LIMIT = 120;
const TASK_LIST_LIMIT = 200;
const TASK_LIST_MAX = 500;
const TARGET_TIMEOUT_MS = 8_000;
const SETTINGS_PROBE_TIMEOUT_MS = 4_000;

const memoryStorage = new Map<string, string>();

function readStorage(key: string): string | null {
  try {
    if (typeof localStorage !== "undefined") return localStorage.getItem(key);
  } catch { /* storage can be unavailable in private or embedded contexts */ }
  return memoryStorage.get(key) ?? null;
}

function writeStorage(key: string, value: string | null): void {
  try {
    if (typeof localStorage !== "undefined") {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
      return;
    }
  } catch { /* fall through to the in-memory copy */ }
  if (value === null) memoryStorage.delete(key);
  else memoryStorage.set(key, value);
}

const localConfigSchema = taskProviderConfigSchema.extend({
  token: z.string().max(512),
  /** `device` is an explicit local setup; `host` is an automatic copy of the
   * connected Host's active provider kept for offline use. */
  origin: z.enum(["device", "host"]).optional(),
  hostKey: z.string().max(256).optional(),
}).strict();
type LocalConfig = z.infer<typeof localConfigSchema>;
export type LocalTaskProviderOrigin = "device" | "host";

function readConfig(): LocalConfig | undefined {
  const raw = readStorage(CONFIG_KEY);
  if (!raw) return undefined;
  try {
    const parsed = localConfigSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function normalizeConfig(config: LocalConfig): LocalConfig {
  return { ...config, baseUrl: config.baseUrl.replace(/\/+$/, "") };
}

function providerSummary(config: LocalConfig, reachable: boolean, error?: string): TaskProviderSummary {
  return {
    id: config.id, kind: config.kind, name: config.name, baseUrl: config.baseUrl,
    enabled: config.enabled, tokenSet: !!config.token, defaultPriority: config.defaultPriority,
    reachable, ...(error ? { error } : {}),
  };
}

function revisionOf(config: LocalConfig | undefined): string {
  if (!config) return "local-empty";
  const text = JSON.stringify({ ...config, token: config.token ? "set" : "" });
  let hash = 2166136261;
  for (const character of text) hash = Math.imul(hash ^ character.codePointAt(0)!, 16777619);
  return `local-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

let snapshot = { configured: false, revision: 0 };
const listeners = new Set<() => void>();
let configRevision = 0;

export type LocalTaskProviderSnapshot = {
  configured: boolean;
  revision: number;
  origin?: LocalTaskProviderOrigin;
  hostKey?: string;
};

function recomputeSnapshot(notify: boolean): void {
  const config = readConfig();
  const origin = config ? config.origin ?? "device" : undefined;
  snapshot = {
    configured: !!config && config.enabled,
    revision: configRevision,
    ...(origin ? { origin } : {}),
    ...(config?.hostKey ? { hostKey: config.hostKey } : {}),
  };
  if (notify) for (const listener of [...listeners]) listener();
}

export function getLocalTaskProviderSnapshot(): LocalTaskProviderSnapshot {
  return snapshot;
}

export function subscribeLocalTaskProvider(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", event => {
    if (event.key === CONFIG_KEY || event.key === null) {
      configRevision += 1;
      recomputeSnapshot(true);
    }
  });
}
recomputeSnapshot(false);

let lastProbe: { baseUrl: string; reachable: boolean; error?: string } | undefined;

function updateProbe(config: LocalConfig, reachable: boolean, error?: string): void {
  lastProbe = { baseUrl: config.baseUrl, reachable, ...(error ? { error } : {}) };
}

/* ---- Bounded response cache ------------------------------------------------ */

let cacheDbPromise: Promise<IDBPDatabase | undefined> | undefined;
const memoryCache = new Map<string, { savedAt: number; value: unknown }>();

function cacheDatabase(): Promise<IDBPDatabase | undefined> {
  if (typeof indexedDB === "undefined") return Promise.resolve(undefined);
  cacheDbPromise ??= openDB(CACHE_DB, 1, {
    upgrade(db) { if (!db.objectStoreNames.contains(CACHE_STORE)) db.createObjectStore(CACHE_STORE); },
  }).catch(() => undefined);
  return cacheDbPromise;
}

async function cacheGet<T>(key: string): Promise<T | undefined> {
  const db = await cacheDatabase();
  if (!db) return memoryCache.get(key)?.value as T | undefined;
  try {
    const entry = await db.get(CACHE_STORE, key) as { savedAt: number; value: T } | undefined;
    return entry?.value;
  } catch {
    return memoryCache.get(key)?.value as T | undefined;
  }
}

async function cachePut(key: string, value: unknown): Promise<void> {
  const entry = { savedAt: Date.now(), value };
  const db = await cacheDatabase();
  if (!db) {
    memoryCache.set(key, entry);
    while (memoryCache.size > CACHE_LIMIT) {
      const oldest = [...memoryCache.entries()].sort((a, b) => a[1].savedAt - b[1].savedAt)[0];
      if (!oldest) break;
      memoryCache.delete(oldest[0]);
    }
    return;
  }
  try {
    await db.put(CACHE_STORE, entry, key);
    const keys = await db.getAllKeys(CACHE_STORE);
    if (keys.length > CACHE_LIMIT) {
      const all = await db.getAll(CACHE_STORE) as Array<{ savedAt?: number }>;
      const ordered = keys.map((id, index) => ({ id, savedAt: all[index]?.savedAt ?? 0 }))
        .sort((a, b) => a.savedAt - b.savedAt);
      for (const stale of ordered.slice(0, keys.length - Math.floor(CACHE_LIMIT * 0.75))) await db.delete(CACHE_STORE, stale.id);
    }
  } catch {
    memoryCache.set(key, entry);
  }
}

function cacheKey(config: LocalConfig, suffix: string): string {
  return `v1|${config.baseUrl}|${config.id}|${suffix}`;
}

/* ---- Direct todolist adapter ---------------------------------------------- */

const str = (value: unknown, max: number) => typeof value === "string" ? value.slice(0, max) : "";
const list = (value: unknown) => Array.isArray(value) ? value : [];
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const numberOf = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) ? value : undefined;
const countOf = (value: unknown): number => Math.max(0, Math.round(numberOf(value) ?? 0));
const secondsOf = (value: unknown): number | null => { const n = numberOf(value); return n === undefined ? null : Math.max(0, Math.round(n)); };

function priorityOf(value: unknown, fallback: TaskPriority): TaskPriority {
  if (typeof value === "string") {
    const text = value.trim().toUpperCase();
    if (/^P[0-3]$/.test(text)) return text as TaskPriority;
    if (/^[0-3]$/.test(text)) return `P${text}` as TaskPriority;
  }
  if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 3) return `P${value}` as TaskPriority;
  return fallback;
}

function normalizeRun(meta: unknown): TaskProviderRun | null {
  if (!isRecord(meta)) return null;
  const changedFiles = list(meta.changed_files ?? meta.changedFiles)
    .map(value => str(value, 300).trim()).filter(Boolean).slice(0, 50);
  return {
    status: str(meta.status, 32),
    bot: str(meta.bot, 120),
    startedAt: str(meta.started_at ?? meta.startedAt, 64),
    finishedAt: str(meta.finished_at ?? meta.finishedAt, 64),
    sessionId: str(meta.session_id ?? meta.sessionId, 128),
    mode: str(meta.mode, 32),
    workdir: str(meta.workdir, 1024),
    changedFiles,
    lastLine: str(meta.last_line ?? meta.lastLine, 600),
    elapsedSeconds: secondsOf(meta.elapsed_seconds ?? meta.elapsedSeconds),
    idleSeconds: secondsOf(meta.idle_seconds ?? meta.idleSeconds),
    changedCount: numberOf(meta.changed_count ?? meta.changedCount) === undefined ? changedFiles.length : countOf(meta.changed_count ?? meta.changedCount),
    source: str(meta.source, 32),
  };
}

function normalizeQuestionOptions(value: unknown): TaskProviderQuestionOption[] {
  return list(value).slice(0, 24).flatMap(entry => {
    if (typeof entry === "string") {
      const text = str(entry, 300);
      return text ? [{ label: text, value: text }] : [];
    }
    if (!isRecord(entry)) return [];
    const valueText = str(entry.value ?? entry.label, 300);
    const label = str(entry.label ?? entry.value, 300) || valueText;
    if (!label || !valueText) return [];
    const description = str(entry.description, 500);
    return [{ label, value: valueText, ...(description ? { description } : {}) }];
  });
}

function normalizeQuestionFields(value: unknown): TaskProviderQuestionField[] {
  return list(value).slice(0, 12).flatMap(entry => {
    if (!isRecord(entry)) return [];
    const key = str(entry.key ?? entry.id ?? entry.name, 120).trim();
    if (!key) return [];
    const field: TaskProviderQuestionField = { key };
    const title = str(entry.title, 300);
    const description = str(entry.description, 1000);
    const type = str(entry.type, 40);
    const options = normalizeQuestionOptions(entry.options);
    if (title) field.title = title;
    if (description) field.description = description;
    if (type) field.type = type;
    if (options.length) field.options = options;
    if (entry.custom === true) field.custom = true;
    return [field];
  });
}

function normalizeFormAnswer(value: unknown): TaskProviderFormAnswer | undefined {
  if (!isRecord(value)) return undefined;
  const answer: TaskProviderFormAnswer = {};
  for (const [key, raw] of Object.entries(value).slice(0, 64)) {
    const name = str(key, 120).trim();
    if (!name) continue;
    if (typeof raw === "string") answer[name] = raw.slice(0, 4000);
    else if (Array.isArray(raw)) answer[name] = raw.slice(0, 24).map(entry => str(entry, 4000)).filter(Boolean);
  }
  return Object.keys(answer).length ? answer : undefined;
}

function normalizeTranscriptPart(raw: unknown): TaskProviderTranscriptPart | null {
  if (!isRecord(raw)) return null;
  const t = str(raw.t, 16);
  if (!["user", "text", "reason", "tool", "step", "question", "permission", "error"].includes(t)) return null;
  const part: Record<string, unknown> = { t };
  if (t === "user" || t === "text" || t === "reason") {
    part.text = str(raw.text, t === "user" ? 4000 : 20_000);
    part.done = raw.done === true;
  } else if (t === "tool") {
    part.id = str(raw.id, 120);
    part.name = str(raw.name, 80);
    part.status = str(raw.status, 24);
    const rawInput = raw.input ?? raw.inputText;
    if (isRecord(raw.input)) {
      try {
        const encoded = JSON.stringify(raw.input);
        part.input = encoded.length > 2000 ? { summary: encoded.slice(0, 2000) } : raw.input;
      } catch { /* ignore non-serializable input */ }
    }
    const inputText = str(raw.input_text ?? raw.inputText ?? (typeof rawInput === "string" ? rawInput : ""), 4000);
    if (inputText) part.inputText = inputText;
    part.output = str(raw.output, 4000);
    const error = str(raw.error, 2000);
    if (error) part.error = error;
  } else if (t === "step") {
    part.n = Math.max(0, Math.round(numberOf(raw.n) ?? 0));
  } else if (t === "question") {
    part.id = str(raw.id, 120);
    part.title = str(raw.title, 300);
    part.fields = normalizeQuestionFields(raw.fields);
    part.state = str(raw.state, 16) || "pending";
    const answer = normalizeFormAnswer(raw.answer);
    if (answer) part.answer = answer;
  } else if (t === "permission") {
    part.id = str(raw.id, 120);
    part.action = str(raw.action, 120);
    part.resources = list(raw.resources).slice(0, 12).map(entry => str(entry, 300)).filter(Boolean);
    part.message = str(raw.message, 500);
    part.state = str(raw.state, 16) || "pending";
    const decision = str(raw.decision, 16);
    if (decision) part.decision = decision;
  } else if (t === "error") {
    part.message = str(raw.message, 2000);
  }
  const parsed = taskProviderTranscriptPartSchema.safeParse(part);
  return parsed.success ? parsed.data : null;
}

function normalizeTranscript(value: unknown): TaskProviderTranscriptPart[] {
  const parts = list(value).slice(-taskTranscriptMaxParts)
    .map(normalizeTranscriptPart)
    .filter((part): part is TaskProviderTranscriptPart => !!part)
    .slice(-taskTranscriptMaxParts);
  let bytes = new TextEncoder().encode(JSON.stringify(parts)).length;
  while (bytes > taskTranscriptMaxBytes && parts.length > 1) {
    parts.shift();
    bytes = new TextEncoder().encode(JSON.stringify(parts)).length;
  }
  return parts;
}

function normalizePending(value: unknown): TaskProviderPending | null {
  if (!isRecord(value)) return null;
  const kind = str(value.kind, 20);
  if (kind === "form") {
    const parsed = taskProviderPendingSchema.safeParse({
      kind, id: str(value.id, 120), title: str(value.title, 300), fields: normalizeQuestionFields(value.fields),
    });
    return parsed.success ? parsed.data : null;
  }
  if (kind === "permission") {
    const parsed = taskProviderPendingSchema.safeParse({
      kind, id: str(value.id, 120), action: str(value.action, 120),
      resources: list(value.resources).slice(0, 12).map(entry => str(entry, 300)).filter(Boolean),
      message: str(value.message, 500),
    });
    return parsed.success ? parsed.data : null;
  }
  return null;
}

function normalizeRunDetail(payload: unknown): TaskProviderRunDetail | null {
  if (!isRecord(payload) || !isRecord(payload.run)) return null;
  const run = payload.run;
  const base = normalizeRun({ ...run, idle_seconds: payload.idle_seconds ?? run.idle_seconds, source: payload.source ?? run.source });
  if (!base) return null;
  const pending = normalizePending(run.pending ?? payload.pending);
  const waitingInput = payload.waiting_input === true || run.waiting_input === true || run.waitingInput === true || !!pending;
  return taskProviderRunDetailSchema.parse({
    ...base,
    alive: payload.alive === true,
    waitingInput,
    tail: str(payload.tail ?? run.tail, 12_000),
    transcript: normalizeTranscript(run.transcript ?? payload.transcript),
    pending,
  });
}

function normalizeTask(row: unknown, runs: Record<string, unknown>, fallbackPriority: TaskPriority): TaskProviderTask | null {
  if (!isRecord(row)) return null;
  const id = str(row.id, 64);
  if (!id) return null;
  return {
    id,
    title: str(row.title, 300),
    status: str(row.status, 32) || "todo",
    priority: priorityOf(row.priorityLabel ?? row.priority, fallbackPriority),
    device: str(row.device ?? row.device_slug, 120),
    project: str(row.project ?? row.project_slug, 120),
    runDevice: str(row.run_device, 120),
    bot: str(row.bot ?? row.bot_name, 120),
    owner: str(row.owner, 120),
    finishedBy: str(row.finished_by, 120),
    createdBy: str(row.created_by ?? row.createdBy, 120),
    hidden: row.hidden === true || row.hidden === 1,
    attempts: countOf(row.attempts),
    dueAt: str(row.due_at, 64),
    estMinutes: countOf(row.est_minutes ?? row.estMinutes),
    cycle: str(row.cycle, 32) || "once",
    cycleInterval: countOf(row.cycle_interval ?? row.cycleInterval),
    createdAt: str(row.created_at, 64),
    updatedAt: str(row.updated_at, 64),
    claimedAt: str(row.claimed_at, 64),
    tags: list(row.tags).map(value => str(value, 120).trim()).filter(Boolean).slice(0, 64),
    run: normalizeRun(runs[id]),
  };
}

function normalizeAttachment(raw: unknown, fallbackTaskId = ""): TaskProviderAttachment | null {
  if (!isRecord(raw)) return null;
  const id = typeof raw.id === "number" && Number.isFinite(raw.id) ? String(Math.round(raw.id)) : str(raw.id, 64).trim();
  if (!id) return null;
  return taskProviderAttachmentSchema.parse({
    id,
    taskId: str(raw.task_id ?? raw.taskId, 64) || fallbackTaskId,
    name: str(raw.name, 300) || `attachment-${id}`,
    mime: str(raw.mime, 120),
    size: countOf(raw.size),
    createdAt: str(raw.created_at ?? raw.createdAt, 64),
    createdBy: str(raw.created_by ?? raw.createdBy, 120),
  });
}

function normalizeStats(raw: unknown, tasks: readonly TaskProviderTask[]): TaskProviderTaskStats {
  const source = isRecord(raw) ? raw : {};
  const byStatusSource = isRecord(source.by_status) ? source.by_status : isRecord(source.byStatus) ? source.byStatus : {};
  const byStatus: Record<string, number> = {};
  for (const [key, value] of Object.entries(byStatusSource)) {
    if (key) byStatus[key.slice(0, 32)] = countOf(value);
  }
  return taskProviderTaskStatsSchema.parse({
    total: numberOf(source.total) === undefined ? tasks.length : countOf(source.total),
    byStatus,
    hidden: countOf(source.hidden),
    overdue: countOf(source.overdue),
    bots: countOf(source.bots),
  });
}

function normalizeEvent(row: unknown): TaskProviderEvent | null {
  if (!isRecord(row)) return null;
  const action = str(row.action, 64);
  if (!action) return null;
  return taskProviderEventSchema.parse({
    actor: str(row.actor, 120),
    action,
    detail: str(row.detail, 4000),
    at: str(row.at, 64),
  });
}

const aliasList = (value: unknown): string[] => (typeof value === "string" ? value.split(",") : list(value))
  .map(entry => str(entry, 120).trim()).filter(Boolean).slice(0, 24);
const isLocalRow = (row: Record<string, unknown>) => row.local === 1 || row.local === true;

function endpoint(config: LocalConfig, route: string): string {
  return `${config.baseUrl.replace(/\/+$/, "")}${route}`;
}

function requestHeaders(config: LocalConfig, body: unknown): Record<string, string> {
  const token = config.token.trim();
  return {
    Accept: "application/json",
    ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

function isCallerAbort(error: unknown, signal?: AbortSignal | null): boolean {
  return error instanceof DOMException && error.name === "AbortError" && !!signal?.aborted;
}

async function directJson(config: LocalConfig, route: string, init: {
  method: string; body?: unknown; signal?: AbortSignal | null; notFound?: boolean;
}): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(endpoint(config, route), {
      method: init.method,
      headers: requestHeaders(config, init.body),
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: init.signal ?? undefined,
    });
  } catch (error) {
    if (isCallerAbort(error, init.signal)) throw error;
    const timeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    const code = timeout ? "task_provider_timeout" : "task_provider_unreachable";
    updateProbe(config, false, code);
    throw new HubHttpError(502, code);
  }
  const text = await response.text().catch(() => "");
  let payload: unknown;
  try { payload = text ? JSON.parse(text) : null; } catch { payload = undefined; }
  if (response.status === 401 || response.status === 403) {
    updateProbe(config, false, "task_provider_unauthorized");
    throw new HubHttpError(401, "task_provider_unauthorized");
  }
  if (response.status === 404 && init.notFound) {
    updateProbe(config, false, "task_provider_not_found");
    throw new HubHttpError(404, "task_provider_not_found");
  }
  if (!response.ok) {
    const reason = isRecord(payload) && typeof payload.error === "string" ? str(payload.error, 160) : `HTTP ${response.status}`;
    updateProbe(config, false, "task_provider_rejected");
    const rejected = new HubHttpError(502, "task_provider_rejected");
    rejected.message = `task_provider_rejected: ${reason}`;
    throw rejected;
  }
  updateProbe(config, true);
  if (text && payload === undefined) {
    updateProbe(config, false, "task_provider_response_invalid");
    throw new HubHttpError(502, "task_provider_response_invalid");
  }
  return payload;
}

async function directRaw(config: LocalConfig, route: string, signal?: AbortSignal | null): Promise<{ data: Uint8Array; name: string; mime: string }> {
  let response: Response;
  try {
    response = await fetch(endpoint(config, route), {
      method: "GET",
      headers: { Accept: "*/*", ...(config.token.trim() ? { Authorization: `Bearer ${config.token.trim()}` } : {}) },
      signal: signal ?? undefined,
    });
  } catch (error) {
    if (isCallerAbort(error, signal)) throw error;
    const timeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    const code = timeout ? "task_provider_timeout" : "task_provider_unreachable";
    updateProbe(config, false, code);
    throw new HubHttpError(502, code);
  }
  if (response.status === 401 || response.status === 403) {
    updateProbe(config, false, "task_provider_unauthorized");
    throw new HubHttpError(401, "task_provider_unauthorized");
  }
  if (response.status === 404) {
    updateProbe(config, false, "task_provider_not_found");
    throw new HubHttpError(404, "task_provider_not_found");
  }
  if (!response.ok) {
    let reason = `HTTP ${response.status}`;
    try {
      const text = await response.text();
      const payload = text ? JSON.parse(text) : null;
      if (isRecord(payload) && typeof payload.error === "string") reason = str(payload.error, 160);
    } catch { /* keep the generic status reason */ }
    updateProbe(config, false, "task_provider_rejected");
    const rejected = new HubHttpError(502, "task_provider_rejected");
    rejected.message = `task_provider_rejected: ${reason}`;
    throw rejected;
  }
  updateProbe(config, true);
  const disposition = response.headers.get("content-disposition") ?? "";
  const star = /filename\*=UTF-8''([^;\s]+)/i.exec(disposition);
  const plain = /filename="?([^";\r\n]+)"?/i.exec(disposition);
  let name = "";
  if (star?.[1]) { try { name = decodeURIComponent(star[1]); } catch { /* ignore malformed header */ } }
  else if (plain?.[1]) { try { name = decodeURIComponent(plain[1]); } catch { name = plain[1]; } }
  const mime = (response.headers.get("content-type") ?? "").split(";", 1)[0]!.trim();
  return { data: new Uint8Array(await response.arrayBuffer()), name, mime };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  if (typeof btoa === "function") return btoa(binary);
  const NodeBuffer = (globalThis as { Buffer?: { from(input: Uint8Array): { toString(encoding: string): string } } }).Buffer;
  if (NodeBuffer) return NodeBuffer.from(bytes).toString("base64");
  throw new Error("base64_unavailable");
}

function isNetworkFallback(error: unknown): boolean {
  return error instanceof HubHttpError && (error.code === "task_provider_unreachable" || error.code === "task_provider_timeout");
}

async function cachedRead<T>(config: LocalConfig, cacheSuffix: string, read: () => Promise<T>): Promise<T> {
  try {
    const result = await read();
    await cachePut(cacheKey(config, cacheSuffix), result);
    return result;
  } catch (error) {
    if (isNetworkFallback(error)) {
      const cached = await cacheGet<T>(cacheKey(config, cacheSuffix));
      if (cached !== undefined) return cached;
    }
    throw error;
  }
}

async function fetchTargets(config: LocalConfig, signal?: AbortSignal | null): Promise<{ devices: TaskTarget[]; projects: TaskTarget[] }> {
  const [rawDevices, rawProjects] = await Promise.all([
    directJson(config, "/api/devices", { method: "GET", signal }),
    directJson(config, "/api/projects", { method: "GET", signal }),
  ]);
  const devices = list(Array.isArray(rawDevices) ? rawDevices : (rawDevices as { devices?: unknown })?.devices).flatMap((entry): TaskTarget[] => {
    if (!entry || typeof entry !== "object") return [];
    const row = entry as Record<string, unknown>, slug = str(row.slug, 120);
    if (!slug) return [];
    return [{ kind: "device", slug, name: str(row.name, 200) || slug, aliases: aliasList(row.aliases), note: str(row.note, 400), devices: [], local: isLocalRow(row) }];
  });
  const projects = list(Array.isArray(rawProjects) ? rawProjects : (rawProjects as { projects?: unknown })?.projects).flatMap((entry): TaskTarget[] => {
    if (!entry || typeof entry !== "object") return [];
    const row = entry as Record<string, unknown>, slug = str(row.slug, 120);
    if (!slug) return [];
    return [{ kind: "project", slug, name: str(row.name, 200) || slug, aliases: aliasList(row.aliases), note: str(row.note, 400), devices: list(row.devices).map(value => str(value, 120)).filter(Boolean).slice(0, 64) }];
  });
  return { devices, projects };
}

async function fetchTaskList(config: LocalConfig, query: TaskProviderTasksQuery, signal?: AbortSignal | null): Promise<{ tasks: TaskProviderTask[]; stats: TaskProviderTaskStats }> {
  const params = new URLSearchParams();
  params.set("limit", String(Math.max(1, Math.min(query.limit ?? TASK_LIST_LIMIT, TASK_LIST_MAX))));
  if (query.status) params.set("status", query.status);
  if (query.hidden === "all") params.set("hidden", "all");
  if (query.q) params.set("q", query.q);
  if (query.device) params.set("device", query.device);
  if (query.project) params.set("project", query.project);
  const payload = await directJson(config, `/api/tasks?${params.toString()}`, { method: "GET", signal });
  const root = isRecord(payload) ? payload : {};
  const runs = isRecord(root.runs) ? root.runs : {};
  const tasks = list(root.tasks)
    .map(entry => normalizeTask(entry, runs, config.defaultPriority))
    .filter((task): task is TaskProviderTask => !!task)
    .map(task => taskProviderTaskSchema.parse(task));
  return { tasks, stats: normalizeStats(root.stats, tasks) };
}

async function fetchTaskDetail(config: LocalConfig, id: string, signal?: AbortSignal | null): Promise<TaskProviderTaskDetailResponse> {
  const raw = await directJson(config, `/api/tasks/${encodeURIComponent(id)}?events_limit=${TASK_EVENT_LIMIT}`, { method: "GET", signal, notFound: true });
  if (!isRecord(raw)) throw new HubHttpError(502, "task_provider_response_invalid");
  const base = normalizeTask(raw, {}, config.defaultPriority);
  if (!base) throw new HubHttpError(502, "task_provider_response_invalid");
  const events = list(raw.events)
    .map(entry => normalizeEvent(entry))
    .filter((event): event is TaskProviderEvent => !!event);
  let run: TaskProviderRunDetail | null = null;
  if (base.status === "doing") {
    try {
      run = normalizeRunDetail(await directJson(config, `/api/tasks/${encodeURIComponent(id)}/run`, { method: "GET", signal, notFound: true }));
    } catch {
      // The board may not expose the run tail yet; the timeline still loads.
    }
  }
  const task = taskProviderTaskDetailSchema.parse({
    ...base,
    body: str(raw.body, 20_000),
    result: str(raw.result, 20_000),
    eventsTotal: numberOf(raw.events_total) === undefined ? events.length : countOf(raw.events_total),
    eventsTruncated: raw.events_truncated === true,
    attachments: list(raw.attachments)
      .map(entry => normalizeAttachment(entry, base.id))
      .filter((attachment): attachment is TaskProviderAttachment => !!attachment)
      .slice(0, 200),
    run,
  });
  return taskProviderTaskDetailResponseSchema.parse({
    providerId: config.id, providerName: config.name, task, events, fetchedAt: Date.now(),
  });
}

async function applyTaskAction(config: LocalConfig, id: string, action: TaskProviderAction, signal?: AbortSignal | null): Promise<void> {
  const route = `/api/tasks/${encodeURIComponent(id)}`;
  const post = (suffix: string, body: unknown) => directJson(config, `${route}${suffix}`, { method: "POST", body, signal, notFound: true });
  switch (action.type) {
    case "answer": await post("/answer", { text: action.text }); break;
    case "comment": await post("/comment", { text: action.text }); break;
    case "transition": await post(`/${action.action}`, action.note ? { note: action.note } : {}); break;
    case "interact": await post("/interact", { kind: action.kind, payload: action.payload }); break;
    case "stop": await post("/stop", { mode: action.mode }); break;
    case "claim": await post("/claim", { ...(action.bot ? { bot: action.bot } : {}), actor: action.bot || "tarobird" }); break;
    case "update": {
      const patch = action.patch;
      const body: Record<string, unknown> = {};
      if (patch.title !== undefined) body.title = patch.title;
      if (patch.body !== undefined) body.body = patch.body;
      if (patch.priority !== undefined) body.priority = patch.priority;
      if (patch.due !== undefined) body.due_at = patch.due;
      if (patch.estMinutes !== undefined) body.est_minutes = patch.estMinutes;
      if (patch.cycle !== undefined) body.cycle = patch.cycle;
      if (patch.cycleInterval !== undefined) body.cycle_interval = patch.cycleInterval;
      if (patch.device !== undefined) body.device = patch.device;
      if (patch.project !== undefined) body.project = patch.project;
      if (patch.tags !== undefined) body.tags = patch.tags;
      if (patch.bot !== undefined) body.bot = patch.bot;
      if (patch.hidden !== undefined) body.hidden = patch.hidden;
      if (patch.result !== undefined) body.result = patch.result;
      await directJson(config, route, { method: "PATCH", body, signal, notFound: true });
      break;
    }
  }
}

/* ---- Device-local receipts ------------------------------------------------- */

type Receipt = { requestId: string; digest: string; result: TaskDispatchResult };

function readReceipts(): Receipt[] {
  const raw = readStorage(RECEIPTS_KEY);
  if (!raw) return [];
  try {
    const parsed = z.array(z.object({
      requestId: z.string(), digest: z.string(), result: taskDispatchInputSafeResultSchema,
    })).safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

const taskDispatchResultSchema = z.object({
  providerId: z.string(), taskId: z.string(), title: z.string(),
  device: z.string().nullable(), project: z.string().nullable(), url: z.string().nullable(),
  duplicate: z.boolean().default(false),
});
const taskDispatchInputSafeResultSchema = taskDispatchResultSchema;

function writeReceipts(receipts: Receipt[]): void {
  writeStorage(RECEIPTS_KEY, JSON.stringify(receipts.slice(-RECEIPTS_KEPT)));
}

/* ---- Settings and route dispatch ------------------------------------------ */

async function settingsState(probe: boolean): Promise<TaskProviderSettingsState> {
  const config = readConfig();
  if (!config) return taskProviderSettingsSchema.parse({ revision: "local-empty", providers: [] });
  const summary = providerSummary(config, false);
  if (probe && config.enabled && typeof fetch === "function") {
    try {
      await fetchTargets(config, AbortSignal.timeout(SETTINGS_PROBE_TIMEOUT_MS));
      summary.reachable = true;
      updateProbe(config, true);
    } catch (error) {
      const code = error instanceof HubHttpError ? error.code : "task_provider_unreachable";
      summary.reachable = false;
      summary.error = code;
      updateProbe(config, false, code);
    }
  } else {
    const probe = lastProbe;
    if (probe?.baseUrl === config.baseUrl) {
      summary.reachable = probe.reachable;
      if (probe.error) summary.error = probe.error;
    }
  }
  return taskProviderSettingsSchema.parse({ revision: revisionOf(config), providers: [summary] });
}

async function updateSettings(raw: unknown, origin: LocalTaskProviderOrigin = "device", hostKey?: string): Promise<TaskProviderSettingsState> {
  const command = taskProviderSettingsUpdateSchema.parse(raw) as TaskProviderSettingsUpdate;
  if (command.providers.length > 1) throw new HubHttpError(400, "invalid_query");
  const existing = readConfig();
  const provider = command.providers[0];
  if (!provider) {
    writeStorage(CONFIG_KEY, null);
    writeStorage(RECEIPTS_KEY, null);
    lastProbe = undefined;
    configRevision += 1;
    recomputeSnapshot(true);
    return settingsState(false);
  }
  const config = normalizeConfig({
    id: provider.id, kind: provider.kind, name: provider.name, baseUrl: provider.baseUrl,
    token: provider.token ?? (existing?.id === provider.id ? existing.token : ""),
    enabled: provider.enabled, defaultPriority: provider.defaultPriority,
    origin,
    ...(origin === "host" && hostKey ? { hostKey } : {}),
  });
  writeStorage(CONFIG_KEY, JSON.stringify(config));
  lastProbe = undefined;
  configRevision += 1;
  recomputeSnapshot(true);
  return settingsState(true);
}

/** Explicitly save a Host-provided provider record (including its token) on
 * this device for Host-independent use. Normal Host settings never include
 * tokens; this path records the device as the explicit owner of the copy so
 * automatic Host sync never overwrites it. */
export async function saveLocalTaskProviderFromHost(raw: unknown): Promise<TaskProviderSettingsState> {
  const provider = taskProviderWriteSchema.parse(raw);
  return updateSettings({ requestId: `mirror-${Date.now().toString(36)}`, providers: [provider] }, "device");
}

/** Keep a connected owner Host's active provider available for offline use.
 * Explicit device-local settings are never overwritten; an automatic copy is
 * updated only when the provider content actually changes. */
export async function saveLocalTaskProviderAutoFromHost(hostKey: string, raw: unknown): Promise<boolean> {
  if (!hostKey) return false;
  const provider = taskProviderWriteSchema.parse(raw);
  const existing = readConfig();
  if (existing && (existing.origin ?? "device") !== "host") return false;
  const config = normalizeConfig({
    id: provider.id, kind: provider.kind, name: provider.name, baseUrl: provider.baseUrl,
    token: provider.token ?? existing?.token ?? "",
    enabled: provider.enabled, defaultPriority: provider.defaultPriority,
    origin: "host", hostKey,
  });
  if (existing
    && existing.id === config.id && existing.kind === config.kind && existing.name === config.name
    && existing.baseUrl === config.baseUrl && existing.token === config.token
    && existing.enabled === config.enabled && existing.defaultPriority === config.defaultPriority
    && existing.origin === "host" && existing.hostKey === config.hostKey) return false;
  writeStorage(CONFIG_KEY, JSON.stringify(config));
  lastProbe = undefined;
  configRevision += 1;
  recomputeSnapshot(true);
  return true;
}

function configuredProviderForRequest(): LocalConfig | undefined {
  const config = readConfig();
  return config && config.enabled ? config : undefined;
}

export async function localTaskRequest<T = unknown>(route: string, init: RequestInit = {}): Promise<T> {
  const method = (init.method ?? "GET").toUpperCase();
  const url = new URL(route, "https://local-task-provider.invalid");
  const path = url.pathname;
  const params = url.searchParams;
  const signal = init.signal;
  let body: unknown;
  if (typeof init.body === "string" && init.body.length) {
    try { body = JSON.parse(init.body); }
    catch { throw new HubHttpError(400, "invalid_query"); }
  } else if (init.body !== undefined && init.body !== null && typeof init.body !== "string") {
    body = init.body;
  }

  if (path === "/api/task-providers/settings") {
    if (method === "GET") return await settingsState(true) as T;
    if (method === "PUT") return await updateSettings(body) as T;
    throw new HubHttpError(405, "invalid_query");
  }

  const config = configuredProviderForRequest();
  if (!config) {
    if (path === "/api/task-providers" && method === "GET") {
      return taskProviderCatalogSchema.parse({
        providers: [], devices: [], projects: [], targetProviderId: null, fetchedAt: Date.now(),
      }) as T;
    }
    throw new HubHttpError(404, "task_provider_not_found");
  }

  if (path === "/api/task-providers" && method === "GET") {
    try {
      const targets = await fetchTargets(config, signal ?? AbortSignal.timeout(TARGET_TIMEOUT_MS));
      const result = taskProviderCatalogSchema.parse({
        providers: [providerSummary(config, true)], devices: targets.devices, projects: targets.projects,
        targetProviderId: config.id, fetchedAt: Date.now(),
      });
      await cachePut(cacheKey(config, "catalog"), result);
      return result as T;
    } catch (error) {
      if (isNetworkFallback(error)) {
        const cached = await cacheGet<TaskProviderCatalog>(cacheKey(config, "catalog"));
        if (cached) return { ...cached, providers: cached.providers.map(provider => ({ ...provider, reachable: false })) } as T;
      }
      throw error;
    }
  }

  if (path === "/api/task-providers/dispatch" && method === "POST") {
    const input = taskDispatchInputSchema.parse(body) as TaskDispatchInput;
    if (input.providerId !== config.id) throw new HubHttpError(404, "task_provider_not_found");
    const digest = JSON.stringify(input);
    const receipts = readReceipts();
    const receipt = receipts.find(entry => entry.requestId === input.requestId);
    if (receipt) {
      if (receipt.digest !== digest) throw new HubHttpError(409, "task_request_conflict");
      return { ...receipt.result, duplicate: true } as T;
    }
    const payload = await directJson(config, "/api/tasks", {
      method: "POST",
      signal: signal ?? AbortSignal.timeout(15_000),
      body: {
        title: input.title,
        body: input.body ?? "",
        priority: input.priority ?? config.defaultPriority,
        ...(input.due ? { due_at: input.due } : {}),
        ...(input.device ? { device: input.device } : {}),
        ...(input.project ? { project: input.project } : {}),
        ...(input.bot ? { bot: input.bot } : {}),
        client_request_id: input.requestId,
      },
    });
    if (!isRecord(payload)) throw new HubHttpError(502, "task_dispatch_failed");
    const taskId = str(payload.id, 64);
    if (!taskId) throw new HubHttpError(502, "task_dispatch_failed");
    const urlValue = str(payload.url, 512) || null;
    const result: TaskDispatchResult = {
      providerId: config.id, taskId, title: input.title,
      device: input.device ?? null, project: input.project ?? null, url: urlValue, duplicate: false,
    };
    writeReceipts([...receipts, { requestId: input.requestId, digest, result }]);
    return result as T;
  }

  if (path === "/api/task-providers/tasks" && method === "GET") {
    const query = taskProviderTasksQuerySchema.parse({
      providerId: params.get("providerId") || undefined,
      status: params.get("status") || undefined,
      hidden: params.get("hidden") || undefined,
      q: params.get("q") || undefined,
      device: params.get("device") || undefined,
      project: params.get("project") || undefined,
      limit: params.get("limit") ? Number(params.get("limit")) : undefined,
    }) as TaskProviderTasksQuery;
    if (query.providerId && query.providerId !== config.id) throw new HubHttpError(404, "task_provider_not_found");
    const sortedParams = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join("&");
    const response = await cachedRead(config, `tasks?${sortedParams}`, async () => {
      const listResult = await fetchTaskList(config, query, signal);
      return taskProviderTasksSchema.parse({
        providerId: config.id, providerName: config.name,
        tasks: listResult.tasks, stats: listResult.stats, fetchedAt: Date.now(),
      });
    });
    return response as T;
  }

  if (path === "/api/task-providers/task" && method === "GET") {
    const query = taskProviderTaskQuerySchema.parse({
      providerId: params.get("providerId") || config.id,
      id: params.get("id") ?? "",
    });
    if (query.providerId !== config.id) throw new HubHttpError(404, "task_provider_not_found");
    return await cachedRead(config, `detail?${new URLSearchParams({ providerId: config.id, id: query.id }).toString()}`, () => fetchTaskDetail(config, query.id, signal)) as T;
  }

  if (path === "/api/task-providers/task/run" && method === "GET") {
    const query = taskProviderTaskRunQuerySchema.parse({
      providerId: params.get("providerId") || undefined,
      id: params.get("id") ?? "",
    }) as TaskProviderTaskRunQuery;
    if (query.providerId && query.providerId !== config.id) throw new HubHttpError(404, "task_provider_not_found");
    const providerId = query.providerId ?? config.id;
    const response = await cachedRead(config, `run?${new URLSearchParams({ providerId, id: query.id }).toString()}`, async () => {
      const payload = await directJson(config, `/api/tasks/${encodeURIComponent(query.id)}/run`, { method: "GET", signal, notFound: true });
      return taskProviderTaskRunResponseSchema.parse({
        providerId: config.id, providerName: config.name, taskId: query.id,
        run: normalizeRunDetail(payload), fetchedAt: Date.now(),
      });
    });
    return response as T;
  }

  if (path === "/api/task-providers/task/action" && method === "POST") {
    const request = taskProviderActionRequestSchema.parse(body);
    if (request.providerId && request.providerId !== config.id) throw new HubHttpError(404, "task_provider_not_found");
    await applyTaskAction(config, request.id, request.action, signal ?? AbortSignal.timeout(12_000));
    const response = await fetchTaskDetail(config, request.id, signal ?? AbortSignal.timeout(12_000));
    await cachePut(cacheKey(config, `detail?${new URLSearchParams({ providerId: config.id, id: request.id }).toString()}`), response);
    return response as T;
  }

  if (path === "/api/task-providers/task/attachment") {
    if (method === "GET") {
      const query = taskProviderAttachmentQuerySchema.parse({
        providerId: params.get("providerId") || undefined,
        id: params.get("id") ?? "",
        attachmentId: params.get("attachmentId") ?? "",
      }) as TaskProviderAttachmentQuery;
      if (query.providerId && query.providerId !== config.id) throw new HubHttpError(404, "task_provider_not_found");
      const fetched = await directRaw(config, `/api/tasks/${encodeURIComponent(query.id)}/attachments/${encodeURIComponent(query.attachmentId)}`, signal ?? AbortSignal.timeout(60_000));
      if (fetched.data.length > taskAttachmentMaxBytes) throw new HubHttpError(502, "task_provider_response_invalid");
      return taskProviderAttachmentDownloadSchema.parse({
        providerId: config.id, taskId: query.id, attachmentId: query.attachmentId,
        name: fetched.name, mime: fetched.mime || "application/octet-stream",
        size: fetched.data.length, data: bytesToBase64(fetched.data),
      }) as T;
    }
    if (method === "POST") {
      const input = taskProviderAttachmentUploadSchema.parse(body) as TaskProviderAttachmentUpload;
      if (input.providerId && input.providerId !== config.id) throw new HubHttpError(404, "task_provider_not_found");
      const payload = await directJson(config, `/api/tasks/${encodeURIComponent(input.id)}/attachments`, {
        method: "POST", signal: signal ?? AbortSignal.timeout(60_000), notFound: true,
        body: { name: input.name, type: input.mime ?? "", data: input.data, actor: "tarobird" },
      });
      const attachment = normalizeAttachment(payload, input.id);
      if (!attachment) throw new HubHttpError(502, "task_provider_response_invalid");
      return taskProviderAttachmentUploadResultSchema.parse({ providerId: config.id, taskId: input.id, attachment }) as T;
    }
    if (method === "DELETE") {
      const query = taskProviderAttachmentQuerySchema.parse({
        providerId: params.get("providerId") || undefined,
        id: params.get("id") ?? "",
        attachmentId: params.get("attachmentId") ?? "",
      }) as TaskProviderAttachmentQuery;
      if (query.providerId && query.providerId !== config.id) throw new HubHttpError(404, "task_provider_not_found");
      await directJson(config, `/api/tasks/${encodeURIComponent(query.id)}/attachments/${encodeURIComponent(query.attachmentId)}`, {
        method: "DELETE", signal: signal ?? AbortSignal.timeout(60_000), notFound: true,
      });
      return { ok: true } as T;
    }
    throw new HubHttpError(405, "invalid_query");
  }

  throw new HubHttpError(404, "invalid_query");
}

/** A HubConnection-compatible facade used by the existing task views. It stays
 * usable while the Host is offline or absent; individual requests report
 * task_provider_unreachable when the configured board itself cannot be read. */
export const localTaskProviderConnection: TaskTransport = {
  state: { status: "online" },
  subscribe(listener) { return subscribeLocalTaskProvider(listener); },
  http<T = unknown>(route: string, init?: RequestInit): Promise<T> { return localTaskRequest<T>(route, init); },
};

/** Clear device-local provider state in unit tests. Not called by the App. */
export async function resetLocalTaskProviderForTests(): Promise<void> {
  writeStorage(CONFIG_KEY, null);
  writeStorage(RECEIPTS_KEY, null);
  memoryStorage.clear();
  memoryCache.clear();
  lastProbe = undefined;
  configRevision = 0;
  recomputeSnapshot(true);
  const db = await cacheDatabase();
  if (db) {
    try { await db.clear(CACHE_STORE); } catch { /* ignore */ }
  }
}

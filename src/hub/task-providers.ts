import { createHash, randomUUID } from "node:crypto";
import { open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  TASK_PROVIDER_MAX, taskAttachmentMaxBytes, taskDispatchInputSchema, taskProviderActionRequestSchema, taskProviderAttachmentDownloadSchema,
  taskProviderAttachmentQuerySchema, taskProviderAttachmentSchema, taskProviderAttachmentUploadResultSchema,
  taskProviderAttachmentUploadSchema, taskProviderEventSchema, taskProviderPendingSchema, taskProviderRunDetailSchema,
  taskProviderSettingsUpdateSchema, taskProviderTaskDetailResponseSchema, taskProviderTaskDetailSchema,
  taskProviderMirrorSchema, taskProviderTaskQuerySchema, taskProviderTaskRunQuerySchema, taskProviderTaskRunResponseSchema,
  taskProviderTaskSchema, taskProviderTaskStatsSchema, taskProviderTasksQuerySchema,
  taskProviderTasksSchema, taskProviderTranscriptPartSchema, taskTranscriptMaxBytes, taskTranscriptMaxParts,
  type TaskDispatchInput, type TaskDispatchResult, type TaskProviderAction, type TaskProviderAttachment,
  type TaskProviderAttachmentDownload, type TaskProviderAttachmentQuery, type TaskProviderAttachmentUpload,
  type TaskProviderAttachmentUploadResult, type TaskProviderCatalog,
  type TaskProviderConfig, type TaskProviderEvent, type TaskProviderFormAnswer, type TaskProviderMirror, type TaskProviderPending,
  type TaskProviderQuestionField, type TaskProviderQuestionOption, type TaskProviderRun,
  type TaskProviderRunDetail, type TaskProviderSettingsUpdate, type TaskProviderSummary, type TaskProviderTask,
  type TaskProviderTaskDetail, type TaskProviderTaskDetailResponse, type TaskProviderTaskQuery,
  type TaskProviderTaskRunQuery, type TaskProviderTaskRunResponse, type TaskProviderTaskStats,
  type TaskProviderTasks, type TaskProviderTasksQuery, type TaskProviderTranscriptPart, type TaskPriority,
  type TaskTarget,
} from "../client-protocol/task-providers.js";
import { withFileMutex } from "../state/file-mutex.js";
import { HubError } from "./store.js";

const FILE_NAME = "task-providers.json";
const TARGET_CACHE_MS = 30_000;
const FETCH_TIMEOUT_MS = 8_000;
const TASKS_TIMEOUT_MS = 12_000;
const ATTACHMENT_TIMEOUT_MS = 60_000;
const TASK_EVENT_LIMIT = 120;
const TASK_LIST_LIMIT = 200;
const TASK_LIST_MAX = 500;
const RECEIPTS_KEPT = 32;

const storedSchema = z.object({
  format: z.literal(1),
  providers: z.array(z.object({
    id: z.string(), kind: z.literal("todolist"), name: z.string(), baseUrl: z.string(),
    token: z.string(), enabled: z.boolean(), defaultPriority: z.enum(["P0", "P1", "P2", "P3"]),
  }).strict()).max(TASK_PROVIDER_MAX),
  receipts: z.array(z.object({ requestId: z.string(), digest: z.string(), result: z.unknown() })).max(RECEIPTS_KEPT),
}).strict();
type StoredProvider = z.infer<typeof storedSchema>["providers"][number];
type Stored = z.infer<typeof storedSchema>;

const empty = (): Stored => ({ format: 1, providers: [], receipts: [] });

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
      } catch { /* Ignore non-serializable input. */ }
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

/** Alias cells come from trackers that store them as one CSV string (`todo` does)
 * or as a real array. Accept both, so a device's spoken names stay searchable. */
const aliasList = (value: unknown): string[] => (typeof value === "string" ? value.split(",") : list(value))
  .map(entry => str(entry, 120).trim()).filter(Boolean).slice(0, 24);

const isLocalRow = (row: Record<string, unknown>) => row.local === 1 || row.local === true;

/** One HTTP adapter per task-board product. A new product is a new adapter,
 * not a change to the protocol or to the composer. */
interface TaskProviderAdapter {
  listTargets(provider: StoredProvider, signal: AbortSignal): Promise<{ devices: TaskTarget[]; projects: TaskTarget[] }>;
  createTask(provider: StoredProvider, input: TaskDispatchInput, signal: AbortSignal): Promise<{ taskId: string; url: string | null }>;
  listTasks(provider: StoredProvider, query: TaskProviderTasksQuery, signal: AbortSignal): Promise<{ tasks: TaskProviderTask[]; stats: TaskProviderTaskStats }>;
  getTask(provider: StoredProvider, id: string, signal: AbortSignal): Promise<{ task: TaskProviderTaskDetail; events: TaskProviderEvent[] }>;
  getRun(provider: StoredProvider, id: string, signal: AbortSignal): Promise<TaskProviderRunDetail | null>;
  act(provider: StoredProvider, id: string, action: TaskProviderAction, signal: AbortSignal): Promise<{ task: TaskProviderTaskDetail; events: TaskProviderEvent[] }>;
  getAttachment(provider: StoredProvider, taskId: string, attachmentId: string, signal: AbortSignal): Promise<{ data: Buffer; name: string; mime: string }>;
  uploadAttachment(provider: StoredProvider, taskId: string, input: TaskProviderAttachmentUpload, signal: AbortSignal): Promise<TaskProviderAttachment>;
  deleteAttachment(provider: StoredProvider, taskId: string, attachmentId: string, signal: AbortSignal): Promise<void>;
}

function endpoint(provider: StoredProvider, route: string): string {
  return `${provider.baseUrl.replace(/\/+$/, "")}${route}`;
}

async function call(provider: StoredProvider, route: string, init: { method: string; body?: unknown; signal: AbortSignal; notFound?: boolean }) {
  const token = provider.token.trim();
  let response: Response;
  try {
    response = await fetch(endpoint(provider, route), {
      method: init.method,
      headers: { Accept: "application/json", ...(init.body === undefined ? {} : { "Content-Type": "application/json" }), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: init.signal,
    });
  } catch (error) {
    const timeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new HubError(timeout ? "task_provider_timeout" : "task_provider_unreachable", 502);
  }
  const text = await response.text().catch(() => "");
  let payload: unknown;
  try { payload = text ? JSON.parse(text) : null; } catch { payload = undefined; }
  if (response.status === 401 || response.status === 403) throw new HubError("task_provider_unauthorized", 401);
  if (response.status === 404 && init.notFound) throw new HubError("task_provider_not_found", 404);
  if (!response.ok) {
    const reason = payload && typeof payload === "object" && typeof (payload as { error?: unknown }).error === "string" ? str((payload as { error: unknown }).error, 160) : `HTTP ${response.status}`;
    const rejected = new HubError("task_provider_rejected", 502);
    rejected.message = `task_provider_rejected: ${reason}`;
    throw rejected;
  }
  return payload;
}

async function callBuffer(provider: StoredProvider, route: string, signal: AbortSignal) {
  const token = provider.token.trim();
  let response: Response;
  try {
    response = await fetch(endpoint(provider, route), {
      method: "GET",
      headers: { Accept: "*/*", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      signal,
    });
  } catch (error) {
    const timeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new HubError(timeout ? "task_provider_timeout" : "task_provider_unreachable", 502);
  }
  if (response.status === 401 || response.status === 403) throw new HubError("task_provider_unauthorized", 401);
  if (response.status === 404) throw new HubError("task_provider_not_found", 404);
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    let reason = `HTTP ${response.status}`;
    try {
      const payload = text ? JSON.parse(text) : null;
      if (isRecord(payload) && typeof payload.error === "string") reason = str(payload.error, 160);
    } catch { /* keep the generic status reason */ }
    const rejected = new HubError("task_provider_rejected", 502);
    rejected.message = `task_provider_rejected: ${reason}`;
    throw rejected;
  }
  const disposition = response.headers.get("content-disposition") ?? "";
  const star = /filename\*=UTF-8''([^;\s]+)/i.exec(disposition);
  let name = "";
  if (star?.[1]) { try { name = decodeURIComponent(star[1]); } catch { /* ignore malformed header */ } }
  const mime = (response.headers.get("content-type") ?? "").split(";", 1)[0]!.trim();
  return { data: Buffer.from(await response.arrayBuffer()), name, mime };
}

const todolist: TaskProviderAdapter = {
  async listTargets(provider, signal) {
    const [rawDevices, rawProjects] = await Promise.all([
      call(provider, "/api/devices", { method: "GET", signal }),
      call(provider, "/api/projects", { method: "GET", signal }),
    ]);
    // `todo` answers with a bare array; tolerate a wrapped list too.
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
  },
  async createTask(provider, input, signal) {
    const payload = await call(provider, "/api/tasks", {
      method: "POST",
      signal,
      body: {
        title: input.title,
        body: input.body ?? "",
        priority: input.priority ?? provider.defaultPriority,
        ...(input.due ? { due_at: input.due } : {}),
        ...(input.device ? { device: input.device } : {}),
        ...(input.project ? { project: input.project } : {}),
        ...(input.bot ? { bot: input.bot } : {}),
        client_request_id: input.requestId,
      },
    });
    if (!payload || typeof payload !== "object") throw new HubError("task_dispatch_failed", 502);
    const row = payload as Record<string, unknown>;
    const taskId = str(row.id, 64);
    if (!taskId) throw new HubError("task_dispatch_failed", 502);
    return { taskId, url: str(row.url, 512) || null };
  },
  async listTasks(provider, query, signal) {
    const params = new URLSearchParams();
    params.set("limit", String(Math.max(1, Math.min(query.limit ?? TASK_LIST_LIMIT, TASK_LIST_MAX))));
    if (query.status) params.set("status", query.status);
    if (query.hidden === "all") params.set("hidden", "all");
    if (query.q) params.set("q", query.q);
    if (query.device) params.set("device", query.device);
    if (query.project) params.set("project", query.project);
    const payload = await call(provider, `/api/tasks?${params.toString()}`, { method: "GET", signal });
    const root = isRecord(payload) ? payload : {};
    const runs = isRecord(root.runs) ? root.runs : {};
    const tasks = list(root.tasks)
      .map(entry => normalizeTask(entry, runs, provider.defaultPriority))
      .filter((task): task is TaskProviderTask => !!task)
      .map(task => taskProviderTaskSchema.parse(task));
    return { tasks, stats: normalizeStats(root.stats, tasks) };
  },
  async getTask(provider, id, signal) {
    const raw = await call(provider, `/api/tasks/${encodeURIComponent(id)}?events_limit=${TASK_EVENT_LIMIT}`, { method: "GET", signal, notFound: true });
    if (!isRecord(raw)) throw new HubError("task_provider_response_invalid", 502);
    const base = normalizeTask(raw, {}, provider.defaultPriority);
    if (!base) throw new HubError("task_provider_response_invalid", 502);
    const events = list(raw.events)
      .map(entry => normalizeEvent(entry))
      .filter((event): event is TaskProviderEvent => !!event);
    let run: TaskProviderRunDetail | null = null;
    if (base.status === "doing") {
      try {
        run = normalizeRunDetail(await call(provider, `/api/tasks/${encodeURIComponent(id)}/run`, { method: "GET", signal, notFound: true }));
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
    return { task, events };
  },
  async getRun(provider, id, signal) {
    const payload = await call(provider, `/api/tasks/${encodeURIComponent(id)}/run`, { method: "GET", signal, notFound: true });
    return normalizeRunDetail(payload);
  },
  async act(provider, id, action, signal) {
    const route = `/api/tasks/${encodeURIComponent(id)}`;
    const post = (suffix: string, body: unknown) => call(provider, `${route}${suffix}`, { method: "POST", body, signal, notFound: true });
    switch (action.type) {
      case "answer":
        await post("/answer", { text: action.text });
        break;
      case "comment":
        await post("/comment", { text: action.text });
        break;
      case "transition":
        await post(`/${action.action}`, action.note ? { note: action.note } : {});
        break;
      case "interact":
        await post("/interact", { kind: action.kind, payload: action.payload });
        break;
      case "stop":
        await post("/stop", { mode: action.mode });
        break;
      case "claim":
        await post("/claim", { ...(action.bot ? { bot: action.bot } : {}), actor: action.bot || "tarobird" });
        break;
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
        await call(provider, route, { method: "PATCH", body, signal, notFound: true });
        break;
      }
    }
    return todolist.getTask(provider, id, signal);
  },
  async getAttachment(provider, taskId, attachmentId, signal) {
    return callBuffer(provider, `/api/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(attachmentId)}`, signal);
  },
  async uploadAttachment(provider, taskId, input, signal) {
    const payload = await call(provider, `/api/tasks/${encodeURIComponent(taskId)}/attachments`, {
      method: "POST",
      signal,
      body: { name: input.name, type: input.mime ?? "", data: input.data, actor: "tarobird" },
      notFound: true,
    });
    const attachment = normalizeAttachment(payload, taskId);
    if (!attachment) throw new HubError("task_provider_response_invalid", 502);
    return attachment;
  },
  async deleteAttachment(provider, taskId, attachmentId, signal) {
    await call(provider, `/api/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(attachmentId)}`, { method: "DELETE", signal, notFound: true });
  },
};

const adapters: Record<StoredProvider["kind"], TaskProviderAdapter> = { todolist };

/** Owner-scoped task board settings plus a short-lived target cache. Every read
 * tolerates a provider that is down: the composer simply shows no targets. */
export class HubTaskProviders {
  private cache?: { providerId: string; at: number; devices: TaskTarget[]; projects: TaskTarget[] };
  private readonly stateDir: string;

  constructor(stateDir: string) {
    this.stateDir = stateDir;
  }

  private get file(): string { return path.join(this.stateDir, FILE_NAME); }

  private async read(): Promise<Stored> {
    let text: string;
    try { text = await readFile(this.file, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty(); throw new HubError("task_provider_settings_unavailable", 503); }
    try { return storedSchema.parse(JSON.parse(text)); }
    catch { throw new HubError("task_provider_settings_unavailable", 503); }
  }

  private async write(next: Stored): Promise<void> {
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    let handle;
    try {
      handle = await open(temporary, "wx", 0o600);
      await handle.writeFile(JSON.stringify(next));
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(temporary, this.file);
    } finally {
      await handle?.close();
      await unlink(temporary).catch(() => undefined);
    }
  }

  /** Settings without secrets; `reachable` is a live probe of each provider. */
  async settings(): Promise<{ revision: string; providers: TaskProviderSummary[] }> {
    const stored = await this.read();
    const providers = await Promise.all(stored.providers.map(async (provider): Promise<TaskProviderSummary> => {
      const base = { id: provider.id, kind: provider.kind, name: provider.name, baseUrl: provider.baseUrl, enabled: provider.enabled, tokenSet: !!provider.token, defaultPriority: provider.defaultPriority };
      if (!provider.enabled) return { ...base, reachable: false };
      try {
        await this.targets(provider, true);
        return { ...base, reachable: true };
      } catch (error) {
        return { ...base, reachable: false, error: error instanceof HubError ? error.code : "task_provider_unreachable" };
      }
    }));
    return { revision: revisionOf(stored), providers };
  }

  async update(raw: TaskProviderSettingsUpdate): Promise<{ revision: string; providers: TaskProviderSummary[] }> {
    const command = taskProviderSettingsUpdateSchema.parse(raw);
    if (new Set(command.providers.map(provider => provider.id)).size !== command.providers.length) throw new HubError("task_provider_duplicate_id", 400);
    await withFileMutex(this.file, async () => {
      const stored = await this.read();
      const tokens = new Map(stored.providers.map(provider => [provider.id, provider.token]));
      const providers: StoredProvider[] = command.providers.map(provider => ({
        id: provider.id, kind: provider.kind, name: provider.name, baseUrl: provider.baseUrl.replace(/\/+$/, ""),
        token: provider.token ?? tokens.get(provider.id) ?? "",
        enabled: provider.enabled, defaultPriority: provider.defaultPriority,
      }));
      await this.write({ format: 1, providers, receipts: stored.receipts });
      this.cache = undefined;
    }, { waitTimeoutMs: 10_000 });
    return this.settings();
  }

  private async targets(provider: StoredProvider, refresh = false): Promise<{ devices: TaskTarget[]; projects: TaskTarget[] }> {
    const cached = this.cache;
    if (!refresh && cached && cached.providerId === provider.id && Date.now() - cached.at < TARGET_CACHE_MS) {
      return { devices: cached.devices, projects: cached.projects };
    }
    const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    const result = await adapters[provider.kind].listTargets(provider, signal);
    this.cache = { providerId: provider.id, at: Date.now(), ...result };
    return result;
  }

  /** Export one provider (including its token) for an explicit owner-device
   * save-to-device action. Normal settings reads and responses never include
   * tokens; this route exists only so a device can keep using the board while
   * the Host is disconnected. */
  async mirror(providerId?: string): Promise<TaskProviderMirror> {
    const stored = await this.read();
    const provider = providerId
      ? stored.providers.find(candidate => candidate.id === providerId)
      : stored.providers.find(candidate => candidate.enabled);
    if (!provider) throw new HubError("task_provider_not_found", 404);
    if (!provider.enabled) throw new HubError("task_provider_disabled", 409);
    return taskProviderMirrorSchema.parse({
      provider: {
        id: provider.id, kind: provider.kind, name: provider.name, baseUrl: provider.baseUrl,
        token: provider.token, enabled: provider.enabled, defaultPriority: provider.defaultPriority,
      },
      fetchedAt: Date.now(),
    });
  }

  /** The catalog the composer's `@` menu reads. Only enabled providers answer. */
  async catalog(refresh = false): Promise<TaskProviderCatalog> {
    const stored = await this.read();
    const providers: TaskProviderSummary[] = [];
    let targets: { providerId: string; devices: TaskTarget[]; projects: TaskTarget[] } | undefined;
    for (const provider of stored.providers) {
      const base = { id: provider.id, kind: provider.kind, name: provider.name, baseUrl: provider.baseUrl, enabled: provider.enabled, tokenSet: !!provider.token, defaultPriority: provider.defaultPriority };
      if (!provider.enabled) { providers.push({ ...base, reachable: false }); continue; }
      try {
        const answer = await this.targets(provider, refresh);
        providers.push({ ...base, reachable: true });
        targets ??= { providerId: provider.id, ...answer };
      } catch (error) {
        providers.push({ ...base, reachable: false, error: error instanceof HubError ? error.code : "task_provider_unreachable" });
      }
    }
    return { providers, devices: targets?.devices ?? [], projects: targets?.projects ?? [], targetProviderId: targets?.providerId ?? null, fetchedAt: Date.now() };
  }

  /** Post one task. The request id makes a retried send return the first task
   * instead of creating a second one. */
  async dispatch(raw: TaskDispatchInput): Promise<TaskDispatchResult> {
    const input = taskDispatchInputSchema.parse(raw);
    const digest = createHash("sha256").update(JSON.stringify(input)).digest("hex");
    const stored = await this.read();
    const receipt = stored.receipts.find(entry => entry.requestId === input.requestId);
    if (receipt) {
      if (receipt.digest !== digest) throw new HubError("task_request_conflict", 409);
      return { ...(receipt.result as TaskDispatchResult), duplicate: true };
    }
    const provider = stored.providers.find(candidate => candidate.id === input.providerId);
    if (!provider) throw new HubError("task_provider_not_found", 404);
    if (!provider.enabled) throw new HubError("task_provider_disabled", 409);
    const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    const created = await adapters[provider.kind].createTask(provider, input, signal);
    const result: TaskDispatchResult = {
      providerId: provider.id, taskId: created.taskId, title: input.title,
      device: input.device ?? null, project: input.project ?? null, url: created.url, duplicate: false,
    };
    await withFileMutex(this.file, async () => {
      const current = await this.read();
      await this.write({ ...current, receipts: [...current.receipts, { requestId: input.requestId, digest, result }].slice(-RECEIPTS_KEPT) });
    }, { waitTimeoutMs: 10_000 });
    return result;
  }

  /** Read tasks for one enabled provider (the first enabled one by default). */
  async tasks(rawQuery: TaskProviderTasksQuery = {}): Promise<TaskProviderTasks> {
    const query = taskProviderTasksQuerySchema.parse(rawQuery);
    const stored = await this.read();
    const provider = query.providerId
      ? stored.providers.find(candidate => candidate.id === query.providerId)
      : stored.providers.find(candidate => candidate.enabled);
    if (!provider) throw new HubError("task_provider_not_found", 404);
    if (!provider.enabled) throw new HubError("task_provider_disabled", 409);
    const result = await adapters[provider.kind].listTasks(provider, query, AbortSignal.timeout(TASKS_TIMEOUT_MS));
    return taskProviderTasksSchema.parse({
      providerId: provider.id, providerName: provider.name,
      tasks: result.tasks, stats: result.stats, fetchedAt: Date.now(),
    });
  }

  /** Read one task's body, result, recent timeline and live run tail. */
  async taskDetail(raw: TaskProviderTaskQuery): Promise<TaskProviderTaskDetailResponse> {
    const query = taskProviderTaskQuerySchema.parse(raw);
    const stored = await this.read();
    const provider = stored.providers.find(candidate => candidate.id === query.providerId);
    if (!provider) throw new HubError("task_provider_not_found", 404);
    if (!provider.enabled) throw new HubError("task_provider_disabled", 409);
    const result = await adapters[provider.kind].getTask(provider, query.id, AbortSignal.timeout(TASKS_TIMEOUT_MS));
    return taskProviderTaskDetailResponseSchema.parse({
      providerId: provider.id, providerName: provider.name,
      task: result.task, events: result.events, fetchedAt: Date.now(),
    });
  }

  /** Read one task's worker run transcript and pending form/permission card. */
  async taskRun(raw: TaskProviderTaskRunQuery): Promise<TaskProviderTaskRunResponse> {
    const query = taskProviderTaskRunQuerySchema.parse(raw);
    const stored = await this.read();
    const provider = this.selectedProvider(stored, query.providerId);
    const run = await adapters[provider.kind].getRun(provider, query.id, AbortSignal.timeout(TASKS_TIMEOUT_MS));
    return taskProviderTaskRunResponseSchema.parse({
      providerId: provider.id, providerName: provider.name, taskId: query.id, run, fetchedAt: Date.now(),
    });
  }

  /** Apply one owner action through the provider adapter and return the updated task. */
  async taskAction(raw: unknown): Promise<TaskProviderTaskDetailResponse> {
    const request = taskProviderActionRequestSchema.parse(raw);
    const stored = await this.read();
    const provider = this.selectedProvider(stored, request.providerId);
    const result = await adapters[provider.kind].act(provider, request.id, request.action, AbortSignal.timeout(TASKS_TIMEOUT_MS));
    return taskProviderTaskDetailResponseSchema.parse({
      providerId: provider.id, providerName: provider.name,
      task: result.task, events: result.events, fetchedAt: Date.now(),
    });
  }

  /** Download one task attachment through the Host so the provider token never reaches clients. */
  async taskAttachmentDownload(raw: TaskProviderAttachmentQuery): Promise<TaskProviderAttachmentDownload> {
    const query = taskProviderAttachmentQuerySchema.parse(raw);
    const stored = await this.read();
    const provider = this.selectedProvider(stored, query.providerId);
    const fetched = await adapters[provider.kind].getAttachment(provider, query.id, query.attachmentId, AbortSignal.timeout(ATTACHMENT_TIMEOUT_MS));
    if (fetched.data.length > taskAttachmentMaxBytes) throw new HubError("task_provider_response_invalid", 502);
    return taskProviderAttachmentDownloadSchema.parse({
      providerId: provider.id, taskId: query.id, attachmentId: query.attachmentId,
      name: fetched.name, mime: fetched.mime || "application/octet-stream",
      size: fetched.data.length, data: fetched.data.toString("base64"),
    });
  }

  /** Upload one attachment to a task. The payload is base64 so the Host can
   * enforce a byte limit before forwarding it to the provider. */
  async taskAttachmentUpload(raw: TaskProviderAttachmentUpload): Promise<TaskProviderAttachmentUploadResult> {
    const input = taskProviderAttachmentUploadSchema.parse(raw);
    const stored = await this.read();
    const provider = this.selectedProvider(stored, input.providerId);
    const attachment = await adapters[provider.kind].uploadAttachment(provider, input.id, input, AbortSignal.timeout(ATTACHMENT_TIMEOUT_MS));
    return taskProviderAttachmentUploadResultSchema.parse({ providerId: provider.id, taskId: input.id, attachment });
  }

  async taskAttachmentDelete(raw: TaskProviderAttachmentQuery): Promise<{ ok: true }> {
    const query = taskProviderAttachmentQuerySchema.parse(raw);
    const stored = await this.read();
    const provider = this.selectedProvider(stored, query.providerId);
    await adapters[provider.kind].deleteAttachment(provider, query.id, query.attachmentId, AbortSignal.timeout(ATTACHMENT_TIMEOUT_MS));
    return { ok: true };
  }

  private selectedProvider(stored: Stored, providerId?: string): StoredProvider {
    const provider = providerId
      ? stored.providers.find(candidate => candidate.id === providerId)
      : stored.providers.find(candidate => candidate.enabled);
    if (!provider) throw new HubError("task_provider_not_found", 404);
    if (!provider.enabled) throw new HubError("task_provider_disabled", 409);
    return provider;
  }
}

/** Reveals nothing about secrets: only the provider ids and their shape. */
function revisionOf(stored: Stored): string {
  return createHash("sha256").update(JSON.stringify(stored.providers.map(provider => ({ ...provider, token: provider.token ? "set" : "" })))).digest("hex").slice(0, 12);
}
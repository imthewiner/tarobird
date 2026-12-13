import { createHash, randomUUID } from "node:crypto";
import { open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  TASK_PROVIDER_MAX, taskDispatchInputSchema, taskProviderSettingsUpdateSchema,
  type TaskDispatchInput, type TaskDispatchResult, type TaskProviderCatalog, type TaskProviderConfig,
  type TaskProviderSettingsUpdate, type TaskProviderSummary, type TaskTarget,
} from "../client-protocol/task-providers.js";
import { withFileMutex } from "../state/file-mutex.js";
import { HubError } from "./store.js";

const FILE_NAME = "task-providers.json";
const TARGET_CACHE_MS = 30_000;
const FETCH_TIMEOUT_MS = 8_000;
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
}

function endpoint(provider: StoredProvider, route: string): string {
  return `${provider.baseUrl.replace(/\/+$/, "")}${route}`;
}

async function call(provider: StoredProvider, route: string, init: { method: string; body?: unknown; signal: AbortSignal }) {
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
  if (!response.ok) {
    const reason = payload && typeof payload === "object" && typeof (payload as { error?: unknown }).error === "string" ? str((payload as { error: unknown }).error, 160) : `HTTP ${response.status}`;
    const rejected = new HubError("task_provider_rejected", 502);
    rejected.message = `task_provider_rejected: ${reason}`;
    throw rejected;
  }
  return payload;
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
      },
    });
    if (!payload || typeof payload !== "object") throw new HubError("task_dispatch_failed", 502);
    const row = payload as Record<string, unknown>;
    const taskId = str(row.id, 64);
    if (!taskId) throw new HubError("task_dispatch_failed", 502);
    return { taskId, url: str(row.url, 512) || null };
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
}

/** Reveals nothing about secrets: only the provider ids and their shape. */
function revisionOf(stored: Stored): string {
  return createHash("sha256").update(JSON.stringify(stored.providers.map(provider => ({ ...provider, token: provider.token ? "set" : "" })))).digest("hex").slice(0, 12);
}
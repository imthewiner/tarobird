import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getLocalTaskProviderSnapshot, localTaskProviderConnection, localTaskRequest, resetLocalTaskProviderForTests,
  saveLocalTaskProviderAutoFromHost, saveLocalTaskProviderFromHost,
} from "../client/src/local-task-provider.js";
import { autoMirrorHostTaskProvider, shouldAutoMirrorHostTaskProvider } from "../client/src/host-task-mirror.js";
import type { TaskProviderCatalog, TaskProviderSettingsState, TaskProviderTaskRunResponse, TaskProviderTasks } from "../src/client-protocol/task-providers.js";

const now = "2026-12-27T08:00:00.000Z";

function json(status: number, value: unknown): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function stubBoard(overrides: { fail?: boolean; unauthorized?: boolean; requests?: Array<{ method: string; path: string; body?: any }> } = {}) {
  const task = {
    id: "T-0133", title: "手机端离线发任务", body: "任务说明", result: "结果",
    status: "doing", priority: 2, priorityLabel: "P2", device: "local-box", project: "portal",
    bot: "worker-a", owner: "", finished_by: "", hidden: 0, attempts: 1,
    due_at: "", est_minutes: 0, cycle: "once", cycle_interval: 0, created_by: "owner",
    tags: ["移动端"], created_at: now, updated_at: now, claimed_at: now,
    events: [{ actor: "owner", action: "create", detail: "创建任务", at: now }],
    events_total: 1, events_truncated: false, attachments: [],
  };
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const raw = typeof init?.body === "string" ? init.body : undefined;
    const body = raw ? JSON.parse(raw) : undefined;
    overrides.requests?.push({ method, path: url.pathname, ...(body !== undefined ? { body } : {}) });
    if (overrides.unauthorized) return json(401, { error: "unauthorized" });
    if (overrides.fail) throw new TypeError("network down");
    const auth = new Headers(init?.headers).get("authorization");
    if (auth !== "Bearer board-token") return json(401, { error: "unauthorized" });
    if (url.pathname === "/api/devices") return json(200, [{ slug: "local-box", name: "本机", aliases: "local", note: "", local: 1 }]);
    if (url.pathname === "/api/projects") return json(200, [{ slug: "portal", name: "门户", devices: ["local-box"], aliases: "portal" }]);
    if (url.pathname === "/api/tasks" && method === "GET") {
      return json(200, { tasks: [task], stats: { total: 1, by_status: { doing: 1 }, hidden: 0, overdue: 0, bots: 1 }, runs: { "T-0133": { status: "running", bot: "worker-a", last_line: "正在运行", elapsed_seconds: 12, idle_seconds: 1, changed_count: 2 } } });
    }
    if (url.pathname === "/api/tasks" && method === "POST") {
      return json(201, { id: "T-0134", url: "/tasks/T-0134" });
    }
    if (url.pathname === "/api/tasks/T-0133" && method === "PATCH") {
      if (typeof body?.hidden === "boolean") task.hidden = body.hidden ? 1 : 0;
      return json(200, task);
    }
    if (url.pathname === "/api/tasks/T-0133" && method === "GET") return json(200, task);
    if (url.pathname === "/api/tasks/T-0133/run" && method === "GET") {
      return json(200, { run: { status: "running", bot: "worker-a", last_line: "正在运行", transcript: [{ t: "text", text: "处理中", done: true }] }, alive: true, idle_seconds: 1, tail: "日志" });
    }
    if (url.pathname === "/api/tasks/T-0133/attachments" && method === "POST") {
      return json(200, { id: 7, name: body?.name ?? "file", mime: renderMime(body?.type), size: 3, created_at: now });
    }
    if (url.pathname === "/api/tasks/T-0133/attachments/7" && method === "GET") {
      return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/png", "content-disposition": "attachment; filename=shot.png" } });
    }
    if (url.pathname === "/api/tasks/T-0133/attachments/7" && method === "DELETE") return new Response(null, { status: 204 });
    return json(404, { error: "not found" });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const renderMime = (value: unknown) => typeof value === "string" && value ? value : "application/octet-stream";

async function configure(id = "local") {
  return localTaskRequest<TaskProviderSettingsState>("/api/task-providers/settings", {
    method: "PUT",
    body: JSON.stringify({ requestId: "save-1", providers: [{ id, kind: "todolist", name: "任务看板", baseUrl: "https://board.test", token: "board-token", enabled: true, defaultPriority: "P2" }] }),
  });
}

beforeEach(async () => { await resetLocalTaskProviderForTests(); });
afterEach(async () => { vi.unstubAllGlobals(); await resetLocalTaskProviderForTests(); });

describe("device-local task provider", () => {
  it("saves a provider on this device without exposing the token and keeps it when omitted", async () => {
    stubBoard();
    expect(await localTaskProviderConnection.http<TaskProviderSettingsState>("/api/task-providers/settings")).toMatchObject({ providers: [] });
    const saved = await configure();
    expect(saved.providers[0]).toMatchObject({ id: "local", tokenSet: true, reachable: true });
    expect(JSON.stringify(saved)).not.toContain("board-token");

    const kept = await localTaskRequest<TaskProviderSettingsState>("/api/task-providers/settings", {
      method: "PUT",
      body: JSON.stringify({ requestId: "save-2", providers: [{ id: "local", kind: "todolist", name: "新名称", baseUrl: "https://board.test/", token: undefined, enabled: true, defaultPriority: "P1" }] }),
    });
    expect(kept.providers[0]).toMatchObject({ name: "新名称", tokenSet: true, defaultPriority: "P1" });
    expect(kept.providers[0]!.baseUrl).toBe("https://board.test");
  });

  it("accepts an explicit Host mirror export and uses it directly", async () => {
    stubBoard();
    const saved = await saveLocalTaskProviderFromHost({ id: "host-board", kind: "todolist", name: "主机任务源", baseUrl: "https://board.test/", token: "board-token", enabled: true, defaultPriority: "P1" });
    expect(saved.providers[0]).toMatchObject({ id: "host-board", name: "主机任务源", baseUrl: "https://board.test", tokenSet: true, reachable: true, defaultPriority: "P1" });
    const tasks = await localTaskRequest<TaskProviderTasks>("/api/task-providers/tasks");
    expect(tasks.providerId).toBe("host-board");
    expect(tasks.tasks[0]).toMatchObject({ id: "T-0133", priority: "P2" });
  });

  it("auto-mirrors a Host provider for offline use without overwriting explicit device settings", async () => {
    stubBoard();
    const hostProvider = { id: "host-board", kind: "todolist" as const, name: "主机任务源", baseUrl: "https://board.test/", token: "board-token", enabled: true, defaultPriority: "P1" as const };
    expect(await saveLocalTaskProviderAutoFromHost("hub-a", hostProvider)).toBe(true);
    expect(getLocalTaskProviderSnapshot()).toMatchObject({ configured: true, origin: "host", hostKey: "hub-a" });
    const revision = getLocalTaskProviderSnapshot().revision;
    expect(await saveLocalTaskProviderAutoFromHost("hub-a", hostProvider)).toBe(false);
    expect(getLocalTaskProviderSnapshot().revision).toBe(revision);
    expect(await saveLocalTaskProviderAutoFromHost("hub-a", { ...hostProvider, name: "改名后的任务源", defaultPriority: "P2" })).toBe(true);
    expect(getLocalTaskProviderSnapshot().revision).toBeGreaterThan(revision);
    const tasks = await localTaskRequest<TaskProviderTasks>("/api/task-providers/tasks?status=all&limit=50");
    expect(tasks.providerId).toBe("host-board");

    await saveLocalTaskProviderFromHost({ id: "manual", kind: "todolist", name: "本机任务源", baseUrl: "https://board.test/", token: "board-token", enabled: true, defaultPriority: "P2" });
    expect(getLocalTaskProviderSnapshot()).toMatchObject({ configured: true, origin: "device" });
    expect(await saveLocalTaskProviderAutoFromHost("hub-a", hostProvider)).toBe(false);
    const settings = await localTaskRequest<TaskProviderSettingsState>("/api/task-providers/settings");
    expect(settings.providers[0]?.id).toBe("manual");
  });

  it("mirrors the active Host provider only for an owner with external tasks enabled", async () => {
    stubBoard();
    const local = getLocalTaskProviderSnapshot();
    const input = { online: true, owner: true, showExternalTasks: true, providersAvailable: true, mirrorAvailable: true, local };
    expect(shouldAutoMirrorHostTaskProvider(input)).toBe(true);
    expect(shouldAutoMirrorHostTaskProvider({ ...input, online: false })).toBe(false);
    expect(shouldAutoMirrorHostTaskProvider({ ...input, owner: false })).toBe(false);
    expect(shouldAutoMirrorHostTaskProvider({ ...input, showExternalTasks: false })).toBe(false);
    expect(shouldAutoMirrorHostTaskProvider({ ...input, mirrorAvailable: false })).toBe(false);

    const routes: string[] = [];
    const connection = {
      state: { status: "online" },
      subscribe: () => () => undefined,
      http: async <T = unknown>(route: string): Promise<T> => {
        routes.push(route);
        return {
          provider: { id: "host-board", kind: "todolist", name: "主机任务源", baseUrl: "https://board.test/", token: "board-token", enabled: true, defaultPriority: "P2" },
          fetchedAt: Date.now(),
        } as T;
      },
    };
    expect(await autoMirrorHostTaskProvider(connection, "hub-a", input, AbortSignal.timeout(1000))).toBe(true);
    expect(routes).toEqual(["/api/task-providers/mirror"]);
    expect(getLocalTaskProviderSnapshot()).toMatchObject({ configured: true, origin: "host", hostKey: "hub-a" });
    await new Promise(resolve => setTimeout(resolve, 0));
  });

  it("reads the catalog, creates tasks idempotently and normalizes task views", async () => {
    const requests: Array<{ method: string; path: string; body?: any }> = [];
    stubBoard({ requests });
    await configure();

    const catalog = await localTaskRequest<TaskProviderCatalog>("/api/task-providers");
    expect(catalog.targetProviderId).toBe("local");
    expect(catalog.devices[0]).toMatchObject({ slug: "local-box", local: true });
    expect(catalog.projects[0]).toMatchObject({ slug: "portal", devices: ["local-box"] });

    const input = { providerId: "local", title: "离线发布", body: "正文", device: "local-box", project: "portal", priority: "P2", requestId: "send-1" };
    const first = await localTaskRequest<any>("/api/task-providers/dispatch", { method: "POST", body: JSON.stringify(input) });
    expect(first).toMatchObject({ providerId: "local", taskId: "T-0134", duplicate: false });
    const again = await localTaskRequest<any>("/api/task-providers/dispatch", { method: "POST", body: JSON.stringify(input) });
    expect(again).toMatchObject({ taskId: "T-0134", duplicate: true });
    const creates = requests.filter(entry => entry.method === "POST" && entry.path === "/api/tasks");
    expect(creates).toHaveLength(1);
    expect(creates[0]?.body).toMatchObject({ client_request_id: "send-1" });
    await expect(localTaskRequest("/api/task-providers/dispatch", { method: "POST", body: JSON.stringify({ ...input, title: "改过的标题" }) }))
      .rejects.toMatchObject({ code: "task_request_conflict" });

    const tasks = await localTaskRequest<TaskProviderTasks>("/api/task-providers/tasks?status=all&limit=50");
    expect(tasks.providerId).toBe("local");
    expect(tasks.tasks[0]).toMatchObject({ id: "T-0133", priority: "P2", device: "local-box", hidden: false });
    expect(tasks.tasks[0]!.run).toMatchObject({ status: "running", changedCount: 2 });

    const detail = await localTaskRequest<any>("/api/task-providers/task?providerId=local&id=T-0133");
    expect(detail.task).toMatchObject({ id: "T-0133", body: "任务说明", result: "结果" });
    expect(detail.task.run).toMatchObject({ status: "running", transcript: [{ t: "text", text: "处理中", done: true }] });
    expect(detail.events[0]).toMatchObject({ action: "create" });

    const run = await localTaskRequest<TaskProviderTaskRunResponse>("/api/task-providers/task/run?id=T-0133");
    expect(run.run).toMatchObject({ alive: true, transcript: [{ t: "text", text: "处理中" }] });

    const action = await localTaskRequest<any>("/api/task-providers/task/action", { method: "POST", body: JSON.stringify({ providerId: "local", id: "T-0133", action: { type: "update", patch: { hidden: true, priority: "P1", due: "2026-12-31", estMinutes: 30, cycle: "weekly", cycleInterval: 7, tags: ["a"], bot: "worker-b" } } }) });
    expect(action.task.hidden).toBe(true);
    const patch = requests.find(entry => entry.method === "PATCH");
    expect(patch?.body).toMatchObject({ hidden: true, priority: "P1", due_at: "2026-12-31", est_minutes: 30, cycle: "weekly", cycle_interval: 7, tags: ["a"], bot: "worker-b" });
  });

  it("handles attachments and maps provider failures to shared error codes", async () => {
    const requests: Array<{ method: string; path: string; body?: any }> = [];
    stubBoard({ requests });
    await configure();
    const uploaded = await localTaskRequest<any>("/api/task-providers/task/attachment", { method: "POST", body: JSON.stringify({ providerId: "local", id: "T-0133", name: "shot.png", mime: "image/png", data: "AQID" }) });
    expect(uploaded.attachment).toMatchObject({ id: "7", name: "shot.png", mime: "image/png" });
    expect(requests.find(entry => entry.path.endsWith("/attachments"))?.body).toMatchObject({ name: "shot.png", type: "image/png", data: "AQID", actor: "tarobird" });

    const downloaded = await localTaskRequest<any>("/api/task-providers/task/attachment?providerId=local&id=T-0133&attachmentId=7");
    expect(downloaded).toMatchObject({ providerId: "local", taskId: "T-0133", name: "shot.png", mime: "image/png", size: 3, data: "AQID" });
    expect(await localTaskRequest<any>("/api/task-providers/task/attachment?providerId=local&id=T-0133&attachmentId=7", { method: "DELETE" })).toEqual({ ok: true });

    vi.stubGlobal("fetch", vi.fn(async () => json(401, { error: "unauthorized" })));
    await expect(localTaskRequest("/api/task-providers/tasks")).rejects.toMatchObject({ code: "task_provider_unauthorized" });
  });

  it("serves cached task views when the board is unreachable and rejects unconfigured requests", async () => {
    await expect(localTaskRequest("/api/task-providers/tasks")).rejects.toMatchObject({ code: "task_provider_not_found" });
    expect(await localTaskRequest<TaskProviderCatalog>("/api/task-providers")).toMatchObject({ providers: [], targetProviderId: null });

    stubBoard();
    await configure();
    const first = await localTaskRequest<TaskProviderTasks>("/api/task-providers/tasks?status=all&limit=50");
    const detail = await localTaskRequest<any>("/api/task-providers/task?providerId=local&id=T-0133");
    const run = await localTaskRequest<TaskProviderTaskRunResponse>("/api/task-providers/task/run?id=T-0133");
    const catalog = await localTaskRequest<TaskProviderCatalog>("/api/task-providers");

    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("network down"); }));
    expect(await localTaskRequest<TaskProviderTasks>("/api/task-providers/tasks?status=all&limit=50")).toEqual(first);
    expect(await localTaskRequest<any>("/api/task-providers/task?providerId=local&id=T-0133")).toEqual(detail);
    expect(await localTaskRequest<TaskProviderTaskRunResponse>("/api/task-providers/task/run?id=T-0133")).toEqual(run);
    const cachedCatalog = await localTaskRequest<TaskProviderCatalog>("/api/task-providers");
    expect(cachedCatalog.devices.map(target => target.slug)).toEqual(catalog.devices.map(target => target.slug));
    expect(cachedCatalog.providers[0]!.reachable).toBe(false);
    await expect(localTaskRequest("/api/task-providers/task/action", { method: "POST", body: JSON.stringify({ providerId: "local", id: "T-0133", action: { type: "comment", text: "x" } }) }))
      .rejects.toMatchObject({ code: "task_provider_unreachable" });
  });
});

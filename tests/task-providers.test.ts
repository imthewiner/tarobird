import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HubTaskProviders } from "../src/hub/task-providers.js";
import { HubServer } from "../src/hub/server.js";
import { bootstrapTrusted, deviceFields, loginFor, testDevice } from "./helpers/pairing-invite.js";
import { SERVER_CAPABILITIES } from "../src/client-protocol/index.js";
import { matchTaskTargets, proposeTaskDrafts, taskTitleFromDescription } from "../client/src/task-providers.js";
import type { TaskProviderAction, TaskProviderCatalog } from "../src/client-protocol/task-providers.js";

async function directory(): Promise<string> { return mkdtemp(path.join(os.tmpdir(), "task-providers-")); }

const provider = { id: "board", kind: "todolist" as const, name: "任务看板", baseUrl: "http://127.0.0.1:8420", token: "secret-token", enabled: true, defaultPriority: "P2" as const };

function board(overrides: { tasks?: (body: unknown) => Response | Promise<Response>; unauthorized?: boolean } = {}) {
  return vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url);
    if (overrides.unauthorized) return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
    if (target.endsWith("/api/devices")) return new Response(JSON.stringify([{ slug: "srv-deepin-97", name: "深度 97", note: "跳板", aliases: "97,测试服务器", local: 0 }]), { status: 200 });
    if (target.endsWith("/api/projects")) return new Response(JSON.stringify([{ slug: "tarobird", name: "TaroBird", devices: ["srv-deepin-97"], aliases: "tb,taro" }]), { status: 200 });
    if (target.endsWith("/api/tasks") && init?.method === "POST") return overrides.tasks?.(JSON.parse(String(init.body))) ?? new Response(JSON.stringify({ id: "T-0101" }), { status: 200 });
    return new Response("{}", { status: 404 });
  });
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("task providers", () => {
  it("keeps the stored token when a write omits it", async () => {
    const dir = await directory(), hub = new HubTaskProviders(dir);
    await hub.update({ requestId: "r1", providers: [{ id: "board", kind: "todolist", name: "任务看板", baseUrl: provider.baseUrl, enabled: true, defaultPriority: "P2", token: "secret-token" }] });
    await hub.update({ requestId: "r2", providers: [{ id: "board", kind: "todolist", name: "改名", baseUrl: provider.baseUrl, enabled: true, defaultPriority: "P1" }] });
    const file = JSON.parse(await readFile(path.join(dir, "task-providers.json"), "utf8"));
    expect(file.providers[0]).toMatchObject({ name: "改名", token: "secret-token", defaultPriority: "P1" });
    // The secret file is owner-only.
    if (process.platform !== "win32") expect((await stat(path.join(dir, "task-providers.json"))).mode & 0o777).toBe(0o600);
    const settings = await hub.settings();
    expect(settings.providers[0]).toMatchObject({ tokenSet: true, reachable: false });
  });

  it("lists devices and projects from the board", async () => {
    vi.stubGlobal("fetch", board());
    const dir = await directory(), hub = new HubTaskProviders(dir);
    await hub.update({ requestId: "r1", providers: [provider] });
    const catalog = await hub.catalog();
    expect(catalog.targetProviderId).toBe("board");
    expect(catalog.devices.map(target => target.slug)).toEqual(["srv-deepin-97"]);
    // The board answers with one CSV cell, not an array: every alias must survive.
    expect(catalog.devices[0]).toMatchObject({ aliases: ["97", "测试服务器"], local: false });
    expect(catalog.projects[0]).toMatchObject({ slug: "tarobird", devices: ["srv-deepin-97"], aliases: ["tb", "taro"] });
  });

  it("posts one task and answers a retry with the same task", async () => {
    const tasks = vi.fn(async (body: unknown) => {
      expect(body).toMatchObject({ title: "把 todolist 部署到 97", device: "srv-deepin-97", project: "tarobird", priority: "P2", client_request_id: "send-1" });
      return new Response(JSON.stringify({ id: "T-0101" }), { status: 200 });
    });
    vi.stubGlobal("fetch", board({ tasks }));
    const dir = await directory(), hub = new HubTaskProviders(dir);
    await hub.update({ requestId: "r1", providers: [provider] });
    const input = { providerId: "board", title: "把 todolist 部署到 97", device: "srv-deepin-97", project: "tarobird", requestId: "send-1" };
    expect(await hub.dispatch(input)).toMatchObject({ taskId: "T-0101", duplicate: false, device: "srv-deepin-97" });
    expect(await hub.dispatch(input)).toMatchObject({ taskId: "T-0101", duplicate: true });
    // A retried send must not create a second task.
    expect(tasks).toHaveBeenCalledTimes(1);
  });

  it("reports an unauthenticated board as unauthorized and keeps no receipt", async () => {
    vi.stubGlobal("fetch", board({ unauthorized: true }));
    const dir = await directory(), hub = new HubTaskProviders(dir);
    await hub.update({ requestId: "r1", providers: [provider] });
    await expect(hub.dispatch({ providerId: "board", title: "x", requestId: "send-1" })).rejects.toMatchObject({ code: "task_provider_unauthorized" });
    expect((await hub.catalog()).providers[0]).toMatchObject({ reachable: false, error: "task_provider_unauthorized" });
  });

  it("refuses a changed payload that reuses a stored request id", async () => {
    vi.stubGlobal("fetch", board());
    const dir = await directory(), hub = new HubTaskProviders(dir);
    await hub.update({ requestId: "r1", providers: [provider] });
    await hub.dispatch({ providerId: "board", title: "第一版", requestId: "send-1" });
    await expect(hub.dispatch({ providerId: "board", title: "第二版", requestId: "send-1" })).rejects.toMatchObject({ code: "task_request_conflict" });
  });

  it("lists normalized board tasks with live progress and query filters", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => {
      urls.push(String(url));
      return new Response(JSON.stringify({
        tasks: [
          { id: "T-0117", title: "显示看板", priority: 2, priorityLabel: "P2", status: "doing", device: "local-box", project: "portal", run_device: "box", bot: "worker-a", owner: "worker-a", finished_by: "", hidden: 0, attempts: 2, due_at: "2026-12-26T00:00:00.000Z", created_at: "2026-12-25T00:00:00.000Z", updated_at: "2026-12-25T00:10:00.000Z", claimed_at: "2026-12-25T00:02:00.000Z", tags: ["ui", "task"] },
          { id: "T-0001", title: "已完成任务", priority: 0, priorityLabel: "P0", status: "done", hidden: 0, attempts: 1, tags: "" },
        ],
        stats: { total: 4, by_status: { doing: 1, done: 1, todo: 2 }, hidden: 1, overdue: 1, bots: 3 },
        runs: { "T-0117": { status: "running", bot: "worker-a", started_at: "2026-12-25T00:02:01.000Z", last_line: "shell 运行中", elapsed_seconds: 120, idle_seconds: 2, changed_count: 3, source: "client", log: "private" } },
      }), { status: 200 });
    }));
    const dir = await directory(), hub = new HubTaskProviders(dir);
    await hub.update({ requestId: "r1", providers: [provider] });
    urls.length = 0;
    const result = await hub.tasks({ providerId: "board", status: "all", q: "显示 任务", device: "local-box", project: "portal", limit: 50 });
    expect(urls[0]).toContain("/api/tasks?");
    expect(urls[0]).toContain("limit=50");
    expect(urls[0]).toContain("status=all");
    expect(urls[0]).toContain("q=%E6%98%BE%E7%A4%BA+%E4%BB%BB%E5%8A%A1");
    expect(urls[0]).toContain("device=local-box");
    expect(urls[0]).toContain("project=portal");
    expect(result).toMatchObject({ providerId: "board", providerName: "任务看板" });
    expect(result.tasks).toHaveLength(2);
    expect(result.tasks[0]).toMatchObject({
      id: "T-0117", status: "doing", priority: "P2", device: "local-box", project: "portal",
      runDevice: "box", owner: "worker-a", attempts: 2, tags: ["ui", "task"],
      run: { status: "running", lastLine: "shell 运行中", elapsedSeconds: 120, idleSeconds: 2, changedCount: 3, source: "client" },
    });
    expect(result.tasks[0]!.run && "log" in result.tasks[0]!.run).toBe(false);
    expect(result.tasks[1]).toMatchObject({ id: "T-0001", priority: "P0", status: "done", tags: [], run: null });
    expect(result.stats).toEqual({ total: 4, byStatus: { doing: 1, done: 1, todo: 2 }, hidden: 1, overdue: 1, bots: 3 });
  });

  it("loads one task's detail, recent events and live run tail", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      urls.push(target);
      if (target.includes("/api/tasks/T-0117?events_limit=120")) return new Response(JSON.stringify({
        id: "T-0117", title: "显示看板", body: "完整任务说明", result: "", priorityLabel: "P2", status: "doing",
        device: "local-box", project: "portal", owner: "worker-a", attempts: 1, tags: ["ui"],
        created_at: "2026-12-25T00:00:00.000Z", updated_at: "2026-12-25T00:10:00.000Z",
        events: [{ actor: "worker-a", action: "progress", detail: "思考中…", at: "2026-12-25T00:10:01.000Z" }],
        events_total: 87, events_truncated: true,
      }), { status: 200 });
      if (target.endsWith("/api/tasks/T-0117/run")) return new Response(JSON.stringify({
        run: { status: "running", bot: "worker-a", last_line: "shell 运行中" },
        alive: true, idle_seconds: 2, source: "client", tail: "思考中…\nshell 运行中",
      }), { status: 200 });
      return new Response("{}", { status: 404 });
    }));
    const dir = await directory(), hub = new HubTaskProviders(dir);
    await hub.update({ requestId: "r1", providers: [provider] });
    urls.length = 0;
    const result = await hub.taskDetail({ providerId: "board", id: "T-0117" });
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain("/api/tasks/T-0117?events_limit=120");
    expect(urls[1]).toMatch(/\/api\/tasks\/T-0117\/run$/);
    expect(result.task).toMatchObject({
      id: "T-0117", status: "doing", priority: "P2", body: "完整任务说明", eventsTotal: 87, eventsTruncated: true,
      run: { status: "running", alive: true, lastLine: "shell 运行中", idleSeconds: 2, tail: "思考中…\nshell 运行中" },
    });
    expect(result.events).toEqual([{ actor: "worker-a", action: "progress", detail: "思考中…", at: "2026-12-25T00:10:01.000Z" }]);
  });

  it("normalizes extended task fields, attachment metadata and hidden listing", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      urls.push(target);
      if (target.includes("/api/tasks?")) return new Response(JSON.stringify({
        tasks: [{ id: "T-0200", title: "扩展字段", priorityLabel: "P1", status: "review", hidden: 0, est_minutes: 30, cycle: "weekly", cycle_interval: 0, created_by: "alice", tags: ["a"] }],
        stats: {}, runs: {},
      }), { status: 200 });
      if (target.includes("/api/tasks/T-0200?")) return new Response(JSON.stringify({
        id: "T-0200", title: "扩展字段", priorityLabel: "P1", status: "review", hidden: 0, est_minutes: 30,
        cycle: "weekly", cycle_interval: 2, created_by: "alice", body: "说明", result: "",
        attachments: [{ id: 7, task_id: "T-0200", name: "a.png", mime: "image/png", size: 12, created_at: "2026-12-25T00:00:00.000Z", created_by: "owner" }],
        events: [], events_total: 0, events_truncated: false,
      }), { status: 200 });
      return new Response("{}", { status: 404 });
    }));
    const dir = await directory(), hub = new HubTaskProviders(dir);
    await hub.update({ requestId: "r1", providers: [provider] });
    urls.length = 0;
    const list = await hub.tasks({ providerId: "board", status: "all", hidden: "all" });
    expect(urls[0]).toContain("status=all");
    expect(urls[0]).toContain("hidden=all");
    expect(list.tasks[0]).toMatchObject({ estMinutes: 30, cycle: "weekly", cycleInterval: 0, createdBy: "alice" });
    const detail = await hub.taskDetail({ providerId: "board", id: "T-0200" });
    expect(detail.task).toMatchObject({ estMinutes: 30, cycle: "weekly", cycleInterval: 2, createdBy: "alice" });
    expect(detail.task.attachments).toEqual([{
      id: "7", taskId: "T-0200", name: "a.png", mime: "image/png", size: 12,
      createdAt: "2026-12-25T00:00:00.000Z", createdBy: "owner",
    }]);
  });

  it("proxies attachment upload, download and delete through the Host adapter", async () => {
    const requests: Array<{ url: string; method: string; body?: unknown; auth?: string }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url), method = init?.method ?? "GET";
      requests.push({ url: target, method, body: init?.body ? JSON.parse(String(init.body)) : undefined, auth: new Headers(init?.headers).get("authorization") ?? undefined });
      if (target.endsWith("/api/tasks/T-0200/attachments") && method === "POST") return new Response(JSON.stringify({
        id: 8, task_id: "T-0200", name: "note.txt", mime: "text/plain", size: 5, created_at: "2026-12-25T00:00:00.000Z", created_by: "tarobird",
      }), { status: 201 });
      if (target.endsWith("/api/tasks/T-0200/attachments/8") && method === "GET") return new Response("hello", { status: 200, headers: { "content-type": "text/plain; charset=utf-8", "content-disposition": "attachment; filename*=UTF-8''note.txt" } });
      if (target.endsWith("/api/tasks/T-0200/attachments/8") && method === "DELETE") return new Response(JSON.stringify({ ok: true }), { status: 200 });
      return new Response("{}", { status: 404 });
    }));
    const dir = await directory(), hub = new HubTaskProviders(dir);
    await hub.update({ requestId: "r1", providers: [provider] });
    requests.length = 0;
    const uploaded = await hub.taskAttachmentUpload({ providerId: "board", id: "T-0200", name: "note.txt", mime: "text/plain", data: Buffer.from("hello").toString("base64") });
    expect(uploaded).toMatchObject({ providerId: "board", taskId: "T-0200", attachment: { id: "8", taskId: "T-0200", name: "note.txt", mime: "text/plain", size: 5, createdBy: "tarobird" } });
    expect(requests[0]).toMatchObject({ method: "POST", auth: "Bearer secret-token", body: { name: "note.txt", type: "text/plain", data: "aGVsbG8=", actor: "tarobird" } });
    const downloaded = await hub.taskAttachmentDownload({ id: "T-0200", attachmentId: "8" });
    expect(downloaded).toMatchObject({ providerId: "board", taskId: "T-0200", attachmentId: "8", name: "note.txt", mime: "text/plain", size: 5, data: "aGVsbG8=" });
    expect(requests[1]).toMatchObject({ url: `${provider.baseUrl}/api/tasks/T-0200/attachments/8`, method: "GET", auth: "Bearer secret-token" });
    await hub.taskAttachmentDelete({ providerId: "board", id: "T-0200", attachmentId: "8" });
    expect(requests[2]).toMatchObject({ url: `${provider.baseUrl}/api/tasks/T-0200/attachments/8`, method: "DELETE", auth: "Bearer secret-token" });
  });

  it("keeps task detail working when the board has no run endpoint", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes("/api/tasks/T-0001?")) return new Response(JSON.stringify({ id: "T-0001", title: "待办", status: "todo", priorityLabel: "P3", body: "", result: "", events: [], events_total: 0, events_truncated: false }), { status: 200 });
      return new Response("{}", { status: 404 });
    }));
    const dir = await directory(), hub = new HubTaskProviders(dir);
    await hub.update({ requestId: "r1", providers: [provider] });
    const result = await hub.taskDetail({ providerId: "board", id: "T-0001" });
    expect(result.task).toMatchObject({ id: "T-0001", status: "todo", priority: "P3", run: null });
  });

  it("reports unauthorized task reads like the target catalog", async () => {
    vi.stubGlobal("fetch", board({ unauthorized: true }));
    const dir = await directory(), hub = new HubTaskProviders(dir);
    await hub.update({ requestId: "r1", providers: [provider] });
    await expect(hub.tasks({ providerId: "board" })).rejects.toMatchObject({ code: "task_provider_unauthorized" });
    await expect(hub.taskDetail({ providerId: "board", id: "T-0001" })).rejects.toMatchObject({ code: "task_provider_unauthorized" });
  });

  it("normalizes a run transcript, pending form and live metadata", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      urls.push(target);
      if (target.endsWith("/api/tasks/T-0120/run")) return new Response(JSON.stringify({
        run: {
          status: "waiting_input", bot: "worker-a", session_id: "ses_abc", mode: "session",
          started_at: "2026-12-25T00:00:00.000Z", workdir: "/work/tarobird",
          changed_files: ["src/a.ts", "src/b.ts"], last_line: "等待回答",
          transcript: [
            { t: "user", text: "先检查登录", done: true, private: "drop" },
            { t: "reason", text: "先看路由", done: true },
            { t: "step", n: 1 },
            { t: "text", text: "发现两个问题", done: false },
            { t: "tool", id: "call_1", name: "bash", status: "completed", input: { command: "git status" }, output: "clean", secret: "drop" },
            { t: "tool", id: "call_big", name: "bash", status: "completed", input: { command: "x".repeat(2500) }, output: "ok" },
            { t: "question", id: "frm_1", title: "请选择", fields: [{ key: "choice", title: "方案", type: "multiselect", options: [{ label: "方案 A", value: "a", description: "推荐" }], custom: true }], state: "pending" },
            { t: "permission", id: "per_1", action: "edit", resources: ["src/a.ts"], message: "允许修改？", state: "pending" },
            { t: "unknown", text: "drop" },
            { t: "error", message: "一个小错误" },
          ],
          pending: { kind: "form", id: "frm_1", title: "请选择", fields: [{ key: "choice", title: "方案", type: "multiselect", options: [{ label: "方案 A", value: "a", description: "推荐" }], custom: true }] },
          waiting_input: true,
        },
        alive: true, idle_seconds: 7, source: "client", tail: "最近输出\n等待回答",
      }), { status: 200 });
      return new Response("{}", { status: 404 });
    }));
    const dir = await directory(), hub = new HubTaskProviders(dir);
    await hub.update({ requestId: "r1", providers: [provider] });
    urls.length = 0;
    // providerId omitted: the Host uses its first enabled provider.
    const result = await hub.taskRun({ id: "T-0120" });
    expect(urls).toEqual([`${provider.baseUrl}/api/tasks/T-0120/run`]);
    expect(result).toMatchObject({ providerId: "board", providerName: "任务看板", taskId: "T-0120" });
    expect(result.run).toMatchObject({
      status: "waiting_input", sessionId: "ses_abc", mode: "session", workdir: "/work/tarobird",
      changedFiles: ["src/a.ts", "src/b.ts"], changedCount: 2, alive: true, waitingInput: true,
      idleSeconds: 7, source: "client", tail: "最近输出\n等待回答",
      pending: { kind: "form", id: "frm_1", title: "请选择" },
    });
    expect(result.run?.transcript).toHaveLength(9);
    expect(result.run?.transcript[0]).toEqual({ t: "user", text: "先检查登录", done: true });
    expect(result.run?.transcript[4]).toMatchObject({ t: "tool", id: "call_1", name: "bash", status: "completed", input: { command: "git status" }, output: "clean" });
    expect(JSON.stringify(result.run?.transcript[4])).not.toContain("secret");
    expect((result.run?.transcript[5] as { input?: Record<string, unknown> }).input?.summary).toHaveLength(2000);
    expect(result.run?.transcript[6]).toMatchObject({ t: "question", id: "frm_1", fields: [{ key: "choice", type: "multiselect", options: [{ label: "方案 A", value: "a", description: "推荐" }], custom: true }] });
    expect(result.run?.transcript[7]).toMatchObject({ t: "permission", id: "per_1", action: "edit", resources: ["src/a.ts"], message: "允许修改？" });
    expect(result.run?.pending?.kind).toBe("form");
  });

  it("normalizes a pending permission and caps oversized transcripts", async () => {
    const many = Array.from({ length: 450 }, (_, index) => ({ t: "text", text: `part-${index}`, done: true }));
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => {
      if (String(url).endsWith("/api/tasks/T-0121/run")) return new Response(JSON.stringify({
        run: {
          status: "waiting_input", transcript: many,
          pending: { kind: "permission", id: "per_2", action: "bash", resources: ["rm -rf tmp"], message: "允许执行？" },
        },
        alive: true, tail: "tail",
      }), { status: 200 });
      return new Response("{}", { status: 404 });
    }));
    const dir = await directory(), hub = new HubTaskProviders(dir);
    await hub.update({ requestId: "r1", providers: [provider] });
    const result = await hub.taskRun({ providerId: "board", id: "T-0121" });
    expect(result.run?.transcript).toHaveLength(400);
    expect(result.run?.transcript[0]).toMatchObject({ text: "part-50" });
    expect(result.run?.pending).toEqual({ kind: "permission", id: "per_2", action: "bash", resources: ["rm -rf tmp"], message: "允许执行？" });
  });

  it("maps every task action to the tracker endpoints and returns the updated task", async () => {
    const requests: Array<{ url: string; method: string; body?: unknown; auth?: string }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (init?.method && init.method !== "GET") {
        requests.push({ url: target, method: init.method, body: init.body ? JSON.parse(String(init.body)) : undefined, auth: new Headers(init.headers).get("authorization") ?? undefined });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (target.includes("/api/tasks/T-0120?")) return new Response(JSON.stringify({
        id: "T-0120", title: "更新后的任务", status: "review", priorityLabel: "P1", body: "说明", result: "结果",
        device: "local-box", project: "portal", updated_at: "2026-12-25T01:00:00.000Z", tags: ["a"],
        events: [{ actor: "owner", action: "done", detail: "通过", at: "2026-12-25T01:00:00.000Z" }],
        events_total: 1, events_truncated: false,
      }), { status: 200 });
      return new Response("{}", { status: 404 });
    }));
    const dir = await directory(), hub = new HubTaskProviders(dir);
    await hub.update({ requestId: "r1", providers: [provider] });
    const cases: Array<{ action: TaskProviderAction; suffix: string; method: string; body?: unknown }> = [
      { action: { type: "answer", text: "继续修复" }, suffix: "/answer", method: "POST", body: { text: "继续修复" } },
      { action: { type: "comment", text: "备注" }, suffix: "/comment", method: "POST", body: { text: "备注" } },
      { action: { type: "transition", action: "done", note: "验收通过" }, suffix: "/done", method: "POST", body: { note: "验收通过" } },
      { action: { type: "transition", action: "reopen" }, suffix: "/reopen", method: "POST", body: {} },
      { action: { type: "transition", action: "release" }, suffix: "/release", method: "POST", body: {} },
      { action: { type: "interact", kind: "form", payload: { formID: "frm_1", answer: { choice: "a" } } }, suffix: "/interact", method: "POST", body: { kind: "form", payload: { formID: "frm_1", answer: { choice: "a" } } } },
      { action: { type: "interact", kind: "permission", payload: { requestID: "per_1", decision: "always" } }, suffix: "/interact", method: "POST", body: { kind: "permission", payload: { requestID: "per_1", decision: "always" } } },
      { action: { type: "interact", kind: "prompt", payload: { text: "还有一点" } }, suffix: "/interact", method: "POST", body: { kind: "prompt", payload: { text: "还有一点" } } },
      { action: { type: "interact", kind: "interrupt", payload: { mode: "release" } }, suffix: "/interact", method: "POST", body: { kind: "interrupt", payload: { mode: "release" } } },
      { action: { type: "stop", mode: "cancel" }, suffix: "/stop", method: "POST", body: { mode: "cancel" } },
      { action: { type: "claim" }, suffix: "/claim", method: "POST", body: { actor: "tarobird" } },
      { action: { type: "claim", bot: "worker-b" }, suffix: "/claim", method: "POST", body: { bot: "worker-b", actor: "worker-b" } },
      { action: { type: "update", patch: { title: "新标题", due: "2026-12-31", priority: "P1", tags: ["a", "b"], bot: "worker-b", hidden: true, result: "完成" } }, suffix: "", method: "PATCH", body: { title: "新标题", due_at: "2026-12-31", priority: "P1", tags: ["a", "b"], bot: "worker-b", hidden: true, result: "完成" } },
      { action: { type: "update", patch: { estMinutes: 45, cycle: "interval", cycleInterval: 2, device: "local-box", project: "portal" } }, suffix: "", method: "PATCH", body: { est_minutes: 45, cycle: "interval", cycle_interval: 2, device: "local-box", project: "portal" } },
    ];
    for (const testCase of cases) {
      requests.length = 0;
      const result = await hub.taskAction({ providerId: "board", id: "T-0120", action: testCase.action });
      expect(result.task).toMatchObject({ id: "T-0120", title: "更新后的任务", status: "review", priority: "P1", result: "结果" });
      expect(result.events).toHaveLength(1);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ url: `${provider.baseUrl}/api/tasks/T-0120${testCase.suffix}`, method: testCase.method, auth: "Bearer secret-token" });
      expect(requests[0]!.body).toEqual(testCase.body);
    }
  });

  it("maps tracker action failures and missing providers to HubError codes", async () => {
    const status = { code: 400, body: { error: "任务不在执行中" } };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(status.body), { status: status.code })));
    const dir = await directory(), hub = new HubTaskProviders(dir);
    await hub.update({ requestId: "r1", providers: [provider] });
    await expect(hub.taskAction({ providerId: "board", id: "T-0120", action: { type: "answer", text: "x" } })).rejects.toMatchObject({ code: "task_provider_rejected", message: expect.stringContaining("任务不在执行中") });
    status.code = 401;
    await expect(hub.taskAction({ providerId: "board", id: "T-0120", action: { type: "answer", text: "x" } })).rejects.toMatchObject({ code: "task_provider_unauthorized" });
    status.code = 404;
    await expect(hub.taskRun({ providerId: "board", id: "T-0120" })).rejects.toMatchObject({ code: "task_provider_not_found" });
    await expect(hub.taskRun({ providerId: "missing", id: "T-0120" })).rejects.toMatchObject({ code: "task_provider_not_found" });
    await hub.update({ requestId: "r2", providers: [{ ...provider, enabled: false }] });
    await expect(hub.taskRun({ providerId: "board", id: "T-0120" })).rejects.toMatchObject({ code: "task_provider_disabled" });
    await expect(hub.taskAction({ providerId: "board", id: "T-0120", action: { type: "claim" } })).rejects.toMatchObject({ code: "task_provider_disabled" });
  });

  it("advertises the actions capability and serves owner-only run/action routes with strict validation", async () => {
    const originalFetch = globalThis.fetch.bind(globalThis);
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (init?.method === "POST" && target.includes("/api/tasks/T-0120/answer")) {
        calls.push({ url: target, method: "POST", body: JSON.parse(String(init.body)) });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (init?.method === "POST" && target.endsWith("/api/tasks/T-0120/attachments")) return new Response(JSON.stringify({ id: "9", task_id: "T-0120", name: "a.txt", mime: "text/plain", size: 1, created_at: "2026-12-25T00:00:00.000Z", created_by: "tarobird" }), { status: 201 });
      if (target.endsWith("/api/tasks/T-0120/attachments/9") && init?.method === "DELETE") return new Response(JSON.stringify({ ok: true }), { status: 200 });
      if (target.endsWith("/api/tasks/T-0120/attachments/9")) return new Response("x", { status: 200, headers: { "content-type": "text/plain" } });
      if (target.endsWith("/api/tasks/T-0120/run")) return new Response(JSON.stringify({ run: { status: "running", transcript: [{ t: "text", text: "运行中", done: true }] }, alive: true, tail: "运行中" }), { status: 200 });
      if (target.includes("/api/tasks/T-0120?")) return new Response(JSON.stringify({ id: "T-0120", title: "路由测试", status: "review", priorityLabel: "P2", body: "", result: "", tags: [], events: [], events_total: 0, events_truncated: false }), { status: 200 });
      return new Response("{}", { status: 404 });
    }));
    expect(SERVER_CAPABILITIES).toContain("tasks.providers.actions.v1");
    expect(SERVER_CAPABILITIES).toContain("tasks.providers.mirror.v1");
    const root = await mkdtemp(path.join(os.tmpdir(), "task-routes-"));
    const hub = await HubServer.start({ stateDir: root });
    const device = testDevice("route-device");
    await bootstrapTrusted(hub.auth, deviceFields(device));
    const { token } = await loginFor(hub.auth, device);
    const api = async (route: string, init?: { method?: string; body?: unknown }) => {
      const response = await originalFetch(`${hub.url}${route}`, {
        method: init?.method ?? "GET",
        headers: { authorization: `Bearer ${token}`, ...(init?.body === undefined ? {} : { "content-type": "application/json" }) },
        body: init?.body === undefined ? undefined : JSON.stringify(init.body),
      });
      const body = await response.json().catch(() => undefined) as Record<string, any>;
      return { status: response.status, body };
    };
    try {
      const settings = await api("/api/task-providers/settings", { method: "PUT", body: { requestId: "r1", providers: [provider] } });
      expect(settings.status).toBe(200);
      expect(JSON.stringify(settings.body)).not.toContain(provider.token);
      const mirrored = await api("/api/task-providers/mirror?providerId=board");
      expect(mirrored.status).toBe(200);
      expect(mirrored.body.provider).toMatchObject({ id: "board", kind: "todolist", baseUrl: provider.baseUrl, token: provider.token, enabled: true, defaultPriority: "P2" });
      expect((await api("/api/task-providers/mirror?providerId=missing")).status).toBe(404);
      expect((await api("/api/task-providers/mirror?extra=1")).status).toBe(400);
      expect((await api("/api/task-providers/mirror?providerId=")).status).toBe(400);
      const run = await api("/api/task-providers/task/run?providerId=board&id=T-0120");
      expect(run.status).toBe(200);
      expect(run.body.providerId).toBe("board");
      expect(run.body.run.transcript).toHaveLength(1);
      const action = await api("/api/task-providers/task/action", { method: "POST", body: { providerId: "board", id: "T-0120", action: { type: "answer", text: "继续" } } });
      expect(action.status).toBe(200);
      expect(action.body.task.id).toBe("T-0120");
      expect(calls).toEqual([{ url: `${provider.baseUrl}/api/tasks/T-0120/answer`, method: "POST", body: { text: "继续" } }]);
      const upload = await api("/api/task-providers/task/attachment", { method: "POST", body: { providerId: "board", id: "T-0120", name: "a.txt", mime: "text/plain", data: "eA==" } });
      expect(upload.status).toBe(200);
      expect(upload.body.attachment).toMatchObject({ id: "9", taskId: "T-0120", name: "a.txt", mime: "text/plain" });
      const download = await api("/api/task-providers/task/attachment?providerId=board&id=T-0120&attachmentId=9");
      expect(download.status).toBe(200);
      expect(download.body).toMatchObject({ providerId: "board", taskId: "T-0120", attachmentId: "9", data: "eA==", size: 1 });
      const removed = await api("/api/task-providers/task/attachment?providerId=board&id=T-0120&attachmentId=9", { method: "DELETE" });
      expect(removed.status).toBe(200);
      expect(removed.body).toEqual({ ok: true });
      expect((await api("/api/task-providers/task/attachment?providerId=board&id=T-0120&attachmentId=../../x")).status).toBe(400);
      expect((await api("/api/task-providers/task/attachment", { method: "POST", body: { providerId: "board", id: "T-0120", name: "a.txt", data: "not base64!" } })).status).toBe(400);
      expect((await api("/api/task-providers/task/attachment", { method: "POST", body: { providerId: "board", id: "T-0120", name: "", data: "eA==" } })).status).toBe(400);
      // Strict query/body validation.
      expect((await api("/api/task-providers/task/run?providerId=board&id=T-0120&extra=1")).status).toBe(400);
      expect((await api("/api/task-providers/task/run?providerId=board")).status).toBe(400);
      expect((await api("/api/task-providers/task/run?providerId=bad!&id=T-0120")).status).toBe(400);
      expect((await api("/api/task-providers/task/action", { method: "POST", body: { providerId: "board", id: "T-0120", action: { type: "answer", text: "x".repeat(20001) } } })).status).toBe(400);
      expect((await api("/api/task-providers/task/action", { method: "POST", body: { providerId: "board", id: "T-0120", action: { type: "stop", mode: "other" } } })).status).toBe(400);
      expect((await api("/api/task-providers/task/action", { method: "POST", body: { providerId: "board", id: "T-0120", action: { type: "update", patch: {} } } })).status).toBe(400);
      expect((await api("/api/task-providers/task/action", { method: "POST", body: { providerId: "board", id: "T-0120", action: { type: "answer", text: "ok" }, extra: true } })).status).toBe(400);
      // Missing or disabled provider.
      expect((await api("/api/task-providers/task/run?providerId=missing&id=T-0120")).status).toBe(404);
      expect((await api("/api/task-providers/settings", { method: "PUT", body: { requestId: "r2", providers: [{ ...provider, enabled: false }] } })).status).toBe(200);
      expect((await api("/api/task-providers/task/run?id=T-0120")).status).toBe(404);
      expect((await api("/api/task-providers/task/action", { method: "POST", body: { providerId: "board", id: "T-0120", action: { type: "claim" } } })).status).toBe(409);
      // Owner only.
      await hub.store.db.run("UPDATE users SET role='member' WHERE id='owner'");
      expect((await api("/api/task-providers/task/run?providerId=board&id=T-0120")).status).toBe(403);
      expect((await api("/api/task-providers/mirror?providerId=board")).status).toBe(403);
      expect((await api("/api/task-providers/task/action", { method: "POST", body: { providerId: "board", id: "T-0120", action: { type: "answer", text: "ok" } } })).status).toBe(403);
      expect((await api("/api/task-providers/task/attachment?providerId=board&id=T-0120&attachmentId=9")).status).toBe(403);
      expect((await api("/api/task-providers/task/attachment", { method: "POST", body: { providerId: "board", id: "T-0120", name: "a.txt", data: "eA==" } })).status).toBe(403);
    } finally {
      await hub.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("target matching", () => {
  const catalog: TaskProviderCatalog = {
    providers: [], targetProviderId: "board", fetchedAt: 0,
    devices: [{ kind: "device", slug: "srv-deepin-97", name: "深度 97", aliases: ["97"], note: "跳板", devices: [] }],
    projects: [
      { kind: "project", slug: "tarobird", name: "TaroBird", aliases: ["tb"], note: "桌面端", devices: ["srv-deepin-97"] },
      { kind: "project", slug: "todolist", name: "任务看板", aliases: [], note: "", devices: ["pi-berry"] },
    ],
  };

  it("matches slugs, aliases and notes, preferring exact hits", () => {
    expect(matchTaskTargets(catalog, "97").devices.map(target => target.slug)).toEqual(["srv-deepin-97"]);
    expect(matchTaskTargets(catalog, "tb").projects.map(target => target.slug)).toEqual(["tarobird"]);
    expect(matchTaskTargets(catalog, "桌面").projects.map(target => target.slug)).toEqual(["tarobird"]);
    expect(matchTaskTargets(catalog, "zzz").projects).toEqual([]);
  });

  it("narrows projects to the picked device", () => {
    expect(matchTaskTargets(catalog, "", "srv-deepin-97").projects.map(target => target.slug)).toEqual(["tarobird"]);
    expect(matchTaskTargets(catalog, "", "pi-berry").projects.map(target => target.slug)).toEqual(["todolist"]);
  });

  it("requires every word to match", () => {
    expect(matchTaskTargets(catalog, "taro 桌面").projects.map(target => target.slug)).toEqual(["tarobird"]);
    expect(matchTaskTargets(catalog, "taro 跳板").projects).toEqual([]);
  });

  it("finds the local machine by 本机 and never truncates the list", () => {
    const many = Array.from({ length: 12 }, (_, at) => ({
      kind: "device" as const, slug: `srv-${String(at).padStart(2, "0")}`, name: "", aliases: [] as string[],
      note: "", devices: [] as string[], local: false,
    }));
    many.push({ kind: "device", slug: "win-t2530j3", name: "小星", aliases: ["联想", "福瑞"], note: "", devices: [], local: true });
    const wide: TaskProviderCatalog = { providers: [], targetProviderId: "board", fetchedAt: 0, devices: many, projects: [] };
    expect(matchTaskTargets(wide, "本机").devices.map(target => target.slug)).toEqual(["win-t2530j3"]);
    expect(matchTaskTargets(wide, "联想").devices.map(target => target.slug)).toEqual(["win-t2530j3"]);
    // Thirteen devices, all of them, with the local machine first.
    expect(matchTaskTargets(wide, "").devices).toHaveLength(13);
    expect(matchTaskTargets(wide, "").devices[0].slug).toBe("win-t2530j3");
  });
});

describe("natural-language task proposals", () => {
  const catalog: TaskProviderCatalog = {
    providers: [], targetProviderId: "board", fetchedAt: 0,
    devices: [
      { kind: "device", slug: "local-box", name: "Local Box", aliases: [], note: "", devices: [], local: true },
      { kind: "device", slug: "srv-alpha", name: "Alpha 服务器", aliases: ["alpha", "阿尔法"], note: "测试机", devices: [], local: false },
      { kind: "device", slug: "srv-beta", name: "Beta 服务器", aliases: ["beta"], note: "", devices: [], local: false },
    ],
    projects: [
      { kind: "project", slug: "billing", name: "计费系统", aliases: ["bill"], note: "", devices: ["local-box", "srv-alpha"] },
      { kind: "project", slug: "portal", name: "门户站点", aliases: ["portal"], note: "", devices: ["srv-beta"] },
      { kind: "project", slug: "billing-report", name: "计费报表", aliases: ["报告"], note: "", devices: ["srv-alpha"] },
    ],
  };

  it("matches device and project from a sentence and strips them from the title", () => {
    const proposals = proposeTaskDrafts(catalog, "请帮我在 Alpha 服务器上修复 billing 的登录问题");
    expect(proposals[0]).toMatchObject({ device: { slug: "srv-alpha" }, project: { slug: "billing" } });
    expect(proposals[0].title).toBe("修复登录问题");
  });

  it("ranks several compatible alternatives and keeps the local machine as a fallback", () => {
    const proposals = proposeTaskDrafts(catalog, "把 billing 的登录问题修一下");
    expect(proposals).toHaveLength(3);
    expect(new Set(proposals.map(proposal => proposal.key)).size).toBe(3);
    expect(proposals[0].project?.slug).toBe("billing");
    expect(["local-box", "srv-alpha"]).toContain(proposals[0].device?.slug);
    for (const proposal of proposals) {
      if (proposal.project?.devices.length && proposal.device) {
        expect(proposal.project.devices).toContain(proposal.device.slug);
      }
    }
    expect(proposals.some(proposal => proposal.project?.slug === "billing-report")).toBe(true);
  });

  it("falls back to the local device and uses a clarification only for matching", () => {
    expect(proposeTaskDrafts(catalog, "修复登录问题")).toEqual([
      expect.objectContaining({ device: expect.objectContaining({ slug: "local-box" }), title: "修复登录问题", score: 0 }),
    ]);
    expect(proposeTaskDrafts(catalog, "修复登录问题")[0].project).toBeUndefined();
    const clarified = proposeTaskDrafts(catalog, "修复登录问题", { extraText: "在 portal 上做" });
    expect(clarified[0]).toMatchObject({ device: { slug: "srv-beta" }, project: { slug: "portal" }, title: "修复登录问题" });
  });

  it("keeps an explicitly named device and project pair even if the board has no registered link", () => {
    const proposals = proposeTaskDrafts(catalog, "在 srv-beta 上修复 billing 的问题");
    expect(proposals[0]).toMatchObject({ device: { slug: "srv-beta" }, project: { slug: "billing" } });
  });

  it("keeps short non-name slug parts such as task inside a command in the title", () => {
    const expanded: TaskProviderCatalog = {
      ...catalog,
      projects: [...catalog.projects, { kind: "project", slug: "gantt-task-react", name: "Gantt", aliases: [], note: "", devices: [] }],
    };
    const proposals = proposeTaskDrafts(expanded, "给 billing 加个 /task 说明");
    expect(proposals[0].project?.slug).toBe("billing");
    expect(proposals[0].title).toBe("加个 /task 说明");
  });

  it("matches local synonyms and returns no proposal when no target exists", () => {
    const proposals = proposeTaskDrafts(catalog, "帮我在本机修复 billing 登录");
    expect(proposals[0]).toMatchObject({ device: { slug: "local-box" }, project: { slug: "billing" }, title: "修复登录" });
    expect(proposeTaskDrafts({ providers: [], targetProviderId: null, fetchedAt: 0, devices: [], projects: [] }, "修个东西")).toEqual([]);
  });

  it("bounds the title but keeps the whole sentence available separately", () => {
    const long = "修".repeat(260);
    expect(taskTitleFromDescription(long)).toHaveLength(200);
  });
});
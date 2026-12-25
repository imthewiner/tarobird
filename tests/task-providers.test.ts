import { mkdtemp, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HubTaskProviders } from "../src/hub/task-providers.js";
import { matchTaskTargets, proposeTaskDrafts, taskTitleFromDescription } from "../client/src/task-providers.js";
import type { TaskProviderCatalog } from "../src/client-protocol/task-providers.js";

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
      expect(body).toMatchObject({ title: "把 todolist 部署到 97", device: "srv-deepin-97", project: "tarobird", priority: "P2" });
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
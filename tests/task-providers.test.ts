import { mkdtemp, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HubTaskProviders } from "../src/hub/task-providers.js";
import { matchTaskTargets, proposeTaskDrafts, taskTitleFromDescription } from "../client/src/task-providers.js";
import type { TaskProviderCatalog } from "../src/client-protocol/task-providers.js";

async function directory(): Promise<string> { return mkdtemp(path.join(os.tmpdir(), "task-providers-")); }

const provider = { id: "board", kind: "todolist" as const, name: "任务看板", baseUrl: "http://127.0.0.1:8420", token: "secret-token", enabled: true, defaultPriority: "P2" as const };

function board(overrides: { tasks?: (body: unknown) => Response; unauthorized?: boolean } = {}) {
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
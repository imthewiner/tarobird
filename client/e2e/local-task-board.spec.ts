import { test, expect } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";

test.use({ serviceWorkers: "block" });

type BoardTask = {
  id: string; title: string; body: string; result: string; status: string; priority: number;
  priorityLabel: string; device: string; project: string; bot: string; owner: string;
  finished_by: string; hidden: number; attempts: number; due_at: string; est_minutes: number;
  cycle: string; cycle_interval: number; created_by: string; tags: string[];
  created_at: string; updated_at: string; claimed_at: string;
};

async function startBoard(): Promise<{ server: Server; baseUrl: string; tasks: Map<string, BoardTask>; requests: Array<{ method: string; path: string; authorization?: string; body?: any }> }> {
  const now = "2026-12-27T08:00:00.000Z";
  const requests: Array<{ method: string; path: string; authorization?: string; body?: any }> = [];
  const tasks = new Map<string, BoardTask>();
  const row = (overrides: Partial<BoardTask> & { id: string; title: string }): BoardTask => ({
    body: "说明", result: "", status: "todo", priority: 2, priorityLabel: "P2",
    device: "local-box", project: "portal", bot: "worker-a", owner: "", finished_by: "",
    hidden: 0, attempts: 0, due_at: "", est_minutes: 0, cycle: "once", cycle_interval: 0,
    created_by: "owner", tags: ["移动端"], created_at: now, updated_at: now, claimed_at: "",
    ...overrides,
  });
  tasks.set("T-0133", row({ id: "T-0133", title: "手机端离线发任务", status: "doing", attempts: 1, claimed_at: now }));

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const method = request.method ?? "GET";
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
    };
    for (const [name, value] of Object.entries(cors)) response.setHeader(name, value);
    if (method === "OPTIONS") { response.statusCode = 204; response.end(); return; }
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) as Record<string, any> : undefined;
      const authorization = request.headers.authorization;
      if (url.pathname.startsWith("/api/")) {
        requests.push({ method, path: url.pathname, ...(authorization ? { authorization } : {}), ...(body ? { body } : {}) });
      }
      response.setHeader("content-type", "application/json");
      if (authorization !== "Bearer board-token") {
        response.statusCode = 401;
        response.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      if (url.pathname === "/api/devices") {
        response.end(JSON.stringify([{ slug: "local-box", name: "本机", aliases: "local", note: "", local: 1 }]));
        return;
      }
      if (url.pathname === "/api/projects") {
        response.end(JSON.stringify([{ slug: "portal", name: "门户", devices: ["local-box"], aliases: "portal" }]));
        return;
      }
      if (url.pathname === "/api/tasks" && method === "GET") {
        const includeHidden = url.searchParams.get("hidden") === "all";
        const list = [...tasks.values()].filter(task => includeHidden || !task.hidden);
        const runs: Record<string, unknown> = {};
        for (const task of list) if (task.status === "doing") runs[task.id] = { status: "running", bot: task.bot, last_line: "正在处理", elapsed_seconds: 12, idle_seconds: 1, changed_count: 1 };
        response.end(JSON.stringify({ tasks: list, stats: { total: list.length, by_status: {}, hidden: [...tasks.values()].filter(task => task.hidden).length, overdue: 0, bots: 1 }, runs }));
        return;
      }
      if (url.pathname === "/api/tasks" && method === "POST") {
        const id = `T-${140 + tasks.size}`;
        const task = row({ id, title: String(body?.title ?? ""), body: String(body?.body ?? ""), device: String(body?.device ?? ""), project: String(body?.project ?? ""), tags: [] });
        tasks.set(id, task);
        response.statusCode = 201;
        response.end(JSON.stringify(task));
        return;
      }
      const detail = url.pathname.match(/^\/api\/tasks\/([^/]+)$/);
      if (detail && method === "PATCH") {
        const task = tasks.get(decodeURIComponent(detail[1]!));
        if (!task) { response.statusCode = 404; response.end(JSON.stringify({ error: "missing" })); return; }
        if (typeof body?.hidden === "boolean") task.hidden = body.hidden ? 1 : 0;
        if (typeof body?.title === "string") task.title = body.title;
        response.end(JSON.stringify(task));
        return;
      }
      if (detail && method === "GET") {
        const task = tasks.get(decodeURIComponent(detail[1]!));
        if (!task) { response.statusCode = 404; response.end(JSON.stringify({ error: "missing" })); return; }
        response.end(JSON.stringify({
          ...task,
          events: [{ actor: "owner", action: "create", detail: "创建任务", at: now }],
          events_total: 1, events_truncated: false, attachments: [],
        }));
        return;
      }
      const run = url.pathname.match(/^\/api\/tasks\/([^/]+)\/run$/);
      if (run && method === "GET") {
        response.end(JSON.stringify({ run: { status: "running", bot: "worker-a", last_line: "正在处理", transcript: [{ t: "text", text: "处理中", done: true }] }, alive: true, idle_seconds: 1, tail: "日志" }));
        return;
      }
      response.statusCode = 404;
      response.end(JSON.stringify({ error: "not found" }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { server, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, tasks, requests };
}

test("unpaired desktop and phone clients can configure, list and publish tasks directly", async ({ page, browser }) => {
  const board = await startBoard();
  const root = await mkdtemp(path.join(os.tmpdir(), "local-tasks-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  try {
    await page.goto(hub.url);
    const entry = page.locator(".pairing-local-tasks-entry");
    await expect(entry).toBeVisible();
    await entry.click();
    const dialog = page.getByRole("dialog", { name: "外部任务", exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("配置本机直连任务源");
    await dialog.getByRole("button", { name: "添加任务源", exact: true }).click();
    await dialog.getByLabel("名称", { exact: true }).fill("任务看板");
    await dialog.getByLabel("地址", { exact: true }).fill(board.baseUrl);
    await dialog.getByLabel("令牌", { exact: true }).fill("board-token");
    await dialog.getByRole("button", { name: "保存", exact: true }).click();

    await expect(dialog.locator(".task-board-card").filter({ hasText: "手机端离线发任务" })).toContainText("正在处理");
    expect(board.requests.some(request => request.path === "/api/tasks" && request.authorization === "Bearer board-token")).toBe(true);

    await dialog.getByRole("button", { name: "新建任务", exact: true }).click();
    await dialog.getByLabel("标题", { exact: true }).fill("离线发布任务");
    await dialog.getByRole("button", { name: "创建任务", exact: true }).click();
    await expect(dialog).toContainText("已创建任务");
    await expect(dialog.locator(".task-board-card").filter({ hasText: "离线发布任务" })).toBeVisible();
    expect(board.requests.find(request => request.method === "POST" && request.path === "/api/tasks")?.body).toMatchObject({ title: "离线发布任务", priority: "P2" });

    // Reloading with the board unreachable still shows the cached tasks on the
    // unpaired client, without any Host connection.
    await page.route(`${board.baseUrl}/**`, route => route.abort());
    await page.reload();
    await expect(entry).toBeVisible();
    await expect(entry).toContainText("外部任务");
    await entry.click();
    await expect(dialog.locator(".task-board-card").filter({ hasText: "手机端离线发任务" })).toBeVisible();
    await expect(dialog.locator(".task-board-card").filter({ hasText: "离线发布任务" })).toBeVisible();

    // The same device-local source is available in a phone-width page.
    const phoneContext = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: "zh-CN", hasTouch: true });
    const phone = await phoneContext.newPage();
    try {
      await phone.goto(hub.url);
      const phoneEntry = phone.locator(".pairing-local-tasks-entry");
      await expect(phoneEntry).toBeVisible();
      await phoneEntry.click();
      const phoneDialog = phone.getByRole("dialog", { name: "外部任务", exact: true });
      await expect(phoneDialog).toBeVisible();
      await phoneDialog.getByRole("button", { name: "添加任务源", exact: true }).click();
      await phoneDialog.getByLabel("名称", { exact: true }).fill("任务看板");
      await phoneDialog.getByLabel("地址", { exact: true }).fill(board.baseUrl);
      await phoneDialog.getByLabel("令牌", { exact: true }).fill("board-token");
      await phoneDialog.getByRole("button", { name: "保存", exact: true }).click();
      await expect(phoneDialog.locator(".task-board-card").filter({ hasText: "手机端离线发任务" })).toBeVisible();

      // Selecting a device or project from the phone dropdown must fill the
      // input and reach the dispatched task payload.
      await phoneDialog.getByRole("button", { name: "新建任务", exact: true }).click();
      await phoneDialog.getByLabel("标题", { exact: true }).fill("手机选择目标发布");
      const deviceInput = phoneDialog.getByRole("combobox", { name: "设备", exact: true });
      await deviceInput.click();
      await expect(deviceInput).toHaveAttribute("aria-expanded", "true");
      await expect(phoneDialog.getByRole("option", { name: /本机/ })).toBeVisible();
      await phoneDialog.getByRole("option", { name: /本机/ }).tap();
      await expect(deviceInput).toHaveValue("local-box");
      const projectInput = phoneDialog.getByRole("combobox", { name: "项目", exact: true });
      await projectInput.click();
      await phoneDialog.getByRole("option", { name: /门户/ }).tap();
      await expect(projectInput).toHaveValue("portal");
      await expect(deviceInput).toHaveValue("local-box");
      await phoneDialog.getByRole("button", { name: "创建任务", exact: true }).click();
      await expect(phoneDialog).toContainText("已创建任务");
      await expect(phoneDialog.locator(".task-board-card").filter({ hasText: "手机选择目标发布" })).toContainText("local-box");
      expect(board.requests.find(request => request.method === "POST" && request.path === "/api/tasks" && request.body?.title === "手机选择目标发布")?.body)
        .toMatchObject({ title: "手机选择目标发布", device: "local-box", project: "portal" });
    } finally {
      await phoneContext.close();
    }
  } finally {
    await hub.close();
    const closed = new Promise<void>(resolve => board.server.close(() => resolve()));
    board.server.closeAllConnections();
    await closed;
    await rm(root, { recursive: true, force: true });
  }
});

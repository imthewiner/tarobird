import { preparePairing } from "./fixtures/pairing-invite.js";
import { test, expect } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { hashSecret } from "../../src/hub/auth.js";
import { attachGateway } from "../../src/gateway/service.js";
import type { GatewayChannel } from "../../src/gateway/channel.js";
import { createCoreServiceRuntime } from "../../src/core/runtime.js";

test.use({ serviceWorkers: "block" });

const now = "2026-12-25T08:22:20.251Z";

async function startBoard(): Promise<{ server: Server; baseUrl: string }> {
  const tasks = [
    { id: "T-0117", title: "外部任务显示验证", body: "把外部任务列表集成到桌面端，并用独立样式与对话区分。", result: "待最终验证", status: "doing", priority: 2, priorityLabel: "P2", device: "local-box", project: "portal", owner: "worker-a", attempts: 1, hidden: 0, tags: ["界面"], created_at: now, updated_at: now, claimed_at: now },
    { id: "T-0118", title: "补一条外部任务说明", body: "补齐隐藏与恢复显示验证。", result: "", status: "todo", priority: 1, priorityLabel: "P1", device: "local-box", project: "portal", owner: "", attempts: 0, hidden: 0, tags: [], created_at: now, updated_at: now, claimed_at: "" },
  ];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const method = request.method ?? "GET";
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) as Record<string, any> : undefined;
      response.setHeader("content-type", "application/json");
      if (url.pathname === "/api/devices") {
        response.end(JSON.stringify([{ slug: "local-box", name: "本机", aliases: "local", note: "", local: 1 }]));
        return;
      }
      if (url.pathname === "/api/projects") {
        response.end(JSON.stringify([{ slug: "portal", name: "????", devices: ["local-box"], aliases: "tb" }]));
        return;
      }
      if (url.pathname === "/api/tasks" && method === "GET") {
        const includeHidden = url.searchParams.get("hidden") === "all";
        const visible = includeHidden ? tasks : tasks.filter(task => !task.hidden);
        const hidden = tasks.filter(task => task.hidden).length;
        response.end(JSON.stringify({
          tasks: visible,
          stats: { total: visible.length, by_status: { doing: 1, todo: 1 }, hidden, overdue: 0, bots: 1 },
          runs: { "T-0117": { status: "running", bot: "worker-a", started_at: now, last_line: "shell 运行中", elapsed_seconds: 125, idle_seconds: 1, changed_count: 2, source: "client" } },
        }));
        return;
      }
      const detailMatch = url.pathname.match(/^\/api\/tasks\/(T-0117|T-0118)$/);
      if (detailMatch) {
        const task = tasks.find(item => item.id === detailMatch[1])!;
        if (method === "PATCH") {
          if (typeof body?.hidden === "boolean") task.hidden = body.hidden ? 1 : 0;
          response.end(JSON.stringify(task));
          return;
        }
        if (method === "GET") {
          response.end(JSON.stringify({
            ...task,
            events: [
              { actor: "owner", action: "create", detail: "创建任务", at: now },
              ...(task.id === "T-0117" ? [{ actor: "worker-a", action: "progress", detail: "正在验证任务列表样式", at: now }] : []),
            ],
            events_total: task.id === "T-0117" ? 42 : 1, events_truncated: task.id === "T-0117",
          }));
          return;
        }
      }
      if (url.pathname === "/api/tasks/T-0117/run" && method === "GET") {
        response.end(JSON.stringify({ run: { status: "running", bot: "worker-a", last_line: "shell 运行中" }, alive: true, idle_seconds: 1, source: "client", tail: "读取任务…\nshell 运行中" }));
        return;
      }
      response.statusCode = 404;
      response.end("{}");
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { server, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

test("external task board lists tracker tasks separately and shows live progress", async ({ page }) => {
  const board = await startBoard();
  const root = await mkdtemp(path.join(os.tmpdir(), "task-board-")), stateDir = path.join(root, "bot");
  await mkdir(stateDir);
  await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "claude", locale: "zh" }));
  await writeFile(path.join(root, "task-providers.json"), JSON.stringify({
    format: 1,
    providers: [{ id: "board", kind: "todolist", name: "任务看板", baseUrl: board.baseUrl, token: "board-token", enabled: true, defaultPriority: "P2" }],
    receipts: [],
  }));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  const secret = randomBytes(32).toString("base64url");
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES('bot','Claude',?,'claude')", [hashSecret(secret)]);
  let gateway: GatewayChannel | undefined;
  try {
    gateway = await attachGateway({ stateDir, url: hub.instanceUrl.replace("http", "ws") + "/instance", secret, botId: "bot", engine: "claude", runtime: createCoreServiceRuntime(), bridge: { handleAuthorizedMessage: async () => ({ text: "收到" }) } });
    await page.goto(hub.url); await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });

    await page.getByRole("button", { name: /工作台：/ }).click();
    await page.getByRole("button", { name: "外部任务", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "外部任务", exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("外部任务源 · 任务看板");
    await expect(dialog).toContainText("与本地对话分开显示");

    const doingCard = dialog.locator(".task-board-card").filter({ hasText: "外部任务显示验证" });
    await expect(doingCard).toContainText("进行中");
    await expect(doingCard).toContainText("P2");
    await expect(doingCard).toContainText("当前进度");
    await expect(doingCard).toContainText("shell 运行中");
    await expect(doingCard).toContainText("界面");
    const todoCard = dialog.locator(".task-board-card").filter({ hasText: "补一条外部任务说明" });
    await expect(todoCard).toContainText("待办");
    await expect(todoCard).toContainText("P1");

    await dialog.locator(".task-board-tab").filter({ hasText: "待办" }).click();
    await expect(dialog.locator(".task-board-card")).toHaveCount(1);
    await expect(todoCard).toBeVisible();
    await dialog.locator(".task-board-tab").filter({ hasText: "全部" }).click();
    await expect(dialog.locator(".task-board-card")).toHaveCount(2);

    await doingCard.click();
    await expect(dialog.getByRole("heading", { name: "外部任务显示验证", exact: true })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "隐藏任务", exact: true })).toBeDisabled();
    await expect(dialog).toContainText("实时进度");
    await expect(dialog).toContainText("读取任务…");
    await expect(dialog).toContainText("把外部任务列表集成到桌面端");
    await expect(dialog).toContainText("待最终验证");
    await expect(dialog).toContainText("正在验证任务列表样式");
    await dialog.getByRole("button", { name: "返回任务列表" }).click();
    await expect(dialog.locator(".task-board-card")).toHaveCount(2);

    // Hide from the detail view, find it again through "show hidden", then unhide.
    await todoCard.click();
    await expect(dialog.getByRole("heading", { name: "补一条外部任务说明", exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "隐藏任务", exact: true }).click();
    await expect(dialog.locator(".task-board-hidden-badge")).toContainText("已隐藏");
    await expect(dialog.getByRole("button", { name: "恢复显示", exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "返回任务列表" }).click();
    await expect(dialog.locator(".task-board-card")).toHaveCount(1);
    await dialog.getByRole("button", { name: "显示隐藏 1", exact: true }).click();
    await expect(dialog.locator(".task-board-card")).toHaveCount(2);
    await dialog.locator(".task-board-card").filter({ hasText: "补一条外部任务说明" }).click();
    await dialog.getByRole("button", { name: "恢复显示", exact: true }).click();
    await expect(dialog.getByRole("button", { name: "隐藏任务", exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "返回任务列表" }).click();

    await dialog.getByRole("button", { name: "关闭外部任务", exact: true }).click();
    await expect(dialog).toBeHidden();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await page.getByRole("button", { name: "我的", exact: true }).click();
    const mobileEntry = page.locator(".mh-cell").filter({ hasText: "外部任务" });
    await expect(mobileEntry).toBeVisible();
    await mobileEntry.click();
    const phoneDialog = page.getByRole("dialog", { name: "外部任务", exact: true });
    await expect(phoneDialog).toBeVisible();
    await expect(phoneDialog.locator(".task-board-card")).toHaveCount(2);
    await phoneDialog.getByRole("button", { name: "关闭外部任务", exact: true }).click();
    await expect(phoneDialog).toBeHidden();

    // The phone "+" menu opens the new-task form directly when a source is configured.
    const home = page.locator(".host-workspace:not([hidden]) .mobile-home");
    await home.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "消息", exact: true }).click();
    await home.getByRole("button", { name: "新建", exact: true }).click();
    await home.locator(".mh-create-menu").getByRole("menuitem", { name: "新建外部任务", exact: true }).click();
    const createBoardDialog = page.getByRole("dialog", { name: "外部任务", exact: true });
    await expect(createBoardDialog).toBeVisible();
    await expect(page.getByRole("dialog", { name: "新建任务", exact: true })).toBeVisible();
  } finally {
    await page.close();
    await gateway?.disconnect();
    await hub.close();
    await new Promise<void>(resolve => board.server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("phone new external task menu opens the task source setup when none is configured", async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "task-board-setup-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(hub.url);
    await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
    const home = page.locator(".host-workspace:not([hidden]) .mobile-home");
    await expect(home).toBeVisible();
    await home.getByRole("button", { name: "新建", exact: true }).click();
    await home.locator(".mh-create-menu").getByRole("menuitem", { name: "新建外部任务", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "外部任务", exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("尚未配置任务源");
    await expect(dialog.getByRole("button", { name: "添加任务源", exact: true })).toBeVisible();
    await expect(page.getByRole("dialog", { name: "新建任务", exact: true })).toHaveCount(0);

    // Saving a source from this setup page continues into the new-task form.
    await dialog.getByRole("button", { name: "添加任务源", exact: true }).click();
    await dialog.getByLabel("地址", { exact: true }).fill("http://127.0.0.1:1");
    await dialog.getByRole("button", { name: "保存", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "新建任务", exact: true })).toBeVisible();
  } finally {
    await page.close();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

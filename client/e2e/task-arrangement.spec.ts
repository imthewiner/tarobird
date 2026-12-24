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

type BoardTask = { title?: string; body?: string; device?: string; project?: string; priority?: string };

async function startBoard(): Promise<{ server: Server; baseUrl: string; tasks: BoardTask[] }> {
  const tasks: BoardTask[] = [];
  const server = createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/api/devices") {
      response.end(JSON.stringify([
        { slug: "local-box", name: "Local Box", aliases: "", note: "", local: 1 },
        { slug: "srv-alpha", name: "Alpha 服务器", aliases: "alpha", note: "" },
      ]));
      return;
    }
    if (request.url === "/api/projects") {
      response.end(JSON.stringify([
        { slug: "billing", name: "计费系统", aliases: "bill", note: "", devices: ["local-box", "srv-alpha"] },
      ]));
      return;
    }
    if (request.url === "/api/tasks" && request.method === "POST") {
      let raw = "";
      request.on("data", chunk => { raw += String(chunk); });
      request.on("end", () => {
        tasks.push(JSON.parse(raw) as BoardTask);
        response.end(JSON.stringify({ id: `T-${String(100 + tasks.length)}` }));
      });
      return;
    }
    response.statusCode = 404;
    response.end("{}");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { server, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, tasks };
}

test("natural-language task arrangement proposes targets and dispatches after confirmation", async ({ page }) => {
  const board = await startBoard();
  const root = await mkdtemp(path.join(os.tmpdir(), "task-arrange-")), stateDir = path.join(root, "bot");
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
    gateway = await attachGateway({ stateDir, url: hub.instanceUrl.replace("http", "ws") + "/instance", secret, botId: "bot", engine: "claude", runtime: createCoreServiceRuntime(), bridge: { handleAuthorizedMessage: async () => ({ text: "已收到" }) } });
    const conversation = await hub.store.createConversation("owner", ["bot"], "任务对话", "a");
    await page.goto(hub.url); await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
    await page.locator(".conversation-row").filter({ hasText: "任务对话" }).click();
    const field = page.getByRole("textbox", { name: "消息", exact: true });
    const panel = page.getByRole("region", { name: "安排任务到 任务看板", exact: true });

    // The description names both targets: they outrank the local-machine fallback.
    await field.fill("/task 请帮我在 Alpha 服务器上修复 billing 的登录问题");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect(panel).toBeVisible();
    const first = panel.getByRole("radio").first();
    const second = panel.getByRole("radio").nth(1);
    await expect(panel.getByRole("radio")).toHaveCount(2);
    await expect(first).toHaveAttribute("aria-checked", "true");
    await expect(first).toContainText("@Alpha 服务器 · srv-alpha");
    await expect(first).toContainText("@计费系统 · billing");
    await expect(first).toContainText("修复登录问题");
    await expect(second).toContainText("@Local Box · local-box（本机）");
    await expect(page.getByRole("textbox", { name: "消息", exact: true })).toHaveValue("");

    // Choosing an alternative and adding a clarification travels to the task body.
    await second.click();
    await expect(second).toHaveAttribute("aria-checked", "true");
    await panel.getByRole("textbox", { name: "补充说明（可选）", exact: true }).fill("顺便看日志");
    await panel.getByRole("button", { name: "确认下发", exact: true }).click();
    await expect(panel).toBeHidden();
    await expect(page.getByRole("status").filter({ hasText: "已提交到 任务看板：T-101" })).toBeVisible();
    expect(board.tasks[0]).toMatchObject({ title: "修复登录问题", device: "local-box", project: "billing", priority: "P2" });
    expect(board.tasks[0].body).toContain("请帮我在 Alpha 服务器上修复 billing 的登录问题");
    expect(board.tasks[0].body).toContain("补充说明：顺便看日志");

    // A bare request starts with the local fallback; the clarification adds a named target.
    await field.fill("/task 修复登录问题");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect(panel).toBeVisible();
    await expect(panel.getByRole("radio")).toHaveCount(1);
    await expect(panel.getByRole("radio").first()).toContainText("@Local Box · local-box（本机）");
    await panel.getByRole("textbox", { name: "补充说明（可选）", exact: true }).fill("在 alpha 上做 billing");
    await expect(panel.getByRole("radio").first()).toContainText("@Alpha 服务器 · srv-alpha");
    await expect(panel.getByRole("radio").first()).toContainText("@计费系统 · billing");
    await panel.getByRole("button", { name: "确认下发", exact: true }).click();
    await expect(panel).toBeHidden();
    await expect(page.getByRole("status").filter({ hasText: "已提交到 任务看板：T-102" })).toBeVisible();
    expect(board.tasks[1]).toMatchObject({ title: "修复登录问题", device: "srv-alpha", project: "billing" });
    expect(board.tasks[1].body).toContain("补充说明：在 alpha 上做 billing");

    expect((await hub.store.snapshot("owner", conversation.id)).messages).toHaveLength(0);
  } finally {
    await page.close();
    await gateway?.disconnect();
    await hub.close();
    await new Promise<void>(resolve => board.server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

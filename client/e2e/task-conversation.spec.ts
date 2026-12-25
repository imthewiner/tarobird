import { preparePairing } from "./fixtures/pairing-invite.js";
import { openSettings, closeSettings } from "./fixtures/settings.js";
import { test, expect, type Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { SERVER_CAPABILITIES } from "../../src/client-protocol/index.js";
import { hashSecret } from "../../src/hub/auth.js";
import { attachGateway } from "../../src/gateway/service.js";
import type { GatewayChannel } from "../../src/gateway/channel.js";
import { createCoreServiceRuntime } from "../../src/core/runtime.js";

test.use({ serviceWorkers: "block" });

type TranscriptPart = Record<string, unknown> & { t: string };
type Pending = Record<string, unknown> & { kind: string; id: string };

type BoardTask = {
  id: string;
  title: string;
  body: string;
  result: string;
  status: string;
  priority: number;
  device: string;
  project: string;
  bot: string;
  owner: string;
  tags: string[];
  transcript: TranscriptPart[];
  pending: Pending | null;
  runStatus: string;
  tail: string;
  sessionId: string;
  mode: string;
};

type BoardRequest = { path: string; method: string; body?: Record<string, any> };

function taskState(overrides: Partial<BoardTask> & { id: string; title: string }): BoardTask {
  return {
    body: "验证外部任务会话视图与会话操作。",
    result: "",
    status: "todo",
    priority: 2,
    device: "local-box",
    project: "portal",
    bot: "worker-a",
    owner: "",
    tags: ["界面"],
    transcript: [],
    pending: null,
    runStatus: "idle",
    tail: "",
    sessionId: "ses_fixture",
    mode: "session",
    ...overrides,
  };
}

async function startBoard(): Promise<{ server: Server; baseUrl: string; tasks: Map<string, BoardTask>; requests: BoardRequest[] }> {
  const requests: BoardRequest[] = [];
  const now = () => new Date().toISOString();
  const tasks = new Map<string, BoardTask>();
  tasks.set("T-0120", taskState({
    id: "T-0120", title: "外部任务会话验证", status: "doing", result: "",
    transcript: [
      { t: "user", text: "请检查登录入口", done: true },
      { t: "reason", text: "先查看路由和中间件", done: true },
      { t: "step", n: 1 },
      { t: "text", text: "已定位到两个问题。", done: true },
      { t: "tool", id: "call_1", name: "bash", status: "completed", input: { command: "git status" }, output: "clean" },
      { t: "question", id: "frm_1", title: "选择修复方案", fields: [{ key: "choice", title: "方案", options: [{ label: "方案 A", value: "a" }, { label: "方案 B", value: "b" }], custom: true }], state: "pending" },
      { t: "permission", id: "per_1", action: "edit", resources: ["src/login.ts"], message: "允许修改文件？", state: "pending" },
      { t: "error", message: "示例错误（已恢复）" },
    ],
    pending: { kind: "form", id: "frm_1", title: "选择修复方案", fields: [{ key: "choice", title: "方案", options: [{ label: "方案 A", value: "a" }, { label: "方案 B", value: "b" }], custom: true }] },
    runStatus: "waiting_input",
    tail: "正在等待表单回答",
  }));
  tasks.set("T-0121", taskState({ id: "T-0121", title: "待验收：提交并继续", status: "review", result: "已完成初版，等待选择方案。", transcript: [{ t: "text", text: "请选择方案后继续。", done: true }], runStatus: "review" }));
  tasks.set("T-0122", taskState({ id: "T-0122", title: "待验收：打回确认", status: "review", result: "初版需要确认。", transcript: [], runStatus: "review" }));
  tasks.set("T-0123", taskState({ id: "T-0123", title: "待验收：通过和重开", status: "review", result: "可以验收。", transcript: [], runStatus: "review" }));
  tasks.set("T-0124", taskState({ id: "T-0124", title: "历史运行日志回退", status: "done", result: "任务已完成。", transcript: [], runStatus: "succeeded", tail: "回退日志\n第二行" }));

  const row = (task: BoardTask) => ({
    id: task.id, title: task.title, body: task.body, result: task.result,
    priority: task.priority, priorityLabel: `P${task.priority}`, status: task.status,
    device: task.device, project: task.project, bot: task.bot, owner: task.owner, finished_by: "",
    hidden: 0, attempts: 1, due_at: "", tags: task.tags,
    created_at: "2026-12-25T08:00:00.000Z", updated_at: "2026-12-25T08:22:20.251Z", claimed_at: task.status === "todo" ? "" : "2026-12-25T08:02:00.000Z",
  });
  const runPayload = (task: BoardTask) => ({
    run: {
      status: task.runStatus, bot: task.bot, session_id: task.sessionId, mode: task.mode,
      started_at: "2026-12-25T08:02:01.000Z", workdir: "/work/tarobird", changed_files: ["src/login.ts"],
      last_line: task.tail || "等待输出", transcript: task.transcript, pending: task.pending ?? undefined,
      waiting_input: !!task.pending,
    },
    alive: task.status === "doing", idle_seconds: 1, source: "client", tail: task.tail,
  });

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    response.setHeader("content-type", "application/json");
    const method = request.method ?? "GET";
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) as Record<string, any> : undefined;
      const record = () => { requests.push({ path: url.pathname, method, body }); };
      if (url.pathname === "/api/devices") { response.end(JSON.stringify([{ slug: "local-box", name: "本机", aliases: "local", note: "", local: 1 }])); return; }
      if (url.pathname === "/api/projects") { response.end(JSON.stringify([{ slug: "portal", name: "门户", devices: ["local-box"], aliases: "portal" }])); return; }
      if (url.pathname === "/api/tasks" && method === "GET") {
        const list = [...tasks.values()];
        const runs: Record<string, unknown> = {};
        for (const task of list) if (task.status === "doing") runs[task.id] = { status: task.runStatus, bot: task.bot, started_at: "2026-12-25T08:02:01.000Z", last_line: task.tail || "处理中", elapsed_seconds: 12, idle_seconds: 1, changed_count: 1, source: "client" };
        response.end(JSON.stringify({ tasks: list.map(row), stats: { total: list.length, by_status: {}, hidden: 0, overdue: 0, bots: 1 }, runs }));
        return;
      }
      const match = url.pathname.match(/^\/api\/tasks\/([^/]+)(?:\/([^/]+))?$/);
      if (match) {
        const task = tasks.get(decodeURIComponent(match[1]!));
        if (!task) { response.statusCode = 404; response.end(JSON.stringify({ error: "任务不存在" })); return; }
        const action = match[2];
        if (!action && method === "GET") {
          response.end(JSON.stringify({
            ...row(task),
            events: [
              { actor: "owner", action: "create", detail: "创建任务", at: "2026-12-25T08:00:00.000Z" },
              { actor: "worker-a", action: "progress", detail: "正在处理", at: "2026-12-25T08:10:00.000Z" },
            ],
            events_total: 2, events_truncated: false,
          }));
          return;
        }
        if (action === "run" && method === "GET") { response.end(JSON.stringify(runPayload(task))); return; }
        record();
        if (action === "interact" && method === "POST") {
          const kind = body?.kind;
          const payload = body?.payload ?? {};
          if (kind === "form") {
            const part = task.transcript.find(entry => entry.t === "question" && entry.id === payload.formID);
            if (part) { part.state = "answered"; part.answer = payload.answer; }
            if (task.pending?.kind === "form" && task.pending.id === payload.formID) task.pending = null;
          } else if (kind === "permission") {
            const part = task.transcript.find(entry => entry.t === "permission" && entry.id === payload.requestID);
            if (part) { part.state = "answered"; part.decision = payload.decision; }
            if (task.pending?.kind === "permission" && task.pending.id === payload.requestID) task.pending = null;
          } else if (kind === "prompt") {
            task.transcript.push({ t: "user", text: `追加：${payload.text}`, done: true });
            task.transcript.push({ t: "text", text: `已收到追加指令：${payload.text}`, done: true });
          } else if (kind === "interrupt") {
            task.status = payload.mode === "cancel" ? "cancelled" : "todo";
            task.runStatus = "released";
          }
          response.statusCode = 202;
          response.end(JSON.stringify({ ok: true, action: { id: "act_1" } }));
          return;
        }
        if (action === "answer" && method === "POST") {
          task.status = "todo"; task.result = "用户已答复"; task.runStatus = "done";
          task.transcript.push({ t: "user", text: String(body?.text ?? ""), done: true });
          response.end(JSON.stringify({ ok: true, task: row(task) })); return;
        }
        if (action === "comment" && method === "POST") {
          task.transcript.push({ t: "user", text: `评论：${body?.text ?? ""}`, done: true });
          response.end(JSON.stringify({ ok: true })); return;
        }
        if (["done", "failed", "blocked", "reopen", "review", "cancelled", "release"].includes(action ?? "") && method === "POST") {
          if (action === "done") { task.status = "done"; task.result = body?.note || task.result || "已完成"; task.runStatus = "succeeded"; }
          else if (action === "reopen") { task.status = "todo"; task.result = ""; task.runStatus = "idle"; }
          else if (action === "release") { task.status = "todo"; task.owner = ""; task.runStatus = "released"; }
          else { task.status = action!; task.runStatus = action!; }
          response.end(JSON.stringify({ task: row(task) })); return;
        }
        if (action === "stop" && method === "POST") {
          if (body?.mode === "cancel") { task.status = "cancelled"; task.runStatus = "cancelled"; }
          else { task.status = "todo"; task.owner = ""; task.runStatus = "released"; }
          response.end(JSON.stringify({ ok: true, mode: body?.mode })); return;
        }
        if (action === "claim" && method === "POST") {
          task.status = "doing"; task.owner = String(body?.bot || "tarobird"); task.runStatus = "running";
          task.pending = null; task.transcript = [];
          response.end(JSON.stringify(row(task))); return;
        }
        if (!action && method === "PATCH") {
          if (typeof body?.title === "string") task.title = body.title;
          if (typeof body?.body === "string") task.body = body.body;
          if (typeof body?.result === "string") task.result = body.result;
          response.end(JSON.stringify(row(task))); return;
        }
        response.statusCode = 400;
        response.end(JSON.stringify({ error: "unsupported action" }));
        return;
      }
      response.statusCode = 404;
      response.end("{}");
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { server, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, tasks, requests };
}

async function launch(page: Page) {
  const board = await startBoard();
  const root = await mkdtemp(path.join(os.tmpdir(), "task-conversation-"));
  const stateDir = path.join(root, "bot");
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
  gateway = await attachGateway({ stateDir, url: hub.instanceUrl.replace("http", "ws") + "/instance", secret, botId: "bot", engine: "claude", runtime: createCoreServiceRuntime(), bridge: { handleAuthorizedMessage: async () => ({ text: "收到" }) } });
  await page.goto(hub.url);
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  return {
    board,
    close: async () => {
      await page.close();
      await gateway?.disconnect();
      await hub.close();
      await new Promise<void>(resolve => board.server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    },
  };
}

async function enableExternalTasks(page: Page) {
  await openSettings(page, "general");
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  const toggle = settings.getByRole("switch", { name: "在主列表中显示外部任务", exact: true });
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await closeSettings(page);
}

async function expectRecorded(board: { requests: BoardRequest[] }, pathName: string, method: string, predicate: (body: Record<string, any>) => boolean) {
  await expect.poll(() => board.requests.some(request => request.path === pathName && request.method === method && predicate(request.body ?? {}))).toBe(true);
}

test("external tasks opt-in list opens a task conversation and maps every task action", async ({ page }) => {
  test.setTimeout(120_000);
  const harness = await launch(page);
  try {
    // Default off: no external task group in the sidebar.
    const sidebar = page.locator(".sidebar");
    await expect(sidebar).toBeVisible();
    await expect(page.locator(".external-tasks-section")).toHaveCount(0);

    await enableExternalTasks(page);
    const section = page.locator(".external-tasks-section");
    await expect(section).toBeVisible();
    await expect(section).toContainText("外部任务");
    await expect(section.locator(".external-task-row")).toHaveCount(5);
    const row = section.locator('.external-task-row[data-task-id="T-0120"]');
    await expect(row).toContainText("外部任务会话验证");
    await expect(row).toContainText("进行中");
    await expect(row).toContainText("T-0120");
    // Distinct from native conversation rows.
    await expect(page.locator('.conversation-row[data-task-id="T-0120"]')).toHaveCount(0);

    // Search hides the external group instead of showing a misleading partial list.
    const find = page.getByLabel("查找会话或搜索消息", { exact: true });
    await find.fill("zzz-no-match");
    await expect(page.locator(".external-tasks-section")).toHaveCount(0);
    await find.fill("");
    await expect(page.locator(".external-tasks-section")).toBeVisible();

    await page.locator('.external-task-row[data-task-id="T-0120"]').click();
    const view = page.locator(".external-task-conversation");
    await expect(view).toBeVisible();
    await expect(view.locator(".etc-header h1")).toHaveText("外部任务会话验证");
    await expect(view.locator(".etc-task-id")).toHaveText("T-0120");
    await expect(view.locator(".etc-status")).toContainText("进行中");
    await expect(view).toContainText("请检查登录入口");
    await expect(view.locator(".etc-reason")).toContainText("先查看路由和中间件");
    await expect(view.locator(".etc-text")).toContainText("已定位到两个问题。");
    await expect(view.locator(".etc-tool")).toContainText("bash");
    await expect(view.locator(".etc-tool")).toContainText("git status");
    await expect(view.locator(".etc-question")).toContainText("选择修复方案");
    await expect(view.locator(".etc-permission")).toContainText("允许修改文件？");
    await expect(view.locator(".etc-error")).toContainText("示例错误（已恢复）");
    await expect(view.locator(".etc-run-details")).toContainText("ses_fixture");

    // Form reply -> interact form with the selected option.
    const question = view.locator(".etc-question").filter({ hasText: "选择修复方案" });
    await question.getByRole("button", { name: "方案 A", exact: true }).click();
    await question.getByRole("button", { name: "提交答复", exact: true }).click();
    await expectRecorded(harness.board, "/api/tasks/T-0120/interact", "POST", body => body.kind === "form" && body.payload?.formID === "frm_1" && body.payload?.answer?.choice === "a");
    await expect(question.locator(".etc-card-done")).toContainText("已回答");

    // Permission decision -> interact permission.
    const permission = view.locator(".etc-permission").filter({ hasText: "允许修改文件？" });
    await permission.getByRole("button", { name: "总是允许", exact: true }).click();
    await expectRecorded(harness.board, "/api/tasks/T-0120/interact", "POST", body => body.kind === "permission" && body.payload?.requestID === "per_1" && body.payload?.decision === "always");
    await expect(permission.locator(".etc-card-done")).toContainText("always");

    // Append instruction -> interact prompt, and refresh transcript.
    await view.getByLabel("追加指令", { exact: true }).fill("补充日志");
    await view.getByRole("button", { name: "追加指令", exact: true }).click();
    await expectRecorded(harness.board, "/api/tasks/T-0120/interact", "POST", body => body.kind === "prompt" && body.payload?.text === "补充日志");
    await expect(view.locator(".etc-text").last()).toContainText("已收到追加指令：补充日志");

    // Stop and release -> todo + claim entry.
    await view.getByRole("button", { name: "停止并放回", exact: true }).click();
    await expectRecorded(harness.board, "/api/tasks/T-0120/stop", "POST", body => body.mode === "release");
    await expect(view.locator(".etc-status")).toContainText("待办");
    await view.getByLabel("执行 Bot（可选）", { exact: true }).fill("worker-b");
    await view.getByRole("button", { name: "领取任务", exact: true }).click();
    await expectRecorded(harness.board, "/api/tasks/T-0120/claim", "POST", body => body.bot === "worker-b" && body.actor === "worker-b");
    await expect(view.locator(".etc-status")).toContainText("进行中");

    // Stop and cancel needs confirmation; then reopen.
    await view.getByRole("button", { name: "停止并取消", exact: true }).click();
    const stopDialog = page.getByRole("dialog", { name: "停止并取消任务？", exact: true });
    await expect(stopDialog).toBeVisible();
    await stopDialog.getByRole("button", { name: "停止并取消任务", exact: true }).click();
    await expectRecorded(harness.board, "/api/tasks/T-0120/stop", "POST", body => body.mode === "cancel");
    await expect(view.locator(".etc-status")).toContainText("已取消");
    await view.getByRole("button", { name: "重开", exact: true }).click();
    await expectRecorded(harness.board, "/api/tasks/T-0120/reopen", "POST", body => Object.keys(body).length === 0);
    await expect(view.locator(".etc-status")).toContainText("待办");
    await view.getByRole("button", { name: "返回会话列表", exact: true }).click();
    await expect(section).toBeVisible();

    // Review: submit and continue -> answer.
    await page.locator('.external-task-row[data-task-id="T-0121"]').click();
    await expect(view.locator(".etc-header h1")).toHaveText("待验收：提交并继续");
    await view.getByLabel("验收答复或备注", { exact: true }).fill("选 B");
    await view.getByRole("button", { name: "提交并继续", exact: true }).click();
    await expectRecorded(harness.board, "/api/tasks/T-0121/answer", "POST", body => body.text === "选 B");
    await expect(view.locator(".etc-status")).toContainText("待办");
    await view.getByRole("button", { name: "返回会话列表", exact: true }).click();

    // Review: send back needs confirmation -> reopen.
    await page.locator('.external-task-row[data-task-id="T-0122"]').click();
    await view.getByRole("button", { name: "打回", exact: true }).click();
    const reopenDialog = page.getByRole("dialog", { name: "打回任务？", exact: true });
    await expect(reopenDialog).toBeVisible();
    await reopenDialog.getByRole("button", { name: "打回任务", exact: true }).click();
    await expectRecorded(harness.board, "/api/tasks/T-0122/reopen", "POST", body => Object.keys(body).length === 0);
    await expect(view.locator(".etc-status")).toContainText("待办");
    await view.getByRole("button", { name: "返回会话列表", exact: true }).click();

    // Review: approve -> done, then reopen.
    await page.locator('.external-task-row[data-task-id="T-0123"]').click();
    await view.getByRole("button", { name: "验收通过", exact: true }).click();
    await expectRecorded(harness.board, "/api/tasks/T-0123/done", "POST", body => Object.keys(body).length === 0);
    await expect(view.locator(".etc-status")).toContainText("已完成");
    await view.getByRole("button", { name: "重开", exact: true }).click();
    await expectRecorded(harness.board, "/api/tasks/T-0123/reopen", "POST", body => Object.keys(body).length === 0);
    await expect(view.locator(".etc-status")).toContainText("待办");
    await view.getByRole("button", { name: "返回会话列表", exact: true }).click();

    // No transcript: fall back to the run tail.
    await page.locator('.external-task-row[data-task-id="T-0124"]').click();
    await expect(view.locator(".etc-tail")).toContainText("回退日志");
    await expect(view.locator(".etc-tail")).toContainText("第二行");
  } finally {
    await harness.close();
  }
});

test("an old Host without the actions capability keeps the task view read-only", async ({ page }) => {
  test.setTimeout(90_000);
  const capabilities = SERVER_CAPABILITIES as unknown as string[];
  const actionsCapability = capabilities.indexOf("tasks.providers.actions.v1");
  expect(actionsCapability).toBeGreaterThanOrEqual(0);
  capabilities.splice(actionsCapability, 1);
  let harness: Awaited<ReturnType<typeof launch>> | undefined;
  try {
    harness = await launch(page);
    await enableExternalTasks(page);
    const section = page.locator(".external-tasks-section");
    await expect(section).toBeVisible();
    await section.locator('.external-task-row[data-task-id="T-0120"]').click();
    const view = page.locator(".external-task-conversation");
    await expect(view).toBeVisible();
    await expect(view).toContainText("请检查登录入口");
    await expect(view.locator(".etc-readonly")).toContainText("当前主机版本不支持任务操作");
    await expect(view.getByRole("button", { name: "追加指令", exact: true })).toHaveCount(0);
    await expect(view.getByRole("button", { name: "停止并取消", exact: true })).toHaveCount(0);
  } finally {
    if (actionsCapability >= 0) capabilities.splice(actionsCapability, 0, "tasks.providers.actions.v1");
    if (harness) await harness.close();
  }
});

test("external task group and full-screen conversation work on a 390px phone", async ({ page }) => {
  test.setTimeout(90_000);
  const harness = await launch(page);
  try {
    await enableExternalTasks(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await expect(page.locator(".mobile-home")).toBeVisible();
    const mobileSection = page.locator(".external-tasks-section.is-mobile");
    await expect(mobileSection).toBeVisible();
    await expect(mobileSection).toContainText("外部任务");
    const mobileRow = mobileSection.locator('.external-task-row[data-task-id="T-0120"]');
    await expect(mobileRow).toContainText("外部任务会话验证");
    await mobileRow.click();
    const view = page.locator(".external-task-conversation.is-phone");
    await expect(view).toBeVisible();
    await expect(view.locator(".etc-header h1")).toHaveText("外部任务会话验证");
    await expect(view.getByLabel("追加指令", { exact: true })).toBeVisible();
    const box = await view.boundingBox();
    expect(box?.width ?? 0).toBeGreaterThan(300);
    await view.getByRole("button", { name: "返回会话列表", exact: true }).click();
    await expect(page.locator(".mobile-home")).toBeVisible();
    await expect(page.locator(".external-tasks-section.is-mobile")).toBeVisible();
  } finally {
    await harness.close();
  }
});

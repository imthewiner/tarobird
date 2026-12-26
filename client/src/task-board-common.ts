import type { TaskProviderTask } from "../../src/client-protocol/task-providers.js";
import { HubHttpError } from "./http-error.js";
import { localeIntlTag, t, useLocale } from "./i18n.js";

export type TaskErrorOperation = "list" | "detail" | "catalog" | "run" | "action" | "attachment";

export function taskErrorText(error: unknown, operation: TaskErrorOperation): string {
  const code = error instanceof HubHttpError ? error.code : "";
  if (code === "task_provider_unauthorized") return t("任务源令牌无效或已过期，请到设置 → 任务源更新。");
  if (code === "task_provider_unreachable" || code === "task_provider_timeout") return t("无法连接任务源，请检查网络与看板地址。");
  if (code === "task_provider_not_found" || code === "task_provider_disabled") return t("任务源不存在或已停用，请到设置 → 任务源检查。");
  if (code === "task_provider_rejected") return t("任务源拒绝了请求，请检查任务状态或看板日志。");
  if (code === "invalid_query") return t("请求参数无效，请检查后重试。");
  if (code === "task_provider_response_invalid") return t("任务源返回了无法识别的数据。");
  if (operation === "detail") return t("无法读取任务详情，请稍后重试。");
  if (operation === "catalog") return t("无法读取任务源设置，请检查连接后重试。");
  if (operation === "run") return t("无法读取运行记录，请稍后重试。");
  if (operation === "action") return t("任务操作失败，请稍后重试。");
  if (operation === "attachment") return t("附件操作失败，请稍后重试。");
  return t("无法读取任务，请检查任务源连接后重试。");
}

export function statusLabel(status: string): string {
  switch (status) {
    case "todo": return t("待办");
    case "doing": return t("进行中");
    case "review": return t("待验收");
    case "done": return t("已完成");
    case "failed": return t("失败");
    case "blocked": return t("受阻");
    case "cancelled": return t("已取消");
    default: return status || t("未知");
  }
}

export function eventActionLabel(action: string): string {
  switch (action) {
    case "create": return t("创建");
    case "claim": return t("领取");
    case "progress": return t("进度");
    case "heartbeat": return t("心跳");
    case "comment": return t("评论");
    case "review": return t("提交验收");
    case "done": return t("完成");
    case "failed": return t("失败");
    case "blocked": return t("受阻");
    case "cancelled": return t("取消");
    case "release": return t("释放");
    case "reopen": return t("重新打开");
    case "lease_expired": return t("租约过期");
    case "recur": return t("周期续期");
    case "attachment": return t("上传附件");
    case "attachment_remove": return t("删除附件");
    case "edit": return t("编辑任务");
    case "hide": return t("隐藏任务");
    case "unhide": return t("恢复显示");
    default: return action;
  }
}

export function runStatusLabel(status: string): string {
  switch (status) {
    case "running": return t("运行中");
    case "starting": return t("启动中");
    case "waiting": return t("等待中");
    case "waiting_input": return t("等待输入");
    case "review": return t("待验收");
    case "done": return t("已完成");
    case "failed": return t("失败");
    case "blocked": return t("受阻");
    case "cancelled": return t("已取消");
    case "interrupted": return t("已中断");
    case "succeeded": return t("已完成");
    default: return status ? statusLabel(status) : status;
  }
}

export function taskTimeText(value: string, locale: ReturnType<typeof useLocale>): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(localeIntlTag(locale), { dateStyle: "short", timeStyle: "short" }).format(date);
}

export function durationText(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${rest}s`;
  return `${rest}s`;
}

export function taskMatchesQuery(task: TaskProviderTask, query: string): boolean {
  if (!query) return true;
  const haystack = [task.id, task.title, task.device, task.project, task.runDevice, task.bot, task.owner, ...task.tags]
    .join("\n")
    .toLocaleLowerCase();
  return query.split(/\s+/).filter(Boolean).every(word => haystack.includes(word));
}

export function taskActivityAt(task: TaskProviderTask): number {
  const updated = Date.parse(task.updatedAt || "");
  const started = Date.parse(task.run?.startedAt || "");
  const created = Date.parse(task.createdAt || "");
  return Math.max(Number.isFinite(updated) ? updated : 0, Number.isFinite(started) ? started : 0, Number.isFinite(created) ? created : 0);
}

export function sortTasksByActivity(tasks: readonly TaskProviderTask[]): TaskProviderTask[] {
  return tasks.slice().sort((a, b) => taskActivityAt(b) - taskActivityAt(a) || b.id.localeCompare(a.id));
}

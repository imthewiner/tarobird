import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle, ArrowLeft, Bot, ChevronRight, CircleStop, Clock3, Download, ExternalLink, Eye, EyeOff, FileText, Folder,
  Image as ImageIcon, ListTodo, LoaderCircle, MessageSquare, Monitor, Paperclip, Pencil, Play, RefreshCw, RotateCcw,
  Send, Trash2, Upload,
} from "lucide-react";
import { taskAttachmentMaxBytes } from "../../src/client-protocol/task-providers.js";
import type {
  TaskProviderAction, TaskProviderAttachment, TaskProviderFormAnswer, TaskProviderQuestionField,
  TaskProviderRunDetail, TaskProviderTaskDetail, TaskProviderTaskDetailResponse, TaskProviderTaskPatch,
  TaskProviderTaskRunResponse, TaskProviderTranscriptPart,
} from "../../src/client-protocol/task-providers.js";
import type { TaskTransport } from "./task-transport.js";
import { CreationDialog } from "./CreationDialog.js";
import { t, useLocale } from "./i18n.js";
import { MarkdownText } from "./MarkdownText.js";
import { runStatusLabel, statusLabel, taskErrorText, taskTimeText, durationText, eventActionLabel } from "./task-board-common.js";
import {
  base64ToBlob, deleteProviderTaskAttachment, downloadProviderTaskAttachment, fileToBase64, loadProviderTaskDetail,
  loadProviderTaskRun, sendProviderTaskAction, uploadProviderTaskAttachment,
} from "./task-providers.js";
import "./external-task.css";

const RUN_POLL_MS = 3_000;
const IDLE_POLL_MS = 15_000;
const ACTION_TIMEOUT_MS = 20_000;
const ATTACHMENT_TIMEOUT_MS = 90_000;

type ConfirmKind = "review-reopen" | "stop-cancel" | "cancel-task";

function formatBytes(value: number): string {
  if (!value) return "";
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10240 ? 1 : 0)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

function attachmentIsImage(attachment: TaskProviderAttachment): boolean {
  return /^image\/(png|jpeg|gif|webp|bmp)$/i.test(attachment.mime || "");
}

function attachmentFileName(file: File, pasted: boolean, index: number, total: number): string {
  let name = (file.name || "").trim();
  const mime = (file.type || "").toLowerCase();
  const ext = ({ "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp" } as Record<string, string>)[mime] || "";
  if (pasted && (!name || /^(image|blob)(\.\w+)?$/i.test(name))) {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    name = `screenshot-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
      + (total > 1 ? `-${index}` : "") + (ext || ".png");
  }
  return name || `file-${Date.now()}${ext}`;
}

function clipboardFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files: File[] = [];
  for (const item of Array.from(data.items || [])) {
    if (item.kind === "file") { const file = item.getAsFile(); if (file) files.push(file); }
  }
  if (!files.length) for (const file of Array.from(data.files || [])) if (file) files.push(file);
  return files;
}

function cycleLabel(value: string): string {
  switch (value) {
    case "daily": return t("每天");
    case "weekly": return t("每周");
    case "monthly": return t("每月");
    case "interval": return t("按间隔天数");
    case "once": return t("单次");
    default: return value;
  }
}

type QuestionData = {
  id: string;
  title: string;
  fields: TaskProviderQuestionField[];
  state?: string;
  answer?: TaskProviderFormAnswer;
};

type PermissionData = {
  id: string;
  action: string;
  resources: string[];
  message: string;
  state?: string;
  decision?: string;
};

/** Session-style view for one external task-provider task. It never writes to
 * native conversations, never exposes provider tokens and never calls the
 * native message.send path. All writes go through the Host action proxy. */
export function ExternalTaskConversation({ connection, providerId, taskId, actionsAvailable, attachmentsAvailable = false, controlAvailable = false, online, readOnly, visible = true, phone = false, onBack, onChanged, onOpenBoard }: {
  connection: TaskTransport;
  providerId: string;
  taskId: string;
  actionsAvailable: boolean;
  attachmentsAvailable?: boolean;
  controlAvailable?: boolean;
  online: boolean;
  readOnly: boolean;
  visible?: boolean;
  phone?: boolean;
  onBack: () => void;
  onChanged?: () => void;
  onOpenBoard?: () => void;
}) {
  const locale = useLocale();
  const [detail, setDetail] = useState<TaskProviderTaskDetailResponse>();
  const [runResponse, setRunResponse] = useState<TaskProviderTaskRunResponse>();
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [runError, setRunError] = useState("");
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState<string>();
  const [composerText, setComposerText] = useState("");
  const [claimBot, setClaimBot] = useState("");
  const [commentText, setCommentText] = useState("");
  const [confirm, setConfirm] = useState<ConfirmKind>();
  const [uploading, setUploading] = useState<string>();
  const [attachmentBusyId, setAttachmentBusyId] = useState<string>();
  const [confirmAttachment, setConfirmAttachment] = useState<{ id: string; name: string }>();
  const [preview, setPreview] = useState<{ name: string; url: string }>();
  const [dragActive, setDragActive] = useState(false);
  const [atBottom, setAtBottom] = useState(true);
  const busyRef = useRef(false);
  const uploadingRef = useRef(false);
  const detailRef = useRef<TaskProviderTaskDetailResponse | undefined>(undefined);
  const loadSeq = useRef(0);
  const loadAbort = useRef<AbortController | undefined>(undefined);
  const actionSeq = useRef(0);
  const actionAbort = useRef<AbortController | undefined>(undefined);
  const attachmentSeq = useRef(0);
  const attachmentAbort = useRef<AbortController | undefined>(undefined);
  const previewRef = useRef<{ name: string; url: string } | undefined>(undefined);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);

  const task: TaskProviderTaskDetail | undefined = detail?.task;
  const run: TaskProviderRunDetail | null = runResponse ? runResponse.run : task?.run ?? null;
  const providerName = detail?.providerName ?? runResponse?.providerName ?? providerId;
  const status = task?.status ?? "todo";

  const loadAll = useCallback(async (quiet: boolean) => {
    loadAbort.current?.abort();
    const controller = new AbortController();
    loadAbort.current = controller;
    const current = ++loadSeq.current;
    if (!quiet) {
      setLoading(true);
      setLoadError("");
      setRunError("");
    }
    const detailRequest = loadProviderTaskDetail(connection, providerId, taskId, controller.signal);
    const runRequest = actionsAvailable ? loadProviderTaskRun(connection, providerId, taskId, controller.signal) : Promise.resolve(undefined);
    const [detailResult, runResult] = await Promise.allSettled([detailRequest, runRequest]);
    if (controller.signal.aborted || current !== loadSeq.current) return;
    if (detailResult.status === "fulfilled") {
      detailRef.current = detailResult.value;
      setDetail(detailResult.value);
      setLoadError("");
    } else if (!quiet || !detailRef.current) {
      setLoadError(taskErrorText(detailResult.reason, "detail"));
    }
    if (actionsAvailable && runResult) {
      if (runResult.status === "fulfilled") {
        setRunResponse(runResult.value);
        setRunError("");
      } else if (!quiet) {
        setRunError(taskErrorText(runResult.reason, "run"));
      }
    } else {
      setRunResponse(undefined);
    }
    if (!controller.signal.aborted && current === loadSeq.current && !quiet) setLoading(false);
  }, [connection, providerId, taskId, actionsAvailable]);

  // Task identity changes reset drafts, confirmations and in-flight requests.
  useEffect(() => {
    loadSeq.current++;
    loadAbort.current?.abort();
    loadAbort.current = undefined;
    actionSeq.current++;
    actionAbort.current?.abort();
    actionAbort.current = undefined;
    attachmentSeq.current++;
    attachmentAbort.current?.abort();
    attachmentAbort.current = undefined;
    detailRef.current = undefined;
    busyRef.current = false;
    uploadingRef.current = false;
    setDetail(undefined);
    setRunResponse(undefined);
    setLoading(false);
    setLoadError("");
    setRunError("");
    setActionError("");
    setBusy(undefined);
    setComposerText("");
    setClaimBot("");
    setCommentText("");
    setConfirm(undefined);
    setUploading(undefined);
    setAttachmentBusyId(undefined);
    setConfirmAttachment(undefined);
    if (previewRef.current) { URL.revokeObjectURL(previewRef.current.url); previewRef.current = undefined; }
    setPreview(undefined);
    setDragActive(false);
    followRef.current = true;
    setAtBottom(true);
    return () => {
      loadSeq.current++;
      loadAbort.current?.abort();
      actionSeq.current++;
      actionAbort.current?.abort();
      attachmentSeq.current++;
      attachmentAbort.current?.abort();
      if (previewRef.current) { URL.revokeObjectURL(previewRef.current.url); previewRef.current = undefined; }
    };
  }, [connection, providerId, taskId, actionsAvailable]);

  // Online/visibility changes refresh in place without discarding a draft.
  useEffect(() => {
    if (!online || !visible) {
      loadAbort.current?.abort();
      return;
    }
    void loadAll(false);
    return () => { loadAbort.current?.abort(); };
  }, [connection, providerId, taskId, actionsAvailable, online, visible, loadAll]);

  useEffect(() => {
    if (!detail || !online || !visible) return;
    const interval = status === "doing" ? RUN_POLL_MS : IDLE_POLL_MS;
    const timer = setInterval(() => {
      if (!uploadingRef.current && !document.hidden && connection.state.status === "online") void loadAll(true);
    }, interval);
    const checkVisibility = () => {
      if (!uploadingRef.current && !document.hidden && connection.state.status === "online") void loadAll(true);
    };
    document.addEventListener("visibilitychange", checkVisibility);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", checkVisibility);
    };
  }, [connection, status, detail, online, visible, loadAll]);

  const transcript = run?.transcript ?? [];
  const pending = run?.pending ?? null;
  const tail = run?.tail || task?.run?.tail || "";
  const scrollSignature = `${status}:${run?.waitingInput ? 1 : 0}:${transcript.length}:${tail.length}:${pending?.id ?? ""}:${run?.pending?.id ?? ""}`;
  useLayoutEffect(() => {
    if (!followRef.current) return;
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [scrollSignature, detail?.task.updatedAt]);

  const performActions = useCallback(async (key: string, actions: TaskProviderAction[], options: { clearComposer?: boolean; clearBot?: boolean; clearComment?: boolean } = {}) => {
    if (!actionsAvailable || !online || readOnly || !actions.length || busyRef.current) return;
    const current = ++actionSeq.current;
    actionAbort.current?.abort();
    const controller = new AbortController();
    actionAbort.current = controller;
    busyRef.current = true;
    setBusy(key);
    setActionError("");
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, ACTION_TIMEOUT_MS);
    try {
      let response: TaskProviderTaskDetailResponse | undefined;
      for (const action of actions) {
        response = await sendProviderTaskAction(connection, providerId, taskId, action, controller.signal);
        if (current !== actionSeq.current) return;
        detailRef.current = response;
        setDetail(response);
      }
      if (current !== actionSeq.current) return;
      if (options.clearComposer) setComposerText("");
      if (options.clearBot) setClaimBot("");
      if (options.clearComment) setCommentText("");
      setConfirm(undefined);
      onChanged?.();
      void loadAll(true);
    } catch (cause) {
      if (current !== actionSeq.current) return;
      if (timedOut) setActionError(t("操作超时，请稍后重试。"));
      else if (!controller.signal.aborted) setActionError(taskErrorText(cause, "action"));
    } finally {
      clearTimeout(timer);
      if (current === actionSeq.current) {
        busyRef.current = false;
        setBusy(undefined);
      }
    }
  }, [actionsAvailable, connection, loadAll, onChanged, online, providerId, readOnly, taskId]);

  const runAction = (key: string, action: TaskProviderAction, options?: { clearComposer?: boolean; clearBot?: boolean; clearComment?: boolean }) =>
    void performActions(key, [action], options);

  const uploadFiles = useCallback(async (source: File[] | FileList, pasted = false) => {
    if (!attachmentsAvailable || !actionsAvailable || !online || readOnly || uploadingRef.current) return;
    const files = Array.from(source);
    if (!files.length) return;
    const current = ++attachmentSeq.current;
    attachmentAbort.current?.abort();
    const controller = new AbortController();
    attachmentAbort.current = controller;
    uploadingRef.current = true;
    setUploading(t("正在上传附件…"));
    setActionError("");
    const uploaded: TaskProviderAttachment[] = [];
    const failed: string[] = [];
    const timer = setTimeout(() => controller.abort(), ATTACHMENT_TIMEOUT_MS);
    try {
      for (let index = 0; index < files.length; index += 1) {
        const file = files[index]!;
        const name = attachmentFileName(file, pasted, index + 1, files.length);
        if (file.size > taskAttachmentMaxBytes) { failed.push(`${name}（${t("单个附件最大 20MB")}）`); continue; }
        if (file.size === 0) { failed.push(`${name}（${t("文件为空")}）`); continue; }
        setUploading(t("正在上传附件 {0}/{1}…", index + 1, files.length));
        try {
          const data = await fileToBase64(file);
          if (current !== attachmentSeq.current) return;
          const result = await uploadProviderTaskAttachment(connection, providerId, taskId, { name, ...(file.type ? { mime: file.type } : {}), data }, controller.signal);
          if (current !== attachmentSeq.current) return;
          uploaded.push(result.attachment);
          const existing = detailRef.current;
          if (existing && existing.task.id === taskId) {
            const next = { ...existing, task: { ...existing.task, attachments: [...existing.task.attachments, result.attachment] } };
            detailRef.current = next;
            setDetail(next);
          }
        } catch (cause) {
          if (current !== attachmentSeq.current) return;
          failed.push(`${name}（${taskErrorText(cause, "attachment")}）`);
        }
      }
      if (current !== attachmentSeq.current) return;
      if (failed.length) setActionError(t("附件上传失败：{0}", failed.join("；")));
      if (uploaded.length) { onChanged?.(); void loadAll(true); }
    } finally {
      clearTimeout(timer);
      if (current === attachmentSeq.current) {
        uploadingRef.current = false;
        setUploading(undefined);
      }
    }
  }, [actionsAvailable, attachmentsAvailable, connection, loadAll, onChanged, online, providerId, readOnly, taskId]);

  const viewAttachment = async (attachment: TaskProviderAttachment, download: boolean) => {
    if (!attachmentsAvailable || !online || attachmentBusyId || uploading) return;
    const current = ++attachmentSeq.current;
    attachmentAbort.current?.abort();
    const controller = new AbortController();
    attachmentAbort.current = controller;
    setAttachmentBusyId(attachment.id);
    setActionError("");
    const timer = setTimeout(() => controller.abort(), ATTACHMENT_TIMEOUT_MS);
    try {
      const result = await downloadProviderTaskAttachment(connection, providerId, taskId, attachment.id, controller.signal);
      if (current !== attachmentSeq.current) return;
      const blob = base64ToBlob(result.data, result.mime || attachment.mime);
      const url = URL.createObjectURL(blob);
      if (!download && attachmentIsImage(attachment)) {
        if (previewRef.current) URL.revokeObjectURL(previewRef.current.url);
        const next = { name: attachment.name, url };
        previewRef.current = next;
        setPreview(next);
      } else {
        const link = document.createElement("a");
        link.href = url;
        link.download = attachment.name || result.name || "attachment";
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30_000);
      }
    } catch (cause) {
      if (current === attachmentSeq.current && !controller.signal.aborted) setActionError(t("无法读取附件：{0}", taskErrorText(cause, "attachment")));
    } finally {
      clearTimeout(timer);
      if (current === attachmentSeq.current) setAttachmentBusyId(undefined);
    }
  };

  const removeAttachment = async (attachment: { id: string; name: string }) => {
    if (!attachmentsAvailable || !actionsAvailable || !online || readOnly || attachmentBusyId || uploading) return;
    const current = ++attachmentSeq.current;
    attachmentAbort.current?.abort();
    const controller = new AbortController();
    attachmentAbort.current = controller;
    setAttachmentBusyId(attachment.id);
    setActionError("");
    const timer = setTimeout(() => controller.abort(), ATTACHMENT_TIMEOUT_MS);
    try {
      await deleteProviderTaskAttachment(connection, providerId, taskId, attachment.id, controller.signal);
      if (current !== attachmentSeq.current) return;
      const existing = detailRef.current;
      if (existing && existing.task.id === taskId) {
        const next = { ...existing, task: { ...existing.task, attachments: existing.task.attachments.filter(item => item.id !== attachment.id) } };
        detailRef.current = next;
        setDetail(next);
      }
      setConfirmAttachment(undefined);
      onChanged?.();
      void loadAll(true);
    } catch (cause) {
      if (current === attachmentSeq.current && !controller.signal.aborted) setActionError(t("无法删除附件：{0}", taskErrorText(cause, "attachment")));
    } finally {
      clearTimeout(timer);
      if (current === attachmentSeq.current) setAttachmentBusyId(undefined);
    }
  };

  const submitPrompt = () => {
    const text = composerText.trim();
    if (!text) { setActionError(t("先写要追加的内容。")); return; }
    if (run?.mode === "session") {
      void performActions("prompt", [{ type: "interact", kind: "prompt", payload: { text } }], { clearComposer: true });
      return;
    }
    void performActions("prompt", [
      { type: "comment", text: `${t("用户回复：")}${text}` },
      { type: "stop", mode: "release" },
    ], { clearComposer: true });
  };

  const submitComment = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const text = commentText.trim();
    if (!text) { setActionError(t("先写评论内容。")); return; }
    void performActions("comment", [{ type: "comment", text }], { clearComment: true });
  };

  const submitEdit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!controlAvailable || !actionsAvailable || !online || readOnly || busyRef.current) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const title = String(data.get("title") ?? "").trim();
    if (!title) { setActionError(t("先写任务标题。")); return; }
    const cycle = String(data.get("cycle") ?? "once") as TaskProviderTaskPatch["cycle"];
    const cycleInterval = Math.max(0, Math.round(Number(data.get("cycleInterval") || 0)));
    const estMinutes = Math.max(0, Math.round(Number(data.get("estMinutes") || 0)));
    if (cycle === "interval" && cycleInterval < 1) { setActionError(t("按间隔天数时需要填写大于 0 的间隔天数。")); return; }
    const priority = String(data.get("priority") ?? "P2") as TaskProviderTaskPatch["priority"];
    const tags = String(data.get("tags") ?? "").split(/[,，]/).map(value => value.trim()).filter(Boolean);
    const patch: TaskProviderTaskPatch = {
      title,
      body: String(data.get("body") ?? ""),
      priority,
      due: String(data.get("due") ?? "").trim(),
      estMinutes,
      cycle,
      cycleInterval,
      device: String(data.get("device") ?? "").trim(),
      project: String(data.get("project") ?? "").trim(),
      bot: String(data.get("bot") ?? "").trim(),
      tags,
    };
    void performActions("edit", [{ type: "update", patch }]);
  };

  const handlePaste = (event: React.ClipboardEvent<HTMLDivElement>) => {
    if (!attachmentsAvailable || !actionsAvailable || !online || readOnly || uploading) return;
    const files = clipboardFiles(event.clipboardData);
    if (!files.length) return;
    event.preventDefault();
    void uploadFiles(files, true);
  };

  const interactiveCards = actionsAvailable && online && !readOnly && status === "doing" && !busy;
  const actionDisabled = !actionsAvailable || !online || readOnly || !!busy;
  const attachmentDisabled = actionDisabled || !!uploading;
  const canUpload = attachmentsAvailable && actionsAvailable && online && !readOnly;
  const note = composerText.trim();
  const confirmAction = (): { action: TaskProviderAction; clearComposer?: boolean } => {
    if (confirm === "review-reopen") return { action: { type: "transition", action: "reopen", ...(note ? { note } : {}) }, clearComposer: true };
    if (confirm === "stop-cancel") return { action: { type: "stop", mode: "cancel" } };
    return { action: { type: "transition", action: "cancelled", ...(note ? { note } : {}) }, clearComposer: true };
  };
  const confirmTitle = confirm === "review-reopen" ? t("打回任务？") : confirm === "stop-cancel" ? t("停止并取消任务？") : t("取消任务？");
  const confirmBody = confirm === "review-reopen"
    ? t("任务会回到待办，继续处理时仍会复用同一会话。")
    : confirm === "stop-cancel"
      ? t("正在执行的 worker 会收到停止请求，任务将被取消。")
      : t("任务会被标记为已取消；之后仍可重开。");

  const resultText = task?.result ?? "";
  const events = useMemo(() => (detail?.events ?? []).slice().reverse(), [detail?.events]);
  const headerTitle = task?.title || taskId;

  return <div className={`external-task-conversation${phone ? " is-phone" : ""}`} data-status={status} data-provider-id={providerId} data-task-id={taskId} onPaste={handlePaste}>
    <header className="etc-header">
      <button type="button" className="etc-back" aria-label={t("返回会话列表")} onClick={onBack}>
        <ArrowLeft size={17} aria-hidden="true"/>{!phone && <span>{t("返回")}</span>}
      </button>
      <div className="etc-title">
        <div className="etc-kicker">
          <span className="etc-kicker-badge"><ListTodo size={12} aria-hidden="true"/>{t("外部任务")}</span>
          <span className="etc-provider">{providerName}</span>
          <span className="etc-task-id">{taskId}</span>
        </div>
        <h1 title={headerTitle}>{headerTitle}</h1>
        <div className="etc-facts">
          <span className={`etc-status is-${status}`} data-status={status}><i aria-hidden="true"/>{statusLabel(status)}</span>
          {task?.hidden && <span className="etc-hidden-badge">{t("已隐藏")}</span>}
          {task && <span className={`task-board-priority is-${task.priority.toLowerCase()}`}>{task.priority}</span>}
          {task?.device && <span><Monitor size={12} aria-hidden="true"/>{task.device}</span>}
          {task?.project && <span><Folder size={12} aria-hidden="true"/>{task.project}</span>}
          {(task?.bot || task?.owner) && <span><Bot size={12} aria-hidden="true"/>{task?.bot || task?.owner}</span>}
          {task?.updatedAt && <span><Clock3 size={12} aria-hidden="true"/>{taskTimeText(task.updatedAt, locale)}</span>}
        </div>
      </div>
      <div className="etc-header-actions">
        {run?.waitingInput && <span className="etc-waiting" role="status"><i aria-hidden="true"/>{t("等待输入")}</span>}
        {actionsAvailable && task && <button type="button" className="etc-icon-button etc-visibility-button"
          aria-label={`${status === "doing" ? t("正在执行，不能隐藏") : task.hidden ? t("恢复显示") : t("隐藏任务")} ${task.id}`}
          title={status === "doing" ? t("正在执行，不能隐藏") : task.hidden ? t("恢复显示") : t("隐藏任务")}
          disabled={actionDisabled || busy === "hidden" || status === "doing"}
          onClick={() => runAction("hidden", { type: "update", patch: { hidden: !task.hidden } })}>
          {busy === "hidden" ? <LoaderCircle size={16} className="spin" aria-hidden="true"/> : task.hidden ? <Eye size={16} aria-hidden="true"/> : <EyeOff size={16} aria-hidden="true"/>}
        </button>}
        <button type="button" className="etc-icon-button" aria-label={t("刷新任务")} title={t("刷新任务")} disabled={loading || !online} onClick={() => void loadAll(false)}>
          <RefreshCw size={16} className={loading ? "spin" : undefined} aria-hidden="true"/>
        </button>
        {onOpenBoard && <button type="button" className="etc-icon-button" aria-label={t("打开外部任务看板")} title={t("打开外部任务看板")} onClick={onOpenBoard}><ExternalLink size={16} aria-hidden="true"/></button>}
      </div>
    </header>

    <div className="etc-body">
      {!online && <p className="etc-alert" role="alert"><AlertTriangle size={15} aria-hidden="true"/>{t("当前离线，暂时无法读取或操作外部任务。")}</p>}
      {loadError && <p className="etc-alert" role="alert"><AlertTriangle size={15} aria-hidden="true"/>{loadError}<button type="button" onClick={() => void loadAll(false)}>{t("重试")}</button></p>}
      {runError && <p className="etc-alert is-soft" role="alert"><AlertTriangle size={14} aria-hidden="true"/>{runError}</p>}
      {loading && !detail && <p className="etc-loading" role="status"><LoaderCircle size={16} className="spin" aria-hidden="true"/>{t("正在读取任务会话…")}</p>}
      {detail && task && <>
        {(task.body || resultText) && <section className="etc-brief" aria-label={t("任务摘要")}>
          {task.body && <details className="etc-brief-block" open>
            <summary>{t("任务说明")}</summary>
            <p className="etc-brief-text">{task.body}</p>
          </details>}
          {resultText && <details className="etc-brief-block is-result" open>
            <summary>{t("运行结果")}</summary>
            <p className="etc-brief-text">{resultText}</p>
          </details>}
        </section>}

        {(attachmentsAvailable || task.attachments.length > 0) && <section className={`etc-attachments${dragActive ? " is-dragging" : ""}`} aria-label={t("附件")}
          onDragOver={event => {
            if (!canUpload || uploading || !Array.from(event.dataTransfer.types || []).includes("Files")) return;
            event.preventDefault();
            setDragActive(true);
          }}
          onDragLeave={event => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragActive(false);
          }}
          onDrop={event => {
            const files = Array.from(event.dataTransfer.files || []);
            if (!files.length || !canUpload || uploading) return;
            event.preventDefault();
            setDragActive(false);
            void uploadFiles(files);
          }}>
          <div className="etc-attachments-head">
            <span className="etc-attachments-title"><Paperclip size={13} aria-hidden="true"/>{t("附件（{0}）", task.attachments.length)}</span>
            {uploading && <span className="etc-uploading" role="status"><LoaderCircle size={13} className="spin" aria-hidden="true"/>{uploading}</span>}
            {canUpload && <>
              <button type="button" className="etc-button etc-upload-button" disabled={attachmentDisabled} onClick={() => fileInputRef.current?.click()}>
                <Upload size={13} aria-hidden="true"/>{t("上传附件")}
              </button>
              <input ref={fileInputRef} type="file" multiple hidden onChange={event => {
                const files = Array.from(event.target.files || []);
                event.target.value = "";
                if (files.length) void uploadFiles(files);
              }}/>
            </>}
          </div>
          {canUpload && <p className="etc-attachments-hint">{t("可上传文件、粘贴截图或拖拽文件到此处，单个最大 20MB。")}</p>}
          {task.attachments.length === 0
            ? <p className="etc-muted">{t("暂无附件")}</p>
            : <ul className="etc-attachment-list">{task.attachments.map(attachment => {
                const busyAttachment = attachmentBusyId === attachment.id;
                return <li key={attachment.id} className="etc-attachment-item" data-attachment-id={attachment.id}>
                  <button type="button" className="etc-attachment-preview" aria-label={t("查看附件：{0}", attachment.name)} disabled={busyAttachment || !!uploading}
                    onClick={() => void viewAttachment(attachment, false)}>
                    {attachmentIsImage(attachment) ? <ImageIcon size={18} aria-hidden="true"/> : <FileText size={18} aria-hidden="true"/>}
                  </button>
                  <div className="etc-attachment-info">
                    <button type="button" className="etc-attachment-name" disabled={busyAttachment || !!uploading} onClick={() => void viewAttachment(attachment, false)}>{attachment.name}</button>
                    <span className="etc-attachment-meta">{[formatBytes(attachment.size), attachment.createdBy].filter(Boolean).join(" · ")}</span>
                  </div>
                  {busyAttachment
                    ? <LoaderCircle size={15} className="spin etc-attachment-loading" aria-hidden="true"/>
                    : <button type="button" className="etc-icon-button etc-attachment-action" aria-label={t("下载附件：{0}", attachment.name)} title={t("下载附件")} disabled={!!uploading} onClick={() => void viewAttachment(attachment, true)}>
                        <Download size={15} aria-hidden="true"/>
                      </button>}
                  {canUpload && <button type="button" className="etc-icon-button etc-attachment-action is-danger" aria-label={t("删除附件：{0}", attachment.name)} title={t("删除附件")} disabled={attachmentDisabled}
                    onClick={() => setConfirmAttachment({ id: attachment.id, name: attachment.name })}>
                    <Trash2 size={15} aria-hidden="true"/>
                  </button>}
                </li>;
              })}</ul>}
        </section>}

        <div ref={scrollRef} className="etc-transcript-scroll" tabIndex={0} aria-label={t("任务会话记录")}
          onScroll={event => {
            const node = event.currentTarget;
            const near = node.scrollHeight - node.scrollTop - node.clientHeight <= 72;
            followRef.current = near;
            setAtBottom(near);
          }}>
          <div className="etc-transcript" role="log" aria-live="polite">
            {transcript.map((part, index) => <TranscriptPart key={`${index}:${part.t}:${part.id ?? ""}`} part={part}
              interactiveCards={interactiveCards} busyKey={busy} runAction={runAction}/>)}
            {pending && !transcript.some(part => (part.t === "question" || part.t === "permission") && part.id === pending.id) && (
              pending.kind === "form"
                ? <QuestionCard question={{ id: pending.id, title: pending.title, fields: pending.fields, state: "pending" }}
                  interactive={interactiveCards} busyKey={busy} runAction={runAction}/>
                : <PermissionCard permission={{ id: pending.id, action: pending.action, resources: pending.resources, message: pending.message, state: "pending" }}
                  interactive={interactiveCards} busyKey={busy} runAction={runAction}/>
            )}
            {transcript.length === 0 && (tail
              ? <pre className="etc-tail" data-testid="etc-run-tail">{tail}</pre>
              : <div className="etc-empty">
                <ListTodo size={26} aria-hidden="true"/>
                <strong>{run ? t("等待输出…") : t("暂无运行记录")}</strong>
                <p>{run ? t("任务开始输出后会显示在这里。") : t("该任务还没有可显示的会话记录。")}</p>
              </div>)}
          </div>
        </div>
        {!atBottom && <button type="button" className="etc-jump" onClick={() => {
          followRef.current = true;
          setAtBottom(true);
          if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
        }}>{t("回到最新")}</button>}

        <details className="etc-run-details">
          <summary>{t("运行详情")}</summary>
          <dl className="etc-run-grid">
            <div><dt>{t("运行状态")}</dt><dd>{run ? runStatusLabel(run.status) || statusLabel(status) : statusLabel(status)}</dd></div>
            {run?.mode && <div><dt>{t("运行模式")}</dt><dd>{run.mode}</dd></div>}
            {run?.sessionId && <div><dt>{t("会话 ID")}</dt><dd><code>{run.sessionId}</code></dd></div>}
            {run?.workdir && <div><dt>{t("工作目录")}</dt><dd><code>{run.workdir}</code></dd></div>}
            {run?.startedAt && <div><dt>{t("开始时间")}</dt><dd>{taskTimeText(run.startedAt, locale)}</dd></div>}
            {run?.finishedAt && <div><dt>{t("结束时间")}</dt><dd>{taskTimeText(run.finishedAt, locale)}</dd></div>}
            {run?.elapsedSeconds !== null && run?.elapsedSeconds !== undefined && <div><dt>{t("已运行")}</dt><dd>{durationText(run.elapsedSeconds)}</dd></div>}
            {run && run.changedFiles.length > 0 && <div><dt>{t("改动文件")}</dt><dd><ul className="etc-files">{run.changedFiles.map(file => <li key={file}><code>{file}</code></li>)}</ul></dd></div>}
          </dl>
        </details>

        {actionError && <p className="etc-alert etc-action-error" role="alert"><AlertTriangle size={15} aria-hidden="true"/>{actionError}</p>}
        {!actionsAvailable && <p className="etc-readonly" role="status">{t("当前主机版本不支持任务操作，请在更新主机后在此审核或继续任务；仍可在外部任务看板查看任务。")}</p>}

        {actionsAvailable && <footer className={`etc-composer is-${status}`} aria-label={t("任务操作")}>
          {status === "review" && <>
            <p className="etc-composer-hint">{t("待验收：写下答复会继续同一会话，也可以直接验收通过或打回；可上传附件后只提交附件。")}</p>
            <textarea value={composerText} onChange={event => { setComposerText(event.target.value); if (actionError) setActionError(""); }} rows={3} maxLength={20_000} disabled={actionDisabled}
              aria-label={t("验收答复或备注")} placeholder={t("例如：选 B；或说明验收意见")}/>
            <div className="etc-composer-actions">
              <button type="button" className="etc-button is-primary" disabled={actionDisabled || busy === "answer"}
                onClick={() => {
                  if (!note && task.attachments.length === 0) { setActionError(t("先写答复或上传附件。")); return; }
                  runAction("answer", { type: "answer", text: note }, { clearComposer: true });
                }}>
                {busy === "answer" ? <><LoaderCircle size={14} className="spin" aria-hidden="true"/>{t("提交中…")}</> : <><Send size={14} aria-hidden="true"/>{t("提交并继续")}</>}
              </button>
              <button type="button" className="etc-button is-ok" disabled={actionDisabled || busy === "done"}
                onClick={() => runAction("done", { type: "transition", action: "done", ...(note ? { note } : {}) }, { clearComposer: true })}>
                {busy === "done" ? <><LoaderCircle size={14} className="spin" aria-hidden="true"/>{t("处理中…")}</> : t("验收通过")}
              </button>
              <button type="button" className="etc-button" disabled={actionDisabled} onClick={() => setConfirm("review-reopen")}>{t("打回")}</button>
              <button type="button" className="etc-button" disabled={actionDisabled || busy === "hidden"} onClick={() => runAction("hidden", { type: "update", patch: { hidden: !task.hidden } })}>
                {task.hidden ? t("恢复显示") : t("隐藏任务")}
              </button>
              <button type="button" className="etc-button is-danger" disabled={actionDisabled} onClick={() => setConfirm("cancel-task")}>{t("取消任务")}</button>
            </div>
          </>}

          {status === "doing" && <>
            <p className="etc-composer-hint">{run?.mode === "session"
              ? t("追加指令会直接送进当前会话，不打断执行。")
              : t("当前运行不是会话模式：追加内容会先写入评论并停止任务，下一次领取时带上。")}</p>
            <div className="etc-prompt-row">
              <textarea value={composerText} onChange={event => { setComposerText(event.target.value); if (actionError) setActionError(""); }} rows={2} maxLength={20_000} disabled={actionDisabled}
                aria-label={t("追加指令")} placeholder={t("追加一句要求")}/>
              <button type="button" className="etc-button is-primary" disabled={actionDisabled || busy === "prompt"} onClick={submitPrompt}>
                {busy === "prompt" ? <><LoaderCircle size={14} className="spin" aria-hidden="true"/>{t("追加中…")}</> : <><Send size={14} aria-hidden="true"/>{t("追加指令")}</>}
              </button>
            </div>
            <div className="etc-composer-actions">
              <button type="button" className="etc-button" disabled={actionDisabled || busy === "stop"} onClick={() => runAction("stop", { type: "stop", mode: "release" })}>
                {busy === "stop" ? <><LoaderCircle size={14} className="spin" aria-hidden="true"/>{t("停止中…")}</> : <><CircleStop size={14} aria-hidden="true"/>{t("停止并放回")}</>}
              </button>
              <button type="button" className="etc-button is-danger" disabled={actionDisabled} onClick={() => setConfirm("stop-cancel")}>
                <CircleStop size={14} aria-hidden="true"/>{t("停止并取消")}
              </button>
            </div>
            <div className="etc-composer-actions etc-transition-actions">
              <button type="button" className="etc-button is-ok" disabled={actionDisabled || busy === "done"} onClick={() => runAction("done", { type: "transition", action: "done" })}>{t("标记完成")}</button>
              <button type="button" className="etc-button" disabled={actionDisabled || busy === "review"} onClick={() => runAction("review", { type: "transition", action: "review" })}>{t("转待验收")}</button>
              <button type="button" className="etc-button" disabled={actionDisabled || busy === "failed"} onClick={() => runAction("failed", { type: "transition", action: "failed" })}>{t("标记失败")}</button>
              <button type="button" className="etc-button" disabled={actionDisabled || busy === "blocked"} onClick={() => runAction("blocked", { type: "transition", action: "blocked" })}>{t("标记阻塞")}</button>
              <button type="button" className="etc-button" disabled={actionDisabled || busy === "release"} onClick={() => runAction("release", { type: "transition", action: "release" })}>{t("释放任务")}</button>
            </div>
          </>}

          {status === "todo" && <>
            <p className="etc-composer-hint">{t("任务待领取。可指定执行 Bot，留空则使用任务源默认值。")}</p>
            <div className="etc-prompt-row">
              <input value={claimBot} onChange={event => { setClaimBot(event.target.value); if (actionError) setActionError(""); }} maxLength={120} disabled={actionDisabled}
                aria-label={t("执行 Bot（可选）")} placeholder={t("执行 Bot（可选）")}/>
              <button type="button" className="etc-button is-primary" disabled={actionDisabled || busy === "claim"}
                onClick={() => runAction("claim", { type: "claim", ...(claimBot.trim() ? { bot: claimBot.trim() } : {}) }, { clearBot: true })}>
                {busy === "claim" ? <><LoaderCircle size={14} className="spin" aria-hidden="true"/>{t("领取中…")}</> : <><Play size={14} aria-hidden="true"/>{t("领取任务")}</>}
              </button>
            </div>
            <div className="etc-composer-actions">
              <button type="button" className="etc-button" disabled={actionDisabled || busy === "hidden"} onClick={() => runAction("hidden", { type: "update", patch: { hidden: !task.hidden } })}>
                {task.hidden ? t("恢复显示") : t("隐藏任务")}
              </button>
              <button type="button" className="etc-button is-danger" disabled={actionDisabled} onClick={() => setConfirm("cancel-task")}>{t("取消任务")}</button>
            </div>
          </>}

          {["done", "failed", "blocked", "cancelled"].includes(status) && <>
            {resultText && <p className="etc-composer-hint">{t("结果：{0}", resultText.slice(0, 400))}</p>}
            <div className="etc-composer-actions">
              <button type="button" className="etc-button is-primary" disabled={actionDisabled || busy === "reopen"} onClick={() => runAction("reopen", { type: "transition", action: "reopen" })}>
                {busy === "reopen" ? <><LoaderCircle size={14} className="spin" aria-hidden="true"/>{t("重开中…")}</> : <><RotateCcw size={14} aria-hidden="true"/>{t("重开")}</>}
              </button>
              <button type="button" className="etc-button" disabled={actionDisabled || busy === "hidden"} onClick={() => runAction("hidden", { type: "update", patch: { hidden: !task.hidden } })}>
                {task.hidden ? t("恢复显示") : t("隐藏任务")}
              </button>
              {["failed", "blocked"].includes(status) && <button type="button" className="etc-button is-danger" disabled={actionDisabled} onClick={() => setConfirm("cancel-task")}>{t("取消任务")}</button>}
            </div>
          </>}
        </footer>}

        <details className="etc-timeline">
          <summary>{t("最近动态")}<small>{task.eventsTotal > events.length ? t("显示最近 {0} / 共 {1} 条", events.length, task.eventsTotal) : t("共 {0} 条", task.eventsTotal)}</small></summary>
          {events.length ? <ol>{events.map((event, index) => <li key={`${event.at}:${event.action}:${index}`} data-action={event.action}>
            <span className="etc-event-head"><b>{eventActionLabel(event.action)}</b>{event.actor && <span>{event.actor}</span>}<time>{taskTimeText(event.at, locale)}</time></span>
            {event.detail && <p>{event.detail}</p>}
          </li>)}</ol> : <p className="etc-muted">{t("暂无动态")}</p>}
        </details>

        {actionsAvailable && <details className="etc-comment-panel">
          <summary><MessageSquare size={13} aria-hidden="true"/>{t("评论任务")}</summary>
          <form className="etc-prompt-row" onSubmit={submitComment}>
            <textarea value={commentText} onChange={event => { setCommentText(event.target.value); if (actionError) setActionError(""); }} rows={2} maxLength={20_000} disabled={actionDisabled}
              aria-label={t("评论内容")} placeholder={t("写一条进展或评论")}/>
            <button type="submit" className="etc-button is-primary" disabled={actionDisabled || busy === "comment"}>
              {busy === "comment" ? <><LoaderCircle size={14} className="spin" aria-hidden="true"/>{t("发送中…")}</> : <><Send size={14} aria-hidden="true"/>{t("发表评论")}</>}
            </button>
          </form>
        </details>}

        {controlAvailable && actionsAvailable && <details className="etc-edit-panel">
          <summary><Pencil size={13} aria-hidden="true"/>{t("编辑任务")}</summary>
          <form className="etc-edit-form" key={task.id} onSubmit={submitEdit}>
            <label className="etc-edit-wide">{t("标题")}
              <input name="title" defaultValue={task.title} maxLength={200} required disabled={actionDisabled}/>
            </label>
            <div className="etc-edit-grid">
              <label>{t("紧急度")}
                <select name="priority" defaultValue={task.priority} disabled={actionDisabled}>
                  {["P0", "P1", "P2", "P3"].map(value => <option key={value} value={value}>{value}</option>)}
                </select>
              </label>
              <label>{t("截止")}
                <input name="due" type="date" defaultValue={(task.dueAt || "").slice(0, 10)} disabled={actionDisabled}/>
              </label>
              <label>{t("预估(分)")}
                <input name="estMinutes" type="number" min={0} max={1_000_000} defaultValue={task.estMinutes} disabled={actionDisabled}/>
              </label>
              <label>{t("周期")}
                <select name="cycle" defaultValue={task.cycle} disabled={actionDisabled}>
                  {["once", "daily", "weekly", "monthly", "interval"].map(value => <option key={value} value={value}>{cycleLabel(value)}</option>)}
                </select>
              </label>
              <label>{t("间隔天数")}
                <input name="cycleInterval" type="number" min={0} max={3650} defaultValue={task.cycleInterval} disabled={actionDisabled}/>
              </label>
              <label>{t("设备")}
                <input name="device" defaultValue={task.device} maxLength={120} disabled={actionDisabled}/>
              </label>
              <label>{t("项目")}
                <input name="project" defaultValue={task.project} maxLength={120} disabled={actionDisabled}/>
              </label>
              <label>{t("执行 Bot")}
                <input name="bot" defaultValue={task.bot} maxLength={64} disabled={actionDisabled}/>
              </label>
              <label className="etc-edit-wide">{t("标签")}
                <input name="tags" defaultValue={task.tags.join(", ")} maxLength={2000} placeholder={t("用逗号分隔")} disabled={actionDisabled}/>
              </label>
            </div>
            <label className="etc-edit-wide">{t("任务说明")}
              <textarea name="body" rows={3} defaultValue={task.body} maxLength={20_000} disabled={actionDisabled}/>
            </label>
            <div className="etc-composer-actions">
              <button type="submit" className="etc-button is-primary" disabled={actionDisabled || busy === "edit"}>
                {busy === "edit" ? <><LoaderCircle size={14} className="spin" aria-hidden="true"/>{t("保存中…")}</> : t("保存修改")}
              </button>
              <button type="button" className="etc-button" disabled={actionDisabled} onClick={event => {
                const form = event.currentTarget.form;
                if (form) form.reset();
              }}>{t("重置")}</button>
            </div>
          </form>
        </details>}
      </>}
    </div>

    {confirm && <CreationDialog title={confirmTitle} close={() => setConfirm(undefined)} closeLabel={t("关闭确认")} showHost={false}>
      <p>{confirmBody}</p>
      <div className="quick-actions">
        <button type="button" disabled={!!busy} onClick={() => setConfirm(undefined)}>{t("取消")}</button>
        <button type="button" className="text-danger" disabled={!!busy} onClick={() => {
          const next = confirmAction();
          const key = confirm === "review-reopen" ? "reopen" : confirm === "stop-cancel" ? "stop" : "cancel";
          void performActions(key, [next.action], { clearComposer: next.clearComposer });
        }}>{busy ? t("处理中…") : confirmTitle.replace(/？$/, "")}</button>
      </div>
    </CreationDialog>}

    {confirmAttachment && <CreationDialog title={t("删除附件？")} close={() => setConfirmAttachment(undefined)} closeLabel={t("关闭确认")} showHost={false}>
      <p>{t("附件“{0}”会从任务中永久移除。", confirmAttachment.name)}</p>
      <div className="quick-actions">
        <button type="button" disabled={!!attachmentBusyId} onClick={() => setConfirmAttachment(undefined)}>{t("取消")}</button>
        <button type="button" className="text-danger" disabled={!!attachmentBusyId} onClick={() => { if (confirmAttachment) void removeAttachment(confirmAttachment); }}>
          {attachmentBusyId ? t("删除中…") : t("删除附件")}
        </button>
      </div>
    </CreationDialog>}

    {preview && <CreationDialog title={preview.name} close={() => {
      if (previewRef.current) { URL.revokeObjectURL(previewRef.current.url); previewRef.current = undefined; }
      setPreview(undefined);
    }} closeLabel={t("关闭预览")} showHost={false} className="etc-preview-dialog">
      <img className="etc-attachment-image" src={preview.url} alt={preview.name}/>
    </CreationDialog>}
  </div>;
}

function TranscriptPart({ part, interactiveCards, busyKey, runAction }: {
  part: TaskProviderTranscriptPart;
  interactiveCards: boolean;
  busyKey?: string;
  runAction: (key: string, action: TaskProviderAction, options?: { clearComposer?: boolean; clearBot?: boolean }) => void;
}) {
  switch (part.t) {
    case "step":
      return <div className="etc-step"><span>{t("第 {0} 步", part.n && part.n > 0 ? part.n : 1)}</span></div>;
    case "user":
      return <div className="etc-part etc-user">
        <span className="etc-user-tag">{t("用户")}</span>
        <div className="etc-user-text">{part.text ?? ""}</div>
      </div>;
    case "reason":
      return <details className="etc-part etc-reason">
        <summary><ChevronRight size={13} aria-hidden="true"/><span>{t("思考")}</span>{part.done === false && <em>{t("思考中…")}</em>}</summary>
        <pre>{part.text ?? ""}</pre>
      </details>;
    case "text":
      return <div className={`etc-part etc-text${part.done === false ? " is-streaming" : ""}`}>
        <MarkdownText text={part.text ?? ""}/>
        {part.done === false && <span className="etc-stream-cursor" aria-hidden="true"/>}
      </div>;
    case "tool": {
      const status = part.status || "running";
      const statusText = status === "streaming" ? t("接收参数…") : status === "running" ? t("运行中") : status === "completed" ? t("完成") : status === "error" ? t("失败") : status;
      const output = part.error || part.output || "";
      return <div className={`etc-part etc-tool is-${status}`} data-status={status}>
        <div className="etc-tool-head">
          <strong>{part.name || "tool"}</strong>
          <span className="etc-tool-status">{statusText}</span>
        </div>
        {toolArg(part) && <div className="etc-tool-arg">{toolArg(part)}</div>}
        {output && <details className="etc-tool-output">
          <summary>{part.error ? t("错误") : t("输出")}</summary>
          <pre>{output}</pre>
        </details>}
      </div>;
    }
    case "question":
      return <QuestionCard question={{ id: part.id ?? "", title: part.title || t("需要你回答"), fields: part.fields ?? [], state: part.state, answer: part.answer }}
        interactive={interactiveCards && part.state !== "answered" && part.state !== "cancelled"} busyKey={busyKey} runAction={runAction}/>;
    case "permission":
      return <PermissionCard permission={{ id: part.id ?? "", action: part.action ?? "", resources: part.resources ?? [], message: part.message ?? "", state: part.state, decision: part.decision }}
        interactive={interactiveCards && part.state !== "answered"} busyKey={busyKey} runAction={runAction}/>;
    case "error":
      return <div className="etc-part etc-error" role="alert"><AlertTriangle size={15} aria-hidden="true"/><span>{part.message || t("执行出错")}</span></div>;
    default:
      return null;
  }
}

function toolArg(part: TaskProviderTranscriptPart): string {
  const input = part.input ?? {};
  for (const key of ["command", "filePath", "path", "pattern", "query", "url", "description", "name"]) {
    const value = input[key];
    if (typeof value === "string" && value) return value.replace(/\s+/g, " ").slice(0, 180);
  }
  if (part.inputText) return part.inputText.replace(/\s+/g, " ").slice(0, 180);
  if (Object.keys(input).length) {
    try { return JSON.stringify(input).replace(/\s+/g, " ").slice(0, 180); } catch { /* ignore */ }
  }
  return "";
}

function QuestionCard({ question, interactive, busyKey, runAction }: {
  question: QuestionData;
  interactive: boolean;
  busyKey?: string;
  runAction: (key: string, action: TaskProviderAction) => void;
}) {
  const [choices, setChoices] = useState<Record<string, string | string[]>>({});
  const [custom, setCustom] = useState<Record<string, string>>({});
  const [localError, setLocalError] = useState("");
  const busy = !!busyKey;
  const pending = question.state === "pending";
  const isInteractive = interactive && pending && !busy;
  const cardKey = `form:${question.id}`;
  const submit = () => {
    const answer: TaskProviderFormAnswer = {};
    for (const field of question.fields) {
      const customText = (custom[field.key] ?? "").trim();
      const selected = choices[field.key];
      if (customText) answer[field.key] = customText;
      else if (Array.isArray(selected) && selected.length) answer[field.key] = selected;
      else if (typeof selected === "string" && selected) answer[field.key] = selected;
    }
    if (!Object.keys(answer).length) { setLocalError(t("先选一个选项或输入答案")); return; }
    setLocalError("");
    runAction(cardKey, { type: "interact", kind: "form", payload: { formID: question.id, answer } });
  };
  return <div className="etc-part etc-question" data-state={question.state ?? (pending ? "pending" : "done")}>
    <div className="etc-card-title">{question.title || t("需要你回答")}</div>
    {!pending ? <p className="etc-card-done">{question.state === "cancelled" ? t("已取消") : question.answer ? t("已回答：{0}", JSON.stringify(question.answer)) : t("已处理")}</p> : <>
      {question.fields.map(field => <div className="etc-field" key={field.key}>
        {field.title && <div className="etc-field-label">{field.title}</div>}
        {field.description && <div className="etc-field-desc">{field.description}</div>}
        {field.options && field.options.length > 0 && <div className="etc-field-options" role="group" aria-label={field.title || field.key}>
          {field.options.map(option => {
            const current = choices[field.key];
            const selected = Array.isArray(current) ? current.includes(option.value) : current === option.value;
            return <button key={option.value} type="button" className={`etc-option${selected ? " is-selected" : ""}`} aria-pressed={selected}
              title={option.description} disabled={!isInteractive}
              onClick={() => {
                if (field.type === "multiselect") {
                  setChoices(previous => {
                    const list = Array.isArray(previous[field.key]) ? previous[field.key] as string[] : [];
                    return { ...previous, [field.key]: list.includes(option.value) ? list.filter(value => value !== option.value) : [...list, option.value] };
                  });
                } else setChoices(previous => ({ ...previous, [field.key]: option.value }));
              }}>{option.label || option.value}</button>;
          })}
        </div>}
        {field.custom && <input className="etc-field-custom" value={custom[field.key] ?? ""} maxLength={4000} disabled={!isInteractive}
          aria-label={t("自定义答案：{0}", field.title || field.key)} placeholder={t("或直接输入答案")}
          onChange={event => setCustom(previous => ({ ...previous, [field.key]: event.target.value }))}/>}
      </div>)}
      {localError && <p className="etc-card-error" role="alert">{localError}</p>}
      {interactive ? <div className="etc-card-actions">
        <button type="button" className="etc-button is-primary" disabled={!isInteractive} onClick={submit}>
          {busyKey === cardKey ? <><LoaderCircle size={14} className="spin" aria-hidden="true"/>{t("提交中…")}</> : t("提交答复")}
        </button>
      </div> : <p className="etc-card-done">{t("等待回答")}</p>}
    </>}
  </div>;
}

function PermissionCard({ permission, interactive, busyKey, runAction }: {
  permission: PermissionData;
  interactive: boolean;
  busyKey?: string;
  runAction: (key: string, action: TaskProviderAction) => void;
}) {
  const busy = !!busyKey;
  const pending = permission.state === "pending";
  const isInteractive = interactive && pending && !busy;
  const cardKey = `permission:${permission.id}`;
  return <div className="etc-part etc-permission" data-state={permission.state ?? (pending ? "pending" : "done")}>
    <div className="etc-card-title">{t("需要你授权：{0}", permission.action || t("操作"))}</div>
    {permission.message && <div className="etc-field-desc">{permission.message}</div>}
    {permission.resources.length > 0 && <pre className="etc-perm-resources">{permission.resources.join("\n")}</pre>}
    {!pending ? <p className="etc-card-done">{permission.decision ? t("已处理：{0}", permission.decision) : t("已处理")}</p>
      : interactive ? <div className="etc-card-actions">
        {([["once", t("允许一次"), "is-primary"], ["always", t("总是允许"), ""], ["reject", t("拒绝"), "is-danger"]] as const).map(([decision, label, className]) =>
          <button key={decision} type="button" className={`etc-button ${className}`} disabled={!isInteractive}
            onClick={() => runAction(cardKey, { type: "interact", kind: "permission", payload: { requestID: permission.id, decision } })}>
            {busyKey === cardKey ? <LoaderCircle size={14} className="spin" aria-hidden="true"/> : null}{label}
          </button>)}
      </div> : <p className="etc-card-done">{t("等待授权")}</p>}
  </div>;
}

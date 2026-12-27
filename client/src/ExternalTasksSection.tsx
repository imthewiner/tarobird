import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ChevronRight, Folder, ListTodo, LoaderCircle, Monitor, RefreshCw } from "lucide-react";
import type { TaskProviderTask, TaskProviderTasks } from "../../src/client-protocol/task-providers.js";
import type { TaskTransport } from "./task-transport.js";
import { formatRowTime } from "./conversation-inbox.js";
import { HubHttpError } from "./http-error.js";
import { t, useLocale } from "./i18n.js";
import { useLocalDay } from "./local-day.js";
import { runStatusLabel, sortTasksByActivity, statusLabel, taskActivityAt, taskErrorText } from "./task-board-common.js";
import { loadProviderTasks } from "./task-providers.js";
import "./external-task.css";

export type ExternalTaskSelection = { providerId: string; taskId: string };

const LIST_POLL_MS = 15_000;

/** Opt-in external task group for the desktop sidebar and the phone inbox.
 * It is separate from native conversation rows and never joins native unread,
 * pin or archive state. */
export function ExternalTasksSection({ connection, enabled, online, visible = true, selected, onOpen, onOpenBoard, refreshToken = 0, variant = "sidebar" }: {
  connection: TaskTransport;
  enabled: boolean;
  online: boolean;
  visible?: boolean;
  selected?: ExternalTaskSelection;
  onOpen: (selection: ExternalTaskSelection) => void;
  onOpenBoard?: () => void;
  refreshToken?: number;
  variant?: "sidebar" | "mobile";
}) {
  const locale = useLocale();
  useLocalDay();
  const [data, setData] = useState<TaskProviderTasks>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [unavailable, setUnavailable] = useState(false);
  const seq = useRef(0);
  const abort = useRef<AbortController | undefined>(undefined);
  const hasData = useRef(false);

  const load = useCallback(async (quiet: boolean) => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    const current = ++seq.current;
    if (!quiet) setLoading(true);
    try {
      const next = await loadProviderTasks(connection, { status: "all", limit: 50 }, controller.signal);
      if (controller.signal.aborted || current !== seq.current) return;
      hasData.current = true;
      setData(next);
      setUnavailable(false);
      setError("");
    } catch (cause) {
      if (controller.signal.aborted || current !== seq.current) return;
      const code = cause instanceof HubHttpError ? cause.code : "";
      if (code === "task_provider_not_found" || code === "task_provider_disabled") {
        hasData.current = false;
        setData(undefined);
        setUnavailable(true);
        setError("");
      } else if (!quiet || !hasData.current) {
        setError(taskErrorText(cause, "list"));
      }
    } finally {
      if (!controller.signal.aborted && current === seq.current && !quiet) setLoading(false);
    }
  }, [connection]);

  useEffect(() => {
    seq.current++;
    abort.current?.abort();
    abort.current = undefined;
    setData(undefined);
    setError("");
    setUnavailable(false);
    setLoading(false);
    hasData.current = false;
    if (!enabled || !online || !visible) return;
    void load(false);
    const timer = setInterval(() => {
      if (!document.hidden && connection.state.status === "online") void load(true);
    }, LIST_POLL_MS);
    const checkVisibility = () => {
      if (!document.hidden && connection.state.status === "online") void load(true);
    };
    document.addEventListener("visibilitychange", checkVisibility);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", checkVisibility);
      seq.current++;
      abort.current?.abort();
    };
  }, [connection, enabled, online, visible, load, refreshToken]);

  const tasks = useMemo(() => sortTasksByActivity(data?.tasks ?? []), [data]);
  if (!enabled || !online || unavailable) return null;

  return <section className={`external-tasks-section is-${variant}`} aria-label={t("外部任务")} data-provider={data?.providerId}>
    <header className="external-tasks-head">
      <span className="external-tasks-heading">
        <ListTodo size={14} aria-hidden="true"/>
        <span>{t("外部任务")}</span>
        {data?.providerName && <small>{data.providerName}</small>}
      </span>
      <span className="external-tasks-tools">
        {loading && <LoaderCircle size={13} className="spin" aria-hidden="true"/>}
        <button type="button" className="external-tasks-refresh" aria-label={t("刷新外部任务")} title={t("刷新外部任务")} disabled={loading} onClick={() => void load(false)}>
          <RefreshCw size={13} aria-hidden="true"/>
        </button>
      </span>
    </header>
    {error && <p className="external-tasks-error" role="alert"><AlertTriangle size={14} aria-hidden="true"/><span>{error}</span><button type="button" onClick={() => void load(false)}>{t("重试")}</button></p>}
    {!data && loading && <p className="external-tasks-loading" role="status"><LoaderCircle size={14} className="spin" aria-hidden="true"/>{t("正在读取外部任务…")}</p>}
    {data && tasks.length === 0 && <p className="external-tasks-empty">{t("暂无外部任务")}</p>}
    {tasks.map(task => <ExternalTaskRow key={`${data!.providerId}:${task.id}`} providerId={data!.providerId} task={task} locale={locale}
      selected={selected?.providerId === data!.providerId && selected.taskId === task.id} onOpen={onOpen}/>)}
    {data && onOpenBoard && <button type="button" className="external-tasks-more" onClick={onOpenBoard}>{t("打开外部任务看板")}<ChevronRight size={13} aria-hidden="true"/></button>}
  </section>;
}

function ExternalTaskRow({ providerId, task, locale, selected, onOpen }: {
  providerId: string;
  task: TaskProviderTask;
  locale: ReturnType<typeof useLocale>;
  selected: boolean;
  onOpen: (selection: ExternalTaskSelection) => void;
}) {
  const status = task.status;
  const run = task.run;
  const runLabel = run ? runStatusLabel(run.status) || statusLabel(status) : statusLabel(status);
  const meta = [task.device, task.project].filter(Boolean);
  const label = t("外部任务 {0}：{1}，{2}", task.id, task.title || task.id, statusLabel(status));
  return <button type="button" className={`external-task-row is-${status}${selected ? " is-selected" : ""}`}
    data-status={status} data-task-id={task.id} data-provider-id={providerId}
    aria-label={label} aria-current={selected ? "page" : undefined} onClick={() => onOpen({ providerId, taskId: task.id })}>
    <span className="external-task-rail" aria-hidden="true"/>
    <span className="external-task-main">
      <span className="external-task-top">
        <span className={`external-task-status is-${status}`}><i aria-hidden="true"/>{statusLabel(status)}</span>
        <span className="external-task-id">{task.id}</span>
        <span className="external-task-badge"><ListTodo size={10} aria-hidden="true"/>{t("外部任务")}</span>
        <span className="external-task-time">{formatRowTime(taskActivityAt(task), locale)}</span>
      </span>
      <span className="external-task-title">{task.title || task.id}</span>
      <span className="external-task-meta">
        {task.device && <span><Monitor size={11} aria-hidden="true"/>{task.device}</span>}
        {task.project && <span><Folder size={11} aria-hidden="true"/>{task.project}</span>}
        <span className="external-task-run" title={run?.lastLine || runLabel}>{runLabel}{run?.lastLine ? ` · ${run.lastLine}` : ""}</span>
      </span>
    </span>
    <ChevronRight size={14} className="external-task-chevron" aria-hidden="true"/>
  </button>;
}

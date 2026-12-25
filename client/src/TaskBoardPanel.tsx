import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  Activity, AlertTriangle, Bot, CalendarClock, ChevronLeft, ChevronRight, CircleCheck, Clock3,
  Folder, Inbox, Info, ListTodo, LoaderCircle, Monitor, RefreshCw, Search, Tag,
} from "lucide-react";
import type {
  TaskProviderCatalog, TaskProviderEvent, TaskProviderTask, TaskProviderTaskDetail,
  TaskProviderTaskDetailResponse, TaskProviderTasks,
} from "../../src/client-protocol/task-providers.js";
import type { HubConnection } from "./connection.js";
import { CreationDialog } from "./CreationDialog.js";
import { HubHttpError } from "./http-error.js";
import { localeIntlTag, t, useLocale } from "./i18n.js";
import { loadProviderTaskDetail, loadProviderTasks, loadTaskCatalog } from "./task-providers.js";
import "./task-board.css";

type TaskFilter = "all" | "doing" | "todo" | "review" | "attention" | "done";

const FILTERS: readonly TaskFilter[] = ["all", "doing", "todo", "review", "attention", "done"];
const LIST_POLL_MS = 15_000;
const DETAIL_POLL_MS = 6_000;

function taskErrorText(error: unknown, operation: "list" | "detail" | "catalog"): string {
  const code = error instanceof HubHttpError ? error.code : "";
  if (code === "task_provider_unauthorized") return t("任务源令牌无效或已过期，请到设置 → 任务源更新。");
  if (code === "task_provider_unreachable" || code === "task_provider_timeout") return t("无法连接任务源，请检查网络与看板地址。");
  if (code === "task_provider_not_found" || code === "task_provider_disabled") return t("任务源不存在或已停用，请到设置 → 任务源检查。");
  if (code === "task_provider_rejected") return t("任务源拒绝了请求，请检查任务状态或看板日志。");
  if (operation === "detail") return t("无法读取任务详情，请稍后重试。");
  if (operation === "catalog") return t("无法读取任务源设置，请检查连接后重试。");
  return t("无法读取任务，请检查任务源连接后重试。");
}

function statusLabel(status: string): string {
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

function eventActionLabel(action: string): string {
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
    default: return action;
  }
}

function runStatusLabel(status: string): string {
  switch (status) {
    case "running": return t("运行中");
    case "starting": return t("启动中");
    case "waiting": return t("等待中");
    case "review": return t("待验收");
    case "done": return t("已完成");
    case "failed": return t("失败");
    case "blocked": return t("受阻");
    case "cancelled": return t("已取消");
    default: return status ? statusLabel(status) : status;
  }
}

function timeText(value: string, locale: ReturnType<typeof useLocale>): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(localeIntlTag(locale), { dateStyle: "short", timeStyle: "short" }).format(date);
}

function durationText(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${rest}s`;
  return `${rest}s`;
}

function matchesFilter(task: TaskProviderTask, filter: TaskFilter): boolean {
  if (filter === "all") return true;
  if (filter === "attention") return task.status === "blocked" || task.status === "failed";
  return task.status === filter;
}

function taskMatchesQuery(task: TaskProviderTask, query: string): boolean {
  if (!query) return true;
  const haystack = [task.id, task.title, task.device, task.project, task.runDevice, task.bot, task.owner, ...task.tags]
    .join("\n")
    .toLocaleLowerCase();
  return query.split(/\s+/).filter(Boolean).every(word => haystack.includes(word));
}

export function TaskBoardPanel({ connection, close }: { connection: HubConnection; close: () => void }) {
  const locale = useLocale();
  const online = useSyncExternalStore(
    useCallback(notify => connection.subscribe(notify), [connection]),
    () => connection.state.status === "online",
    () => connection.state.status === "online",
  );
  const [catalog, setCatalog] = useState<TaskProviderCatalog>();
  const [providerId, setProviderId] = useState<string>();
  const [data, setData] = useState<TaskProviderTasks>();
  const [loading, setLoading] = useState(false);
  const [catalogError, setCatalogError] = useState("");
  const [listError, setListError] = useState("");
  const [filter, setFilter] = useState<TaskFilter>("all");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<{ providerId: string; id: string }>();
  const [detail, setDetail] = useState<TaskProviderTaskDetailResponse>();
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");
  const listSeq = useRef(0);
  const listAbort = useRef<AbortController | undefined>(undefined);
  const detailSeq = useRef(0);
  const detailAbort = useRef<AbortController | undefined>(undefined);

  const providers = useMemo(() => (catalog?.providers ?? []).filter(provider => provider.enabled), [catalog]);
  const selectedProvider = providers.find(provider => provider.id === providerId);
  const tasks = data?.tasks ?? [];

  useEffect(() => {
    const controller = new AbortController();
    if (!online) return () => controller.abort();
    setCatalogError("");
    void loadTaskCatalog(connection, controller.signal)
      .then(next => {
        if (controller.signal.aborted) return;
        setCatalog(next);
        setProviderId(current => {
          if (current && next.providers.some(provider => provider.id === current && provider.enabled)) return current;
          const reachable = next.providers.find(provider => provider.enabled && provider.reachable);
          const enabled = next.providers.find(provider => provider.enabled);
          return next.targetProviderId ?? reachable?.id ?? enabled?.id;
        });
      })
      .catch(error => {
        if (!controller.signal.aborted) setCatalogError(taskErrorText(error, "catalog"));
      });
    return () => controller.abort();
  }, [connection, online]);

  const loadTasks = useCallback(async (provider: string, quiet: boolean) => {
    listAbort.current?.abort();
    const controller = new AbortController();
    listAbort.current = controller;
    const seq = ++listSeq.current;
    if (!quiet) setLoading(true);
    try {
      const next = await loadProviderTasks(connection, { providerId: provider, limit: 500 }, controller.signal);
      if (controller.signal.aborted || seq !== listSeq.current) return;
      setData(next);
      setListError("");
    } catch (error) {
      if (controller.signal.aborted || seq !== listSeq.current) return;
      if (!quiet) setListError(taskErrorText(error, "list"));
    } finally {
      if (!controller.signal.aborted && seq === listSeq.current && !quiet) setLoading(false);
    }
  }, [connection]);

  useEffect(() => {
    listSeq.current++;
    listAbort.current?.abort();
    listAbort.current = undefined;
    setData(undefined);
    setListError("");
    setLoading(false);
    setSelected(undefined);
    setDetail(undefined);
    setDetailError("");
    if (!online || !providerId) return;
    void loadTasks(providerId, false);
    const timer = setInterval(() => {
      if (!document.hidden && connection.state.status === "online") void loadTasks(providerId, true);
    }, LIST_POLL_MS);
    return () => {
      clearInterval(timer);
      listSeq.current++;
      listAbort.current?.abort();
    };
  }, [providerId, online, connection, loadTasks]);

  const loadDetail = useCallback(async (provider: string, id: string, quiet: boolean) => {
    detailAbort.current?.abort();
    const controller = new AbortController();
    detailAbort.current = controller;
    const seq = ++detailSeq.current;
    if (!quiet) {
      setDetailLoading(true);
      setDetail(undefined);
    }
    setDetailError("");
    try {
      const next = await loadProviderTaskDetail(connection, provider, id, controller.signal);
      if (controller.signal.aborted || seq !== detailSeq.current) return;
      setDetail(next);
    } catch (error) {
      if (controller.signal.aborted || seq !== detailSeq.current) return;
      if (!quiet) setDetailError(taskErrorText(error, "detail"));
    } finally {
      if (!controller.signal.aborted && seq === detailSeq.current && !quiet) setDetailLoading(false);
    }
  }, [connection]);

  useEffect(() => {
    detailSeq.current++;
    detailAbort.current?.abort();
    detailAbort.current = undefined;
    setDetail(undefined);
    setDetailError("");
    setDetailLoading(false);
    if (!selected || !online) return;
    void loadDetail(selected.providerId, selected.id, false);
    const timer = setInterval(() => {
      if (!document.hidden && connection.state.status === "online") void loadDetail(selected.providerId, selected.id, true);
    }, DETAIL_POLL_MS);
    return () => {
      clearInterval(timer);
      detailSeq.current++;
      detailAbort.current?.abort();
    };
  }, [selected, online, connection, loadDetail]);

  const filteredTasks = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return tasks.filter(task => matchesFilter(task, filter) && taskMatchesQuery(task, needle));
  }, [tasks, filter, query]);

  const counts = useMemo(() => {
    const result: Record<TaskFilter, number> = { all: tasks.length, doing: 0, todo: 0, review: 0, attention: 0, done: 0 };
    for (const task of tasks) {
      if (task.status === "doing") result.doing++;
      else if (task.status === "todo") result.todo++;
      else if (task.status === "review") result.review++;
      else if (task.status === "blocked" || task.status === "failed") result.attention++;
      else if (task.status === "done") result.done++;
    }
    return result;
  }, [tasks]);

  const filterLabel = (value: TaskFilter): string => {
    switch (value) {
      case "all": return t("全部");
      case "doing": return t("进行中");
      case "todo": return t("待办");
      case "review": return t("待验收");
      case "attention": return t("异常");
      case "done": return t("已完成");
    }
  };

  const providerName = data?.providerName ?? selectedProvider?.name ?? "";
  const activeError = catalogError || listError || (!online ? t("当前离线，暂时无法读取外部任务。") : "");
  const showSetupHint = !!catalog && providers.length === 0;
  const showUnreachable = !!selectedProvider && !selectedProvider.reachable && !loading && !data && !listError;

  return <CreationDialog title={t("外部任务")} close={close} closeLabel={t("关闭外部任务")} movable mobilePage showHost={false} className="task-board-dialog">
    <div className="task-board">
      {selected ? <>
        <div className="task-board-detail-head">
          <button type="button" className="task-board-back" onClick={() => setSelected(undefined)}><ChevronLeft size={16} aria-hidden="true"/>{t("返回任务列表")}</button>
          <button type="button" className="icon-button" aria-label={t("刷新任务详情")} title={t("刷新任务详情")} disabled={detailLoading || !online} onClick={() => void loadDetail(selected.providerId, selected.id, false)}><RefreshCw size={16} className={detailLoading ? "spin" : undefined}/></button>
        </div>
        {detailError && <p className="task-board-error" role="alert"><AlertTriangle size={15} aria-hidden="true"/>{detailError}</p>}
        {!online && <p className="task-board-error" role="alert"><AlertTriangle size={15} aria-hidden="true"/>{t("当前离线，暂时无法读取外部任务。")}</p>}
        {detailLoading && !detail && <p className="task-board-loading" role="status"><LoaderCircle size={16} className="spin" aria-hidden="true"/>{t("正在读取任务详情…")}</p>}
        {detail && <TaskDetail task={detail.task} events={detail.events} providerName={detail.providerName} locale={locale}/>}
        {!detailLoading && !detail && !detailError && !online && <div className="task-board-empty"><Inbox size={26} aria-hidden="true"/><strong>{t("无法打开任务详情")}</strong></div>}
      </> : <>
        <header className="task-board-intro">
          <div className="task-board-intro-copy">
            <p className="task-board-eyebrow"><ListTodo size={15} aria-hidden="true"/>{t("外部任务源")}{providerName ? ` · ${providerName}` : ""}</p>
            <p className="task-board-hint">{t("这些任务来自外部任务看板，与本地对话分开显示。在对话输入 @设备/@项目 或 /task 可发布任务。")}</p>
          </div>
          <div className="task-board-tools">
            {providers.length > 1 && <select aria-label={t("选择任务源")} value={providerId ?? ""} onChange={event => setProviderId(event.target.value)}>{providers.map(provider => <option key={provider.id} value={provider.id}>{provider.name}</option>)}</select>}
            <button type="button" className="icon-button" aria-label={t("刷新任务")} title={t("刷新任务")} disabled={loading || !providerId || !online} onClick={() => { if (providerId) void loadTasks(providerId, false); }}><RefreshCw size={16} className={loading ? "spin" : undefined}/></button>
          </div>
        </header>
        {activeError && <p className="task-board-error" role="alert"><AlertTriangle size={15} aria-hidden="true"/>{activeError}</p>}
        {showSetupHint && <div className="task-board-empty">
          <span className="task-board-empty-icon"><Inbox size={26} aria-hidden="true"/></span>
          <strong>{t("尚未配置任务源")}</strong>
          <p>{t("请在设置 → 任务源中添加看板地址与访问令牌。")}</p>
        </div>}
        {!catalog && !catalogError && online && <p className="task-board-loading" role="status"><LoaderCircle size={16} className="spin" aria-hidden="true"/>{t("正在读取任务源…")}</p>}
        {showUnreachable && <div className="task-board-empty">
          <span className="task-board-empty-icon"><AlertTriangle size={26} aria-hidden="true"/></span>
          <strong>{t("任务源当前不可达")}</strong>
          <p>{t("请检查看板地址、令牌与网络后再刷新。")}</p>
        </div>}
        {providers.length > 0 && <>
          <div className="task-board-summary">
            <div className="task-board-tabs" role="group" aria-label={t("任务状态筛选")}>
              {FILTERS.map(value => <button key={value} type="button" className="task-board-tab" aria-pressed={filter === value} onClick={() => setFilter(value)}>{filterLabel(value)}<span>{counts[value]}</span></button>)}
            </div>
            <label className="task-board-search">
              <Search size={15} aria-hidden="true"/>
              <input type="search" value={query} maxLength={200} aria-label={t("搜索任务")} placeholder={t("搜索任务编号、标题或项目")} onChange={event => setQuery(event.target.value)}/>
            </label>
          </div>
          {data && <div className="task-board-strip">
            <span><Clock3 size={13} aria-hidden="true"/>{t("更新于 {0}", timeText(new Date(data.fetchedAt).toISOString(), locale))}</span>
            <span>{t("共 {0} 条", tasks.length)}</span>
            {data.stats.overdue > 0 && <span className="task-board-overdue"><AlertTriangle size={13} aria-hidden="true"/>{t("已逾期 {0} 条", data.stats.overdue)}</span>}
            <span className="task-board-live"><i aria-hidden="true"/>{t("每 15 秒自动刷新")}</span>
          </div>}
          {loading && !data && <p className="task-board-loading" role="status"><LoaderCircle size={16} className="spin" aria-hidden="true"/>{t("正在读取任务…")}</p>}
          {data && <div className="task-board-list" aria-label={t("任务列表")}>
            {filteredTasks.map(task => <TaskCard key={task.id} task={task} locale={locale} onOpen={() => setSelected({ providerId: data.providerId, id: task.id })}/>)}
            {!filteredTasks.length && <div className="task-board-empty">
              <span className="task-board-empty-icon"><CircleCheck size={26} aria-hidden="true"/></span>
              <strong>{tasks.length ? t("没有符合条件的任务") : t("暂无任务")}</strong>
              <p>{tasks.length ? t("换一个状态筛选或搜索词再试。") : t("在对话里输入 @设备/@项目 或 /task 即可发布第一条任务。")}</p>
            </div>}
          </div>}
        </>}
      </>}
    </div>
  </CreationDialog>;
}

function TaskCard({ task, locale, onOpen }: { task: TaskProviderTask; locale: ReturnType<typeof useLocale>; onOpen: () => void }) {
  const runner = task.bot || task.owner;
  return <button type="button" className={`task-board-card is-${task.status}`} data-status={task.status} onClick={onOpen}>
    <span className="task-board-card-top">
      <span className={`task-board-status is-${task.status}`}>{statusLabel(task.status)}</span>
      <span className="task-board-id">{task.id}</span>
      <span className={`task-board-priority is-${task.priority.toLowerCase()}`}>{task.priority}</span>
      {task.attempts > 1 && <span className="task-board-attempt">{t("第 {0} 次尝试", task.attempts)}</span>}
      <ChevronRight size={16} className="task-board-chevron" aria-hidden="true"/>
    </span>
    <strong className="task-board-title">{task.title}</strong>
    {(task.device || task.project || runner || task.dueAt) && <span className="task-board-meta">
      {task.device && <span><Monitor size={13} aria-hidden="true"/>{task.device}</span>}
      {task.project && <span><Folder size={13} aria-hidden="true"/>{task.project}</span>}
      {runner && <span><Bot size={13} aria-hidden="true"/>{runner}</span>}
      {task.dueAt && <span><CalendarClock size={13} aria-hidden="true"/>{timeText(task.dueAt, locale)}</span>}
    </span>}
    {task.tags.length > 0 && <span className="task-board-tags">{task.tags.map(tag => <span key={tag}><Tag size={11} aria-hidden="true"/>{tag}</span>)}</span>}
    {task.run && <span className="task-board-progress">
      <span className="task-board-progress-head"><Activity size={13} aria-hidden="true"/>{t("当前进度")}{task.run.elapsedSeconds !== null ? ` · ${durationText(task.run.elapsedSeconds)}` : ""}{task.run.changedCount > 0 ? ` · ${t("已改 {0} 个文件", task.run.changedCount)}` : ""}</span>
      <span className="task-board-progress-line">{task.run.lastLine || t("等待输出…")}</span>
    </span>}
    {task.status === "review" && <span className="task-board-note"><Info size={13} aria-hidden="true"/>{t("等待人工验收")}</span>}
  </button>;
}

function TaskDetail({ task, events, providerName, locale }: { task: TaskProviderTaskDetail; events: TaskProviderEvent[]; providerName: string; locale: ReturnType<typeof useLocale> }) {
  const facts: Array<[string, string]> = [];
  if (task.device) facts.push([t("设备"), task.device]);
  if (task.project) facts.push([t("项目"), task.project]);
  if (task.runDevice && task.runDevice !== task.device) facts.push([t("运行设备"), task.runDevice]);
  if (task.bot) facts.push([t("Bot"), task.bot]);
  if (task.owner) facts.push([t("领取者"), task.owner]);
  if (task.finishedBy) facts.push([t("完成者"), task.finishedBy]);
  if (task.attempts > 0) facts.push([t("尝试次数"), String(task.attempts)]);
  if (task.dueAt) facts.push([t("截止时间"), timeText(task.dueAt, locale)]);
  if (task.createdAt) facts.push([t("创建时间"), timeText(task.createdAt, locale)]);
  if (task.claimedAt) facts.push([t("领取时间"), timeText(task.claimedAt, locale)]);
  if (task.updatedAt) facts.push([t("更新时间"), timeText(task.updatedAt, locale)]);
  if (task.tags.length) facts.push([t("标签"), task.tags.join(" · ")]);
  const run = task.run;
  const shownEvents = events.slice().reverse();
  return <div className="task-board-detail" data-status={task.status}>
    <section className="task-board-detail-title">
      <div className="task-board-detail-badges">
        <span className={`task-board-status is-${task.status}`}>{statusLabel(task.status)}</span>
        <span className={`task-board-priority is-${task.priority.toLowerCase()}`}>{task.priority}</span>
        <span className="task-board-id">{task.id}</span>
      </div>
      <h3>{task.title}</h3>
      <p className="task-board-source">{t("来源：{0}", providerName)}{task.updatedAt ? ` · ${t("更新于 {0}", timeText(task.updatedAt, locale))}` : ""}</p>
    </section>
    {run && <section className="task-board-run">
      <h4><Activity size={15} aria-hidden="true"/>{t("实时进度")}{run.alive ? <span className="task-board-live"><i aria-hidden="true"/>{t("运行中")}</span> : null}</h4>
      <div className="task-board-run-stats">
        <span>{t("运行状态：{0}", runStatusLabel(run.status) || statusLabel(task.status))}</span>
        {run.elapsedSeconds !== null && <span>{t("已运行 {0}", durationText(run.elapsedSeconds))}</span>}
        {run.idleSeconds !== null && <span>{t("最近输出 {0} 前", durationText(run.idleSeconds))}</span>}
        {run.changedCount > 0 && <span>{t("已改 {0} 个文件", run.changedCount)}</span>}
        {run.startedAt && <span>{t("开始于 {0}", timeText(run.startedAt, locale))}</span>}
      </div>
      {run.lastLine && <p className="task-board-run-last">{run.lastLine}</p>}
      {run.tail && <pre className="task-board-tail">{run.tail}</pre>}
    </section>}
    <section className="task-board-facts">
      <h4>{t("任务信息")}</h4>
      <dl>{facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    </section>
    {task.body && <section className="task-board-text-section">
      <h4>{t("任务说明")}</h4>
      <p className="task-board-body">{task.body}</p>
    </section>}
    {task.result && <section className="task-board-text-section">
      <h4>{t("结果")}</h4>
      <p className="task-board-body">{task.result}</p>
    </section>}
    <section className="task-board-timeline">
      <h4>{t("最近动态")}<small>{task.eventsTotal > events.length ? t("显示最近 {0} / 共 {1} 条", events.length, task.eventsTotal) : t("共 {0} 条", task.eventsTotal)}</small></h4>
      {shownEvents.length > 0 ? <ol className="task-board-events">
        {shownEvents.map((event, index) => <li key={`${event.at}:${event.action}:${index}`} className="task-board-event" data-action={event.action}>
          <span className="task-board-event-head">
            <span className="task-board-event-action">{eventActionLabel(event.action)}</span>
            {event.actor && <span className="task-board-event-actor">{event.actor}</span>}
            <time>{timeText(event.at, locale)}</time>
          </span>
          {event.detail && <p>{event.detail}</p>}
        </li>)}
      </ol> : <p className="task-board-muted">{t("暂无动态")}</p>}
    </section>
  </div>;
}

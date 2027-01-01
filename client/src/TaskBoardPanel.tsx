import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  Activity, AlertTriangle, Bot, CalendarClock, ChevronDown, ChevronLeft, ChevronRight, CircleCheck, Clock3, Eye, EyeOff,
  Folder, Inbox, Info, ListTodo, LoaderCircle, Monitor, Paperclip, Plus, RefreshCw, Search, Tag, Trash2, Upload,
} from "lucide-react";
import type {
  TaskProviderCatalog, TaskProviderEvent, TaskProviderTask, TaskProviderTaskDetail,
  TaskProviderTaskDetailResponse, TaskProviderTasks, TaskTarget,
} from "../../src/client-protocol/task-providers.js";
import type { TaskTransport } from "./task-transport.js";
import { CreationDialog } from "./CreationDialog.js";
import { TaskProviderSettings } from "./TaskProviderSettings.js";
import { t, useLocale } from "./i18n.js";
import { durationText, eventActionLabel, runStatusLabel, statusLabel, taskErrorText, taskMatchesQuery, taskTimeText as timeText } from "./task-board-common.js";
import { dispatchTask, fileToBase64, loadProviderTaskDetail, loadProviderTasks, loadTaskCatalog, sendProviderTaskAction, uploadProviderTaskAttachment } from "./task-providers.js";
import { taskAttachmentMaxBytes } from "../../src/client-protocol/task-providers.js";
import "./task-board.css";

type TaskFilter = "all" | "doing" | "todo" | "review" | "attention" | "done" | "cancelled";

const FILTERS: readonly TaskFilter[] = ["all", "doing", "todo", "review", "attention", "done", "cancelled"];
const LIST_POLL_MS = 15_000;
const DETAIL_POLL_MS = 6_000;

function matchesFilter(task: TaskProviderTask, filter: TaskFilter): boolean {
  if (filter === "all") return true;
  if (filter === "attention") return task.status === "blocked" || task.status === "failed";
  return task.status === filter;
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

/** A DOM suggestion list instead of `<datalist>`: mobile WebViews either ignore
 * datalist or show suggestions without writing the picked value back to the
 * input. Tapping an option here always fills the field and keeps free entry. */
function TaskTargetField({ id, name, label, placeholder, options, disabled }: {
  id: string;
  name: string;
  label: string;
  placeholder: string;
  options: readonly TaskTarget[];
  disabled?: boolean;
}) {
  const [value, setValue] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const input = useRef<HTMLInputElement>(null);
  const closeTimer = useRef<number | undefined>(undefined);
  const suppressOpen = useRef(false);
  const listId = `${id}-list`;
  const query = value.trim().toLowerCase();
  const selectedSlug = options.some(option => option.slug.toLowerCase() === query) ? query : "";
  const matches = useMemo(() => !query || selectedSlug ? options : options.filter(option =>
    option.slug.toLowerCase().includes(query)
    || option.name.toLowerCase().includes(query)
    || option.aliases.some(alias => alias.toLowerCase().includes(query))), [options, query, selectedSlug]);
  useEffect(() => () => { if (closeTimer.current !== undefined) window.clearTimeout(closeTimer.current); }, []);
  useEffect(() => { setActive(-1); }, [value, options]);
  const cancelClose = () => {
    if (closeTimer.current === undefined) return;
    window.clearTimeout(closeTimer.current);
    closeTimer.current = undefined;
  };
  const openList = () => {
    cancelClose();
    if (!disabled) setOpen(true);
  };
  const closeList = () => {
    cancelClose();
    setOpen(false);
    setActive(-1);
  };
  const pick = (option: TaskTarget) => {
    cancelClose();
    setValue(option.slug);
    setOpen(false);
    setActive(-1);
    suppressOpen.current = true;
    input.current?.focus();
    suppressOpen.current = false;
  };
  const move = (step: number) => {
    if (!options.length) return;
    openList();
    setActive(current => {
      if (!matches.length) return -1;
      if (current < 0) return step > 0 ? 0 : matches.length - 1;
      return (current + step + matches.length) % matches.length;
    });
  };
  return <div className="task-board-field">
    <label htmlFor={id}>{label}</label>
    <div className="task-board-combo" onBlur={event => {
      if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
      closeTimer.current = window.setTimeout(() => { setOpen(false); setActive(-1); }, 250);
    }}>
      <div className="task-board-combo-control">
        <input ref={input} id={id} name={name} type="text" value={value} maxLength={120} disabled={disabled}
          role="combobox" aria-expanded={open} aria-controls={listId} aria-autocomplete="list"
          aria-activedescendant={open && active >= 0 && matches[active] ? `${listId}-${active}` : undefined}
          placeholder={placeholder} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false}
          onChange={event => { setValue(event.target.value); openList(); }}
          onFocus={() => { if (!suppressOpen.current) openList(); }}
          onClick={openList}
          onKeyDown={event => {
            if (event.key === "ArrowDown") { event.preventDefault(); move(1); }
            else if (event.key === "ArrowUp") { event.preventDefault(); move(-1); }
            else if (event.key === "Enter" && open && active >= 0 && matches[active]) { event.preventDefault(); pick(matches[active]!); }
            else if (event.key === "Escape" && open) { event.preventDefault(); event.stopPropagation(); closeList(); }
            else if (event.key === "Tab") closeList();
          }}/>
        <ChevronDown size={15} aria-hidden="true" className={open ? "is-open" : undefined}/>
      </div>
      {open && <div id={listId} role="listbox" aria-label={label} className="task-board-combo-list">
        {matches.length ? matches.map((option, index) => {
          const selected = option.slug.toLowerCase() === selectedSlug;
          const display = option.name && option.name !== option.slug ? option.name : option.slug;
          return <button key={option.slug} id={`${listId}-${index}`} type="button" role="option" aria-selected={selected}
            className={`task-board-combo-option${index === active ? " is-active" : ""}${selected ? " is-selected" : ""}`}
            onPointerDown={cancelClose} onMouseDown={cancelClose} onMouseEnter={() => setActive(index)}
            onClick={() => pick(option)}>
            <span>{display}</span>{display !== option.slug && <small>{option.slug}</small>}
          </button>;
        }) : <p className="task-board-combo-empty">{t("无匹配项")}</p>}
      </div>}
    </div>
  </div>;
}

export function TaskBoardPanel({ connection, close, actionsAvailable = false, attachmentsAvailable = false, controlAvailable = false, localProvider = false, initialIntent, mirrorAvailable = false, onOpenTask, onLocalProviderSaved, onHostProviderSaved }: {
  connection: TaskTransport;
  close: () => void;
  actionsAvailable?: boolean;
  attachmentsAvailable?: boolean;
  controlAvailable?: boolean;
  localProvider?: boolean;
  initialIntent?: "create";
  mirrorAvailable?: boolean;
  onOpenTask?: (selection: { providerId: string; taskId: string }) => void;
  onLocalProviderSaved?: () => void;
  onHostProviderSaved?: () => void;
}) {
  const locale = useLocale();
  const online = useSyncExternalStore(
    useCallback(notify => connection.subscribe(notify), [connection]),
    () => connection.state.status === "online",
    () => connection.state.status === "online",
  );
  const [catalog, setCatalog] = useState<TaskProviderCatalog>();
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [providerId, setProviderId] = useState<string>();
  const [data, setData] = useState<TaskProviderTasks>();
  const [loading, setLoading] = useState(false);
  const [catalogError, setCatalogError] = useState("");
  const [listError, setListError] = useState("");
  const [filter, setFilter] = useState<TaskFilter>("all");
  const [showHidden, setShowHidden] = useState(false);
  const [query, setQuery] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState("");
  const [createFiles, setCreateFiles] = useState<File[]>([]);
  const [createNotice, setCreateNotice] = useState("");
  const [selected, setSelected] = useState<{ providerId: string; id: string }>();
  const [detail, setDetail] = useState<TaskProviderTaskDetailResponse>();
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [visibilityBusy, setVisibilityBusy] = useState<string>();
  const [visibilityError, setVisibilityError] = useState("");
  const listSeq = useRef(0);
  const listAbort = useRef<AbortController | undefined>(undefined);
  const detailSeq = useRef(0);
  const detailAbort = useRef<AbortController | undefined>(undefined);
  const autoCreateHandled = useRef(false);

  const providers = useMemo(() => (catalog?.providers ?? []).filter(provider => provider.enabled), [catalog]);
  const selectedProvider = providers.find(provider => provider.id === providerId);
  const tasks = data?.tasks ?? [];

  useEffect(() => {
    const controller = new AbortController();
    if (!online) return () => controller.abort();
    setCatalogError("");
    void loadTaskCatalog(connection, controller.signal, catalogRevision > 0)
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
  }, [connection, online, catalogRevision]);

  // "New external task" opens the create form directly when a source exists;
  // with no configured source the same panel shows the source setup instead.
  useEffect(() => {
    if (initialIntent !== "create" || autoCreateHandled.current) return;
    if (!online || !catalog || !providerId || providers.length === 0) return;
    autoCreateHandled.current = true;
    setCreateNotice("");
    setCreateError("");
    setCreateFiles([]);
    setCreateOpen(true);
  }, [initialIntent, online, catalog, providerId, providers.length]);

  const loadTasks = useCallback(async (provider: string, quiet: boolean, includeHidden: boolean) => {
    listAbort.current?.abort();
    const controller = new AbortController();
    listAbort.current = controller;
    const seq = ++listSeq.current;
    if (!quiet) setLoading(true);
    try {
      const next = await loadProviderTasks(connection, { providerId: provider, status: "all", ...(includeHidden ? { hidden: "all" as const } : {}), limit: 500 }, controller.signal);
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
    setVisibilityBusy(undefined);
    setVisibilityError("");
    if (!online || !providerId) return;
    void loadTasks(providerId, false, showHidden);
    const timer = setInterval(() => {
      if (!document.hidden && connection.state.status === "online") void loadTasks(providerId, true, showHidden);
    }, LIST_POLL_MS);
    return () => {
      clearInterval(timer);
      listSeq.current++;
      listAbort.current?.abort();
    };
  }, [providerId, online, connection, loadTasks, showHidden]);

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
    setVisibilityError("");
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

  const toggleHidden = useCallback(async (provider: string, task: TaskProviderTask) => {
    if (!actionsAvailable || !online || visibilityBusy) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    setVisibilityBusy(task.id);
    setVisibilityError("");
    try {
      const updated = await sendProviderTaskAction(connection, provider, task.id, { type: "update", patch: { hidden: !task.hidden } }, controller.signal);
      if (selected?.providerId === provider && selected.id === task.id) setDetail(updated);
      await loadTasks(provider, true, showHidden);
    } catch (error) {
      setVisibilityError(controller.signal.aborted ? t("操作超时，请稍后重试。") : taskErrorText(error, "action"));
    } finally {
      clearTimeout(timer);
      setVisibilityBusy(undefined);
    }
  }, [actionsAvailable, connection, loadTasks, online, selected, showHidden, visibilityBusy]);

  const filteredTasks = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return tasks.filter(task => matchesFilter(task, filter) && taskMatchesQuery(task, needle));
  }, [tasks, filter, query]);

  const counts = useMemo(() => {
    const result: Record<TaskFilter, number> = { all: tasks.length, doing: 0, todo: 0, review: 0, attention: 0, done: 0, cancelled: 0 };
    for (const task of tasks) {
      if (task.status === "doing") result.doing++;
      else if (task.status === "todo") result.todo++;
      else if (task.status === "review") result.review++;
      else if (task.status === "blocked" || task.status === "failed") result.attention++;
      else if (task.status === "done") result.done++;
      else if (task.status === "cancelled") result.cancelled++;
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
      case "cancelled": return t("已取消");
    }
  };

  const providerName = data?.providerName ?? selectedProvider?.name ?? "";
  const activeError = catalogError || listError || (!online ? t("当前离线，暂时无法读取外部任务。") : "");
  const showSetupHint = !!catalog && providers.length === 0;
  const showUnreachable = !!selectedProvider && !selectedProvider.reachable && !loading && !data && !listError;

  const closeCreate = () => {
    if (createBusy) return;
    setCreateOpen(false);
    setCreateError("");
    setCreateFiles([]);
  };

  const submitCreate = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!providerId || !online || createBusy) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const title = String(fields.get("title") ?? "").trim();
    if (!title) { setCreateError(t("先写任务标题。")); return; }
    const body = String(fields.get("body") ?? "");
    const priority = String(fields.get("priority") ?? "P2") as "P0" | "P1" | "P2" | "P3";
    const due = String(fields.get("due") ?? "").trim();
    const estMinutes = Math.max(0, Math.round(Number(fields.get("estMinutes") || 0)));
    const cycle = String(fields.get("cycle") ?? "once");
    const cycleInterval = Math.max(0, Math.round(Number(fields.get("cycleInterval") || 0)));
    if (controlAvailable && cycle === "interval" && cycleInterval < 1) { setCreateError(t("按间隔天数时需要填写大于 0 的间隔天数。")); return; }
    const device = String(fields.get("device") ?? "").trim();
    const project = String(fields.get("project") ?? "").trim();
    const bot = String(fields.get("bot") ?? "").trim();
    const tags = String(fields.get("tags") ?? "").split(/[,，]/).map(value => value.trim()).filter(Boolean);
    for (const file of createFiles) {
      if (file.size > taskAttachmentMaxBytes) { setCreateError(t("附件 {0} 超过单个 20MB 限制。", file.name)); return; }
      if (file.size === 0) { setCreateError(t("附件 {0} 是空文件。", file.name)); return; }
    }
    setCreateBusy(true);
    setCreateError("");
    const requestId = `board-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 90_000);
    try {
      const created = await dispatchTask(connection, {
        providerId, requestId, title, body, priority,
        ...(due ? { due } : {}),
        ...(device ? { device } : {}),
        ...(project ? { project } : {}),
        ...(bot ? { bot } : {}),
      }, controller.signal);
      const failed: string[] = [];
      if (controlAvailable && (estMinutes > 0 || cycle !== "once" || cycleInterval > 0 || tags.length > 0)) {
        try {
          await sendProviderTaskAction(connection, providerId, created.taskId, {
            type: "update",
            patch: { estMinutes, cycle: cycle as "once" | "daily" | "weekly" | "monthly" | "interval", cycleInterval, tags },
          }, controller.signal);
        } catch { failed.push(t("扩展字段保存失败")); }
      }
      if (attachmentsAvailable) {
        for (const file of createFiles) {
          try {
            const data = await fileToBase64(file);
            await uploadProviderTaskAttachment(connection, providerId, created.taskId, { name: file.name || `attachment-${Date.now()}`, ...(file.type ? { mime: file.type } : {}), data }, controller.signal);
          } catch { failed.push(file.name || t("附件")); }
        }
      }
      setCreateOpen(false);
      setCreateFiles([]);
      setCreateNotice(failed.length
        ? t("已创建任务 {0}，但部分附加操作失败：{1}", created.taskId, failed.join("、"))
        : t("已创建任务 {0}", created.taskId));
      void loadTasks(providerId, false, showHidden);
    } catch (cause) {
      setCreateError(controller.signal.aborted ? t("创建任务超时，请稍后重试。") : taskErrorText(cause, "action"));
    } finally {
      clearTimeout(timer);
      setCreateBusy(false);
    }
  };

  return <CreationDialog title={t("外部任务")} close={close} closeLabel={t("关闭外部任务")} movable mobilePage showHost={false} className="task-board-dialog">
    <div className="task-board">
      {selected ? <>
        <div className="task-board-detail-head">
          <button type="button" className="task-board-back" onClick={() => setSelected(undefined)}><ChevronLeft size={16} aria-hidden="true"/>{t("返回任务列表")}</button>
          <span className="task-board-detail-actions">
            {detail && actionsAvailable && <button type="button" className="task-board-hidden-toggle task-board-visibility-toggle"
              disabled={visibilityBusy === detail.task.id || !online || detail.task.status === "doing"}
              title={detail.task.status === "doing" ? t("正在执行，不能隐藏") : detail.task.hidden ? t("恢复显示") : t("隐藏任务")}
              onClick={() => void toggleHidden(selected.providerId, detail.task)}>
              {visibilityBusy === detail.task.id
                ? <LoaderCircle size={14} className="spin" aria-hidden="true"/>
                : detail.task.hidden ? <Eye size={14} aria-hidden="true"/> : <EyeOff size={14} aria-hidden="true"/>}
              {detail.task.hidden ? t("恢复显示") : t("隐藏任务")}
            </button>}
            {onOpenTask && actionsAvailable && <button type="button" className="task-board-open-conversation" onClick={() => onOpenTask({ providerId: selected.providerId, taskId: selected.id })}>{t("打开任务会话")}</button>}
            <button type="button" className="icon-button" aria-label={t("刷新任务详情")} title={t("刷新任务详情")} disabled={detailLoading || !online} onClick={() => void loadDetail(selected.providerId, selected.id, false)}><RefreshCw size={16} className={detailLoading ? "spin" : undefined}/></button>
          </span>
        </div>
        {detailError && <p className="task-board-error" role="alert"><AlertTriangle size={15} aria-hidden="true"/>{detailError}</p>}
        {visibilityError && <p className="task-board-error" role="alert"><AlertTriangle size={15} aria-hidden="true"/>{visibilityError}</p>}
        {!online && <p className="task-board-error" role="alert"><AlertTriangle size={15} aria-hidden="true"/>{t("当前离线，暂时无法读取外部任务。")}</p>}
        {detailLoading && !detail && <p className="task-board-loading" role="status"><LoaderCircle size={16} className="spin" aria-hidden="true"/>{t("正在读取任务详情…")}</p>}
        {detail && <TaskDetail task={detail.task} events={detail.events} providerName={detail.providerName} locale={locale} attachmentsAvailable={attachmentsAvailable} controlAvailable={controlAvailable}/>}
        {!detailLoading && !detail && !detailError && !online && <div className="task-board-empty"><Inbox size={26} aria-hidden="true"/><strong>{t("无法打开任务详情")}</strong></div>}
      </> : <>
        <header className="task-board-intro">
          <div className="task-board-intro-copy">
            <p className="task-board-eyebrow"><ListTodo size={15} aria-hidden="true"/>{t("外部任务源")}{providerName ? ` · ${providerName}` : ""}</p>
            <p className="task-board-hint">{t("这些任务来自外部任务看板，与本地对话分开显示。在对话输入 @设备/@项目 或 /task 可发布任务。")}</p>
          </div>
          <div className="task-board-tools">
            {providers.length > 1 && <select aria-label={t("选择任务源")} value={providerId ?? ""} onChange={event => setProviderId(event.target.value)}>{providers.map(provider => <option key={provider.id} value={provider.id}>{provider.name}</option>)}</select>}
            <button type="button" className="task-board-create-open" disabled={!providerId || !online} onClick={() => { setCreateNotice(""); setCreateError(""); setCreateFiles([]); setCreateOpen(true); }}>
              <Plus size={14} aria-hidden="true"/>{t("新建任务")}
            </button>
            <button type="button" className="task-board-hidden-toggle" aria-pressed={showHidden} onClick={() => setShowHidden(value => !value)}>
              {showHidden ? t("收起隐藏") : t("显示隐藏")}{data?.stats.hidden ? ` ${data.stats.hidden}` : ""}
            </button>
            <button type="button" className="icon-button" aria-label={t("刷新任务")} title={t("刷新任务")} disabled={loading || !providerId || !online} onClick={() => { if (providerId) void loadTasks(providerId, false, showHidden); }}><RefreshCw size={16} className={loading ? "spin" : undefined}/></button>
          </div>
        </header>
        {activeError && <p className="task-board-error" role="alert"><AlertTriangle size={15} aria-hidden="true"/>{activeError}</p>}
        {visibilityError && <p className="task-board-error" role="alert"><AlertTriangle size={15} aria-hidden="true"/>{visibilityError}</p>}
        {createNotice && <p className="task-board-notice" role="status">{createNotice}</p>}
        {showSetupHint && (localProvider ? <div className="task-board-empty task-board-local-setup">
          <span className="task-board-empty-icon"><Inbox size={26} aria-hidden="true"/></span>
          <strong>{t("配置本机直连任务源")}</strong>
          <p>{t("在未连接主机时，也可以在这台设备上直接连接外部任务看板。")}</p>
          <TaskProviderSettings connection={connection} online scope="local" onSaved={() => { onLocalProviderSaved?.(); }}/>
        </div> : <div className="task-board-empty task-board-local-setup">
          <span className="task-board-empty-icon"><Inbox size={26} aria-hidden="true"/></span>
          <strong>{t("尚未配置任务源")}</strong>
          <TaskProviderSettings connection={connection} online={online} scope="host" mirrorAvailable={mirrorAvailable}
            onSaved={() => { setCatalogRevision(value => value + 1); onHostProviderSaved?.(); }}
            onMirrorSaved={() => { onLocalProviderSaved?.(); }}/>
        </div>)}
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
      {createOpen && <CreationDialog title={t("新建任务")} close={closeCreate} closeLabel={t("关闭新建任务")} showHost={false} className="task-board-create-dialog">
        <form className="task-board-create-form" onSubmit={event => void submitCreate(event)}>
          <label>{t("标题")}
            <input name="title" required maxLength={200} disabled={createBusy}/>
          </label>
          <label>{t("任务说明")}
            <textarea name="body" rows={3} maxLength={20_000} disabled={createBusy}/>
          </label>
          <div className="task-board-create-grid">
            <label>{t("紧急度")}
              <select name="priority" defaultValue="P2" disabled={createBusy}>{["P0", "P1", "P2", "P3"].map(value => <option key={value} value={value}>{value}</option>)}</select>
            </label>
            <label>{t("截止")}
              <input name="due" type="date" disabled={createBusy}/>
            </label>
            {controlAvailable && <>
              <label>{t("预估(分)")}
                <input name="estMinutes" type="number" min={0} max={1_000_000} defaultValue={0} disabled={createBusy}/>
              </label>
              <label>{t("周期")}
                <select name="cycle" defaultValue="once" disabled={createBusy}>{["once", "daily", "weekly", "monthly", "interval"].map(value => <option key={value} value={value}>{cycleLabel(value)}</option>)}</select>
              </label>
              <label>{t("间隔天数")}
                <input name="cycleInterval" type="number" min={0} max={3650} defaultValue={0} disabled={createBusy}/>
              </label>
            </>}
            <TaskTargetField id="task-board-create-device" name="device" label={t("设备")} placeholder={t("选择或输入设备")} options={catalog?.devices ?? []} disabled={createBusy}/>
            <TaskTargetField id="task-board-create-project" name="project" label={t("项目")} placeholder={t("选择或输入项目")} options={catalog?.projects ?? []} disabled={createBusy}/>
            <label>{t("执行 Bot")}
              <input name="bot" maxLength={64} disabled={createBusy}/>
            </label>
            {controlAvailable && <label>{t("标签")}
              <input name="tags" maxLength={2000} placeholder={t("用逗号分隔")} disabled={createBusy}/>
            </label>}
          </div>
          {attachmentsAvailable && <div className="task-board-create-files">
            <div className="task-board-create-files-head">
              <label className="task-board-create-file-pick">
                <Upload size={14} aria-hidden="true"/>{t("添加附件")}
                <input type="file" multiple hidden disabled={createBusy} onChange={event => {
                  const picked = Array.from(event.target.files || []);
                  event.target.value = "";
                  if (picked.length) setCreateFiles(current => [...current, ...picked].slice(0, 20));
                }}/>
              </label>
              <small>{t("最多 20 个，单个最大 20MB")}</small>
            </div>
            {createFiles.length > 0 && <ul>{createFiles.map((file, index) => <li key={`${index}:${file.name}:${file.size}`}>
              <span>{file.name || `${t("附件")} ${index + 1}`}</span>
              <small>{file.size < 1024 ? `${file.size} B` : file.size < 1024 * 1024 ? `${(file.size / 1024).toFixed(1)} KB` : `${(file.size / 1024 / 1024).toFixed(1)} MB`}</small>
              <button type="button" aria-label={t("移除附件：{0}", file.name || index + 1)} disabled={createBusy} onClick={() => setCreateFiles(current => current.filter((_, at) => at !== index))}><Trash2 size={14} aria-hidden="true"/></button>
            </li>)}</ul>}
          </div>}
          {createError && <p className="task-board-error" role="alert"><AlertTriangle size={15} aria-hidden="true"/>{createError}</p>}
          <div className="quick-actions">
            <button type="button" disabled={createBusy} onClick={closeCreate}>{t("取消")}</button>
            <button type="submit" className="primary" disabled={createBusy || !online}>{createBusy ? t("创建中…") : createFiles.length ? t("创建并上传附件") : t("创建任务")}</button>
          </div>
        </form>
      </CreationDialog>}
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
      {task.hidden && <span className="task-board-hidden-badge">{t("已隐藏")}</span>}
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

function TaskDetail({ task, events, providerName, locale, attachmentsAvailable, controlAvailable }: { task: TaskProviderTaskDetail; events: TaskProviderEvent[]; providerName: string; locale: ReturnType<typeof useLocale>; attachmentsAvailable: boolean; controlAvailable: boolean }) {
  const facts: Array<[string, string]> = [];
  if (task.device) facts.push([t("设备"), task.device]);
  if (task.project) facts.push([t("项目"), task.project]);
  if (task.runDevice && task.runDevice !== task.device) facts.push([t("运行设备"), task.runDevice]);
  if (task.bot) facts.push([t("Bot"), task.bot]);
  if (task.owner) facts.push([t("领取者"), task.owner]);
  if (task.finishedBy) facts.push([t("完成者"), task.finishedBy]);
  if (task.attempts > 0) facts.push([t("尝试次数"), String(task.attempts)]);
  if (task.dueAt) facts.push([t("截止时间"), timeText(task.dueAt, locale)]);
  if (controlAvailable && task.estMinutes > 0) facts.push([t("预估(分)"), String(task.estMinutes)]);
  if (controlAvailable && task.cycle && task.cycle !== "once") facts.push([t("周期"), task.cycleInterval > 0 ? `${task.cycle} · ${task.cycleInterval}` : task.cycle]);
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
        {task.hidden && <span className="task-board-hidden-badge">{t("已隐藏")}</span>}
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
    {(attachmentsAvailable || task.attachments.length > 0) && <section className="task-board-text-section task-board-attachments">
      <h4><Paperclip size={14} aria-hidden="true"/>{t("附件（{0}）", task.attachments.length)}</h4>
      {task.attachments.length === 0
        ? <p className="task-board-muted">{t("暂无附件")}</p>
        : <ul>{task.attachments.map(attachment => <li key={attachment.id}>
            <span>{attachment.name}</span>
            <small>{[attachment.size > 0 ? `${(attachment.size / 1024).toFixed(attachment.size < 10240 ? 1 : 0)} KB` : "", attachment.createdBy].filter(Boolean).join(" · ")}</small>
          </li>)}</ul>}
      {attachmentsAvailable && <p className="task-board-muted">{t("在任务会话中可上传、下载和删除附件。")}</p>}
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

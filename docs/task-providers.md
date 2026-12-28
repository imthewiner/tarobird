# Task providers: `@` device/project → task dispatch, external task board and task sessions

The composer can mention a device or a project and publish the message as a task
in an external task tracker. It is built into the App and the Host; it is not a
plugin, because the plugin contribution surface has no composer-level mention
candidates or send hooks, the native mobile client does not run plugin engines,
and reviewed plugin HTML is limited to pinned built-ins. For the same reason the
external task board and the opt-in external task conversation view are built
into the App: they use either the Host task-provider credentials or a
device-local direct provider, and must work on desktop and phone without an
installed plugin.

## Shape

- **Host owns the integration.** A provider record holds a kind, base URL, token
  and default priority. Only `todolist` is implemented today; the record shape
  leaves room for other trackers without client changes.
- **Client is provider-agnostic.** It reads a catalog of targets from the Host,
  matches them locally against the typed `@` text, and dispatches one request.
  Nothing in the client knows a tracker's wire format.
- **Capability gated.** The Host advertises `tasks.providers.v1` in
  `SERVER_CAPABILITIES` for dispatch, `tasks.providers.tasks.v1` for the
  read-only board view, `tasks.providers.actions.v1` for task runs and owner
  actions, `tasks.providers.control.v1` for extended task editing /
  hidden-task listing, `tasks.providers.attachments.v1` for task attachment
  list, upload, download and delete, and `tasks.providers.mirror.v1` for the
  owner-only export used to keep the active task source on this device for
  Host-independent use (automatically after external tasks are enabled, or from
  the explicit “保存到本机” action). The client only renders the mention menu,
  the dispatch chip, the settings group and the external-task entry when the
  connected Host has the matching capability. Older Hosts without
  `tasks.providers.actions.v1` keep the existing board and can still open a
  task in read-only mode; the task composer and run polling degrade without an
  error. Older Hosts without the control/attachments capabilities keep the
  older edit fields and omit upload/delete controls.

## Files

| Area | Path |
| --- | --- |
| Wire schemas | `src/client-protocol/task-providers.ts` |
| Host service | `src/hub/task-providers.ts` |
| Host routes | `src/hub/server.ts` |
| Client catalog, matching, dispatch, task reads | `client/src/task-providers.ts` |
| Transport contract shared by Host and device-local sources | `client/src/task-transport.ts` |
| Device-local direct provider and response cache | `client/src/local-task-provider.ts` |
| Unpaired-screen local provider entry | `client/src/LocalTasksEntry.tsx` |
| Composer menu, chip, send interception | `client/src/App.tsx` |
| Natural-language proposals and confirmation panel | `client/src/task-providers.ts`, `client/src/TaskArrangementPanel.tsx` |
| Provider settings | `client/src/TaskProviderSettings.tsx` |
| External task board panel | `client/src/TaskBoardPanel.tsx` |
| Main-list external task group | `client/src/ExternalTasksSection.tsx` |
| External task conversation view | `client/src/ExternalTaskConversation.tsx` |
| External task list and session styles | `client/src/external-task.css` |
| Shared task status/error labels | `client/src/task-board-common.ts` |
| External task board styles | `client/src/task-board.css` |
| Entry points | `client/src/WorkspaceFooter.tsx`, `client/src/MobileHome.tsx` |
| Main-list host wiring | `client/src/App.tsx`, `client/src/HostApp.tsx` |
| Preference persistence | `client/src/storage.ts`, `client/src/host-registry.ts`, `client/src/PreferencesPanel.tsx` |
| Dispatch styles | `client/src/task-dispatch.css` |
| Tests | `tests/task-providers.test.ts`, `tests/local-task-provider.test.ts`, `client/e2e/task-conversation.spec.ts`, `client/e2e/task-board.spec.ts`, `client/e2e/local-task-board.spec.ts` |

## Routes (owner only)

- `GET /api/task-providers?refresh=0|1` — enabled providers and their target
  catalog (`devices`, `projects`). Catalogs are cached in the Host for 30s;
  `refresh=1` bypasses the cache.
- `GET|PUT /api/task-providers/settings` — provider records without tokens.
  A `PUT` that omits `token` keeps the stored one, so the App never has to
  round-trip a secret.
- `GET /api/task-providers/mirror?providerId=` — owner-only export of one
  enabled provider (the first enabled provider when `providerId` is omitted)
  including its stored token. The App uses it automatically on an owner device
  when `showExternalTasks` is enabled so the main-list group keeps working
  without the Host, and the settings “保存到本机” action exposes the same copy
  explicitly. Normal settings reads still omit tokens.
- `POST /api/task-providers/dispatch` — one task. The request carries a
  `requestId`; the Host keeps a receipt for it, so a retry after a dropped
  response returns the first task instead of creating a duplicate, and the same
  id with different content is rejected.
- `GET /api/task-providers/tasks?providerId=&status=&hidden=&q=&device=&project=&limit=`
  — normalized task list plus board statistics and live run summaries. The Host
  defaults to the first enabled provider when `providerId` is omitted. Raw task
  bodies and run logs stay out of the list; `limit` is capped at 500. `hidden=all`
  includes hidden tasks for the board's show-hidden toggle; `status=all` keeps
  cancelled tasks visible so they can be reopened.
- `GET /api/task-providers/task?providerId=&id=` — one task with its full body
  and result, the latest 120 timeline events (with `events_total` /
  `events_truncated`) and, for a `doing` task, the live run tail from the board.
  If the board has no run endpoint the detail still loads without the tail.
- `GET /api/task-providers/task/run?providerId=&id=` — the normalized worker run:
  status, session id, mode, timestamps, workdir, changed files, `tail`,
  `transcript` parts and the pending form/permission card. `providerId` may be
  omitted to use the first enabled provider. Transcript parts are whitelisted to
  known fields and capped at 400 parts / 200 KB; inputs and outputs are bounded.
- `GET /api/task-providers/task/attachment?providerId=&id=&attachmentId=` —
  owner-only attachment download. The Host fetches the provider bytes with its
  stored token and returns bounded base64 JSON (`providerId`, `taskId`,
  `attachmentId`, `name`, `mime`, `size`, `data`); provider URLs and tokens never
  reach the client.
- `POST /api/task-providers/task/attachment` — body
  `{providerId?, id, name, mime?, data}` with base64 `data` (single attachment
  max 20 MiB, base64 max about 27 MiB). The Host validates the payload, forwards
  it to the provider and returns the normalized attachment. `DELETE` on the same
  route with query parameters removes one attachment. Both are owner-only and
  share the same provider error mapping as the task routes.
- `POST /api/task-providers/task/action` — body `{providerId?, id, action}`. The
  Host validates the action strictly (lengths, enums, update patch whitelist,
  extended edit fields `estMinutes`, `cycle`, `cycleInterval`, `device`,
  `project`), applies it through the provider adapter and returns the updated
  normalized task with events. All routes are owner-only; provider tokens never
  appear in responses or logs.

Provider records live in `<stateDir>/task-providers.json` (mode `0600`, atomic
replace, guarded by a file mutex). Receipts are capped at 32 entries.

## Device-local direct provider (Host-independent)

A phone or desktop can also store one task provider on the device itself.
When configured, it takes precedence over the Host-proxied provider, so the
external-task group in the main list, the task board, task conversations,
`@` dispatch and `/task` continue to work while the Host is disconnected or
before any Host is paired. Settings → **本机直连任务源** configures it even
without a Host connection; the unpaired/pairing screen also exposes an
外部任务 button that opens the same setup/board. Saving a local provider turns
on `showExternalTasks` for that device.

When an owner device is connected to a Host that advertises
`tasks.providers.mirror.v1` and `showExternalTasks` is enabled, the App
automatically fetches the Host's active provider (including its token) and
stores it as a Host-origin local copy for offline use. No manual “保存到本机”
click is needed. An explicit device-local configuration is never overwritten,
and an auto copy is only refreshed when the Host provider changes. While the
Host is online and can serve the board, the Host-proxied transport stays
authoritative and the saved copy is only the fallback after the Host goes
offline (or when the online Host cannot serve the board). The explicit
“保存到本机” action remains available in Settings → 任务源 and records the
device as the owner of the local copy. Hosts older than the mirror capability
cannot duplicate their token; they must be updated before automatic offline
use works.

The device-local provider talks directly to the todolist wire API with the
same normalization, receipts and error mapping as the Host adapter, and saves
the configuration in local storage (`tarobird.localTaskProvider.v1`) and
receipts in `tarobird.localTaskProvider.receipts.v1` on that device. Its token
is therefore stored on the device rather than only in the Host state file;
Host-managed provider tokens still never leave the Host. The local transport
uses the same `TaskTransport` surface and `/api/task-providers*` route shapes,
supports catalog, dispatch, task list/detail/run, actions and attachments, and
sends `client_request_id` on task creation so the board's own idempotency also
covers a dropped response; keeps bounded read snapshots (catalog, task list, task detail, run) in the
`tarobird-local-task-cache` IndexedDB database. When the board is unreachable,
those cached reads remain visible with their original `fetchedAt` time and the
catalog marks the provider unreachable; writes still fail with
`task_provider_unreachable`/`task_provider_timeout` until the board is
reachable again (there is no offline write queue).

Shell network policy follows the same device-local source: mobile `connect-src`
and the Tauri CSP allow public HTTPS task-provider calls, and the Electron main
frame allows public HTTPS task-provider API requests while keeping cookies and
unrelated external requests blocked (see `client/electron/security.mjs` and its
tests). Older Electron shell binaries retain their previous allowlist and need a
new desktop build before direct desktop calls work; the mobile interface bundle
already runs under the permissive production base policy. The CLI is unchanged:
it uses the Host task-provider API independent of App connectivity.

The external task board reads only; publishing continues to use `@` or `/task`
in a direct chat. Tasks are rendered as status-railed cards with priority,
device/project metadata, tags and an inline progress line, and the detail view
shows the run tail, facts and recent timeline. This deliberately differs from
native conversation rows so external work cannot be mistaken for local chats.
The list refreshes every 15 seconds while open, and an open `doing` detail
refreshes its progress every 6 seconds. The panel is available to owners from
the workspace menu on desktop and from Me → External tasks on phones when the
Host advertises `tasks.providers.tasks.v1`.

## External task sessions in the main list

The device preference `showExternalTasks` controls an opt-in `外部任务` group in
the desktop sidebar and the phone Messages inbox. It defaults to off and is
stored with the other device preferences; turning it off removes the group
immediately while leaving the task board panel and its mobile entry intact.
For a Host provider the group is shown only for an owner, while online, when
the Host advertises `tasks.providers.tasks.v1`, and when the task source answers.
A configured device-local provider is independent of Host ownership and
connection state and remains available in the main list while the Host is
offline. An automatic Host-origin copy takes over when the Host disconnects, so
the same owner device keeps the group without pre-configuring a local source;
the Host must have been connected once with the mirror capability and external
tasks enabled so the copy and its token exist. The group loads at most 50 tasks from the first enabled provider,
sorts them by latest run/update time, polls every 15 seconds and pauses while
the page or workspace is hidden. Sidebar
search and unread filters hide the group for that view instead of showing a
partial or misleading list.

Rows use dedicated external-task classes (status rail and dot, task id,
“外部任务” badge, device/project and live run line) and never join native
conversation unread, pin, archive or folder state. Selecting a row opens
`ExternalTaskConversation` in the main content area on desktop and as a
full-screen page on phones. Native conversation selection clears the external
selection; old Hosts without `tasks.providers.actions.v1` open the same view in
read-only mode without calling the run or action routes.

The conversation view loads task detail and the run transcript together,
polls every 3 seconds while a task is `doing` and every 15 seconds otherwise
(pausing when hidden), and aborts stale requests when switching tasks. It maps
transcript parts to user bubbles, worker text, collapsible reasoning, tool
cards, step separators, interactive form/permission cards and error blocks;
when no transcript exists it falls back to the run `tail`. Header facts and
collapsible run details show session id, mode, workdir, changed files and
timeline. The composer maps status to owner actions:

| Task status | UI actions | Host action → todolist mapping |
| --- | --- | --- |
| `review` | 提交并继续, 验收通过, 打回 (confirmed), 隐藏/恢复显示 (header + footer), 取消任务 (confirmed) | `answer{text}` → `POST /api/tasks/:id/answer`; `transition{done|reopen|cancelled, note?}` → `POST /api/tasks/:id/{done|reopen|cancelled}`; `update{hidden}` → `PATCH /api/tasks/:id` |
| `doing` | 追加指令, 停止并放回, 停止并取消 (confirmed), 标记完成, 转待验收, 标记失败, 标记阻塞, 释放任务 (hide is disabled while a task runs) | session mode: `interact{prompt, payload:{text}}` → `POST /api/tasks/:id/interact`; non-session fallback: `comment` then `stop{release}`; stop → `POST /api/tasks/:id/stop {mode}`; transitions → `POST /api/tasks/:id/{done|review|failed|blocked|release}` |
| `todo` | 领取任务 (optional Bot), 隐藏/恢复显示 (header + footer), 取消任务 (confirmed) | `claim{bot?}` → `POST /api/tasks/:id/claim`; `update{hidden}`; `transition{cancelled}` |
| `done` / `failed` / `blocked` / `cancelled` | 重开; 隐藏/恢复显示 (header + footer); failed/blocked also 取消任务 | `transition{reopen|cancelled}`; `update{hidden}` |
| All statuses | 附件上传/预览/下载/删除; 评论; 编辑任务 (control capability); 最近动态 | attachment routes; `comment{text}`; `update{patch}` → `PATCH /api/tasks/:id` |
| Form / permission cards | submit answer; allow once / always / reject | `interact{form, payload:{formID, answer}}`; `interact{permission, payload:{requestID, decision}}` → `POST /api/tasks/:id/interact` |

Every action shows a pending/disabled state, keeps input on failure, displays a
readable error and refreshes both the task detail/run and the main-list group
after success. Dangerous actions (send back, stop and cancel, cancel task) and
attachment deletion require confirmation. The Host also accepts
`comment{text}`, `update{patch}` (whitelist: `title`, `body`, `priority`, `due`,
`estMinutes`, `cycle`, `cycleInterval`, `device`, `project`, `tags`, `bot`,
`hidden`, `result`; `due` maps to `due_at`, `estMinutes` to `est_minutes`,
`cycleInterval` to `cycle_interval` and `bot` to `bot` in todolist's PATCH body),
`transition` actions `review|done|reopen|failed|blocked|cancelled|release`,
`interact{interrupt}` and `stop{release|cancel}` for API/CLI clients.

Attachments are shown above the transcript with preview for images, download for
all files, delete with confirmation, a multi-file picker, clipboard paste and
drag/drop onto the attachment panel. Review answers and doing instructions can
be submitted with attachments already on the task (todolist accepts
attachment-only answers). The review answer button also allows an empty text
answer when the task has at least one attachment. The task detail also exposes a
collapsible edit form for title, body, priority, due date, estimate minutes,
cycle/interval, device, project, bot and tags when the Host advertises
`tasks.providers.control.v1`, plus a comment form and a visibility toggle.

The board panel offers a `新建任务` form with title, body, priority, due date,
extended edit fields when supported, optional attachments (uploaded sequentially
after creation) and a show-hidden toggle; its detail header also has hide/unhide
when the Host supports task actions (disabled for a running task). The task
conversation header exposes the same visibility toggle next to refresh, with the
footer actions as a second access point. Its detail view can open the same
actionable task conversation. Attachment downloads and uploads are bounded to
20 MiB per file by the Host; the UI additionally limits a create batch to 20
files and surfaces per-file failures without re-creating the task. Provider
failures map to `task_provider_unauthorized`, `task_provider_not_found`,
`task_provider_disabled`, `task_provider_rejected`, `task_provider_timeout`,
`task_provider_unreachable` or `task_provider_response_invalid`; malformed
query/body input is rejected as `invalid_query`.

## `@` behaviour

Typing `@` in a direct chat opens the target menu; group chats keep their
existing Bot / swarm-member menu. Ordering is exact, then alias/name prefix,
then substring, then subsequence; the note and all aliases are matched, and every
word typed must hit. When a device is already chosen, the project list is
filtered to projects that run on it. Choosing a target inserts a chip above the
composer; the next send becomes a task dispatch instead of a chat message, and
the reply names the provider and returned task id.

## Natural-language task arrangement

For a request that is not already written as a `@` mention, an owner in a direct
chat can type `/task <description>` (or the Chinese alias `/安排任务 <description>`).
The client matches the sentence against the catalog locally:

- Target names, slugs, aliases, slug parts and notes are matched with word
  boundaries for Latin names; the local machine also answers to 本机, 本地,
  local and localhost.
- Named devices and projects rank first. The local machine is a low-priority
  default, and devices registered on a matched project are offered as
  alternatives; incompatible fallback pairs are filtered out, while a device
  and project both named by the user stay together.
- Up to three distinct device/project proposals appear in a panel above the
  composer. Each proposal shows `@device` and `@project` targets together with
  the cleaned task title (matched target names and connectives are stripped from
  the title; the original sentence is the task body).
- The user picks a proposal, optionally types a clarification — which also feeds
  target matching and is appended to the task body — and confirms. Dispatching
  reuses `POST /api/task-providers/dispatch` with a request id that stays stable
  across retries until the description, proposal or clarification changes.

The feature is capability-gated (`tasks.providers.v1`) and owner-only, like the
`@` menu. Group chats do not intercept `/task`; there `@` keeps its existing Bot
recipient/mention meaning.

## Deliberate limits

- The first `@` shows one flat device/project list. A category selector
  (Bots / devices / projects) is deferred.
- Provider settings are owner-scoped, matching the routes.
- Device and project names, hostnames and notes stay in the Host state
  directory. They are runtime data, never committed, and must not appear in
  screenshots, release notes or repository files.
- External task sessions do not write into native conversations and are not a
  bidirectional bridge to a native Bot session.
- Task-level controls are covered (create with optional attachments, edit,
  comment, hide/unhide, status transitions, reopen, attachments); board
  administration endpoints such as user, worker, device/project or bot CRUD
  are deliberately not proxied yet.
- The device-local provider stores its token on the device and keeps one local
  provider record per device. Reads fall back to cached snapshots when the
  board is unreachable; writes are not queued offline.
- The main-list group intentionally hides during sidebar search and unread
  filters rather than participating in native conversation filtering.
- Transcript rendering is bounded to the normalized 400 parts / 200 KB; older
  provider output may be trimmed by the tracker or the Host.
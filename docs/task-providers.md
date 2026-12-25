# Task providers: `@` device/project → task dispatch, and external task board

The composer can mention a device or a project and publish the message as a task
in an external task tracker. It is built into the App and the Host; it is not a
plugin, because the plugin contribution surface has no composer-level mention
candidates or send hooks, the native mobile client does not run plugin engines,
and reviewed plugin HTML is limited to pinned built-ins. For the same reason the
read-only external task board is built into the App: it needs the existing Host
task-provider credentials and must work on desktop and phone without an
installed plugin.

## Shape

- **Host owns the integration.** A provider record holds a kind, base URL, token
  and default priority. Only `todolist` is implemented today; the record shape
  leaves room for other trackers without client changes.
- **Client is provider-agnostic.** It reads a catalog of targets from the Host,
  matches them locally against the typed `@` text, and dispatches one request.
  Nothing in the client knows a tracker's wire format.
- **Capability gated.** The Host advertises `tasks.providers.v1` in
  `SERVER_CAPABILITIES` for dispatch and `tasks.providers.tasks.v1` for the
  read-only board view. The client only renders the mention menu, the dispatch
  chip, the settings group and the external-task entry when the connected Host
  has the matching capability.

## Files

| Area | Path |
| --- | --- |
| Wire schemas | `src/client-protocol/task-providers.ts` |
| Host service | `src/hub/task-providers.ts` |
| Host routes | `src/hub/server.ts` |
| Client catalog, matching, dispatch, task reads | `client/src/task-providers.ts` |
| Composer menu, chip, send interception | `client/src/App.tsx` |
| Natural-language proposals and confirmation panel | `client/src/task-providers.ts`, `client/src/TaskArrangementPanel.tsx` |
| Provider settings | `client/src/TaskProviderSettings.tsx` |
| External task board panel | `client/src/TaskBoardPanel.tsx` |
| External task board styles | `client/src/task-board.css` |
| Entry points | `client/src/WorkspaceFooter.tsx`, `client/src/MobileHome.tsx` |
| Dispatch styles | `client/src/task-dispatch.css` |
| Tests | `tests/task-providers.test.ts` |

## Routes (owner only)

- `GET /api/task-providers?refresh=0|1` — enabled providers and their target
  catalog (`devices`, `projects`). Catalogs are cached in the Host for 30s;
  `refresh=1` bypasses the cache.
- `GET|PUT /api/task-providers/settings` — provider records without tokens.
  A `PUT` that omits `token` keeps the stored one, so the App never has to
  round-trip a secret.
- `POST /api/task-providers/dispatch` — one task. The request carries a
  `requestId`; the Host keeps a receipt for it, so a retry after a dropped
  response returns the first task instead of creating a duplicate, and the same
  id with different content is rejected.
- `GET /api/task-providers/tasks?providerId=&status=&q=&device=&project=&limit=`
  — normalized task list plus board statistics and live run summaries. The Host
  defaults to the first enabled provider when `providerId` is omitted. Raw task
  bodies and run logs stay out of the list; `limit` is capped at 500.
- `GET /api/task-providers/task?providerId=&id=` — one task with its full body
  and result, the latest 120 timeline events (with `events_total` /
  `events_truncated`) and, for a `doing` task, the live run tail from the board.
  If the board has no run endpoint the detail still loads without the tail.

Provider records live in `<stateDir>/task-providers.json` (mode `0600`, atomic
replace, guarded by a file mutex). Receipts are capped at 32 entries.

The external task board reads only; publishing continues to use `@` or `/task`
in a direct chat. Tasks are rendered as status-railed cards with priority,
device/project metadata, tags and an inline progress line, and the detail view
shows the run tail, facts and recent timeline. This deliberately differs from
native conversation rows so external work cannot be mistaken for local chats.
The list refreshes every 15 seconds while open, and an open `doing` detail
refreshes its progress every 6 seconds. The panel is available to owners from
the workspace menu on desktop and from Me → External tasks on phones when the
Host advertises `tasks.providers.tasks.v1`.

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
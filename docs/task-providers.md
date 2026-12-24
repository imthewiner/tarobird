# Task providers: `@` device/project → task dispatch

The composer can mention a device or a project and publish the message as a task
in an external task tracker. It is built into the App and the Host; it is not a
plugin, because the plugin contribution surface has no composer-level mention
candidates or send hooks, the native mobile client does not run plugin engines,
and reviewed plugin HTML is limited to pinned built-ins.

## Shape

- **Host owns the integration.** A provider record holds a kind, base URL, token
  and default priority. Only `todolist` is implemented today; the record shape
  leaves room for other trackers without client changes.
- **Client is provider-agnostic.** It reads a catalog of targets from the Host,
  matches them locally against the typed `@` text, and dispatches one request.
  Nothing in the client knows a tracker's wire format.
- **Capability gated.** The Host advertises `tasks.providers.v1` in
  `SERVER_CAPABILITIES`. The client only renders the mention menu, the dispatch
  chip and the settings group when the connected Host has it.

## Files

| Area | Path |
| --- | --- |
| Wire schemas | `src/client-protocol/task-providers.ts` |
| Host service | `src/hub/task-providers.ts` |
| Host routes | `src/hub/server.ts` |
| Client catalog, matching, dispatch | `client/src/task-providers.ts` |
| Composer menu, chip, send interception | `client/src/App.tsx` |
| Natural-language proposals and confirmation panel | `client/src/task-providers.ts`, `client/src/TaskArrangementPanel.tsx` |
| Settings group | `client/src/TaskProviderSettings.tsx` |
| Styles | `client/src/task-dispatch.css` |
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

Provider records live in `<stateDir>/task-providers.json` (mode `0600`, atomic
replace, guarded by a file mutex). Receipts are capped at 32 entries.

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
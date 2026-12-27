import { z } from "zod";

/** Host-side task source: an external task board the composer can post to.
 * The protocol stays generic on purpose — shared code names no product. */
export const TASK_PROVIDERS_CAPABILITY = "tasks.providers.v1";
/** The Host also serves board task lists and progress details. */
export const TASK_PROVIDERS_TASKS_CAPABILITY = "tasks.providers.tasks.v1";
/** The Host proxies task runs and owner task actions to the tracker. */
export const TASK_PROVIDERS_ACTIONS_CAPABILITY = "tasks.providers.actions.v1";
/** The Host proxies task attachment list/upload/download/delete. */
export const TASK_PROVIDERS_ATTACHMENTS_CAPABILITY = "tasks.providers.attachments.v1";
/** The Host accepts extended task editing and hidden-task listing. */
export const TASK_PROVIDERS_CONTROL_CAPABILITY = "tasks.providers.control.v1";
/** The Host can hand an owner device one configured provider (including its
 * token) so the device can keep using the board directly while disconnected. */
export const TASK_PROVIDERS_MIRROR_CAPABILITY = "tasks.providers.mirror.v1";
export const taskTranscriptMaxParts = 400;
export const taskTranscriptMaxBytes = 200 * 1024;
export const taskAttachmentMaxBytes = 20 * 1024 * 1024;
export const taskAttachmentRequestBytes = Math.ceil(taskAttachmentMaxBytes * 4 / 3) + 512 * 1024;

/** Local copy of `idSchema`: importing it from ./index.js would close a cycle,
 * because the server capability list names this module's capability. */
const requestIdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);

export const taskProviderKindSchema = z.enum(["todolist"]);
export type TaskProviderKind = z.infer<typeof taskProviderKindSchema>;

export const taskPrioritySchema = z.enum(["P0", "P1", "P2", "P3"]);
export type TaskPriority = z.infer<typeof taskPrioritySchema>;

export const TASK_PROVIDER_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const taskTitleMaxLength = 200;
export const taskBodyMaxLength = 20000;

/** Stored settings. `token` never leaves the host: readers get `tokenSet`. */
export const taskProviderConfigSchema = z.object({
  id: z.string().regex(TASK_PROVIDER_ID),
  kind: taskProviderKindSchema,
  name: z.string().trim().min(1).max(40),
  baseUrl: z.url().max(512),
  enabled: z.boolean().default(true),
  defaultPriority: taskPrioritySchema.default("P2"),
}).strict();
export type TaskProviderConfig = z.infer<typeof taskProviderConfigSchema>;

export const TASK_PROVIDER_MAX = 8;

/** A write carries `token` only when it changes; omitting it keeps the stored
 * one, so the settings form never has to echo a secret back to the client. */
export const taskProviderWriteSchema = taskProviderConfigSchema.extend({
  token: z.string().max(512).optional(),
}).strict();
export type TaskProviderWrite = z.infer<typeof taskProviderWriteSchema>;

export const taskProviderSettingsUpdateSchema = z.object({
  requestId: requestIdSchema,
  providers: z.array(taskProviderWriteSchema).max(TASK_PROVIDER_MAX),
}).strict();
export type TaskProviderSettingsUpdate = z.infer<typeof taskProviderSettingsUpdateSchema>;

export const taskProviderSummarySchema = z.object({
  id: z.string(),
  kind: taskProviderKindSchema,
  name: z.string(),
  baseUrl: z.string(),
  enabled: z.boolean(),
  tokenSet: z.boolean(),
  defaultPriority: taskPrioritySchema,
  reachable: z.boolean(),
  error: z.string().max(200).optional(),
});
export type TaskProviderSummary = z.infer<typeof taskProviderSummarySchema>;

export const taskProviderSettingsSchema = z.object({
  revision: z.string(),
  providers: z.array(taskProviderSummarySchema),
});
export type TaskProviderSettingsState = z.infer<typeof taskProviderSettingsSchema>;

/** Owner-only export used when explicitly saving a Host provider to this
 * device for Host-independent use. Normal settings reads never include tokens. */
export const taskProviderMirrorSchema = z.object({
  provider: taskProviderWriteSchema.nullable(),
  fetchedAt: z.number(),
});
export type TaskProviderMirror = z.infer<typeof taskProviderMirrorSchema>;

export const taskTargetKindSchema = z.enum(["device", "project"]);
export type TaskTargetKind = z.infer<typeof taskTargetKindSchema>;

export const taskTargetSchema = z.object({
  kind: taskTargetKindSchema,
  slug: z.string().min(1).max(120),
  name: z.string().max(200),
  aliases: z.array(z.string().max(120)).max(24),
  note: z.string().max(400),
  /** Projects only: registered device slugs, empty when unknown. */
  devices: z.array(z.string().max(120)).max(64),
  /** Devices only: the machine the Host itself runs on. Optional so a catalog
   * from an older Host still parses. */
  local: z.boolean().optional(),
});
export type TaskTarget = z.infer<typeof taskTargetSchema>;

export const taskProviderCatalogSchema = z.object({
  providers: z.array(taskProviderSummarySchema),
  devices: z.array(taskTargetSchema),
  projects: z.array(taskTargetSchema),
  /** Provider that answered the target lists; null when none is reachable. */
  targetProviderId: z.string().nullable(),
  fetchedAt: z.number(),
});
export type TaskProviderCatalog = z.infer<typeof taskProviderCatalogSchema>;

export const taskDispatchInputSchema = z.object({
  providerId: z.string().regex(TASK_PROVIDER_ID),
  title: z.string().trim().min(1).max(taskTitleMaxLength),
  body: z.string().max(taskBodyMaxLength).optional(),
  device: z.string().max(120).optional(),
  project: z.string().max(120).optional(),
  priority: taskPrioritySchema.optional(),
  /** ISO date (YYYY-MM-DD) or full ISO timestamp. */
  due: z.string().max(40).optional(),
  bot: z.string().max(64).optional(),
  /** Client-generated key so a retried send cannot create two tasks. */
  requestId: requestIdSchema,
}).strict();
export type TaskDispatchInput = z.infer<typeof taskDispatchInputSchema>;

export const taskDispatchResultSchema = z.object({
  providerId: z.string(),
  taskId: z.string().max(64),
  title: z.string().max(taskTitleMaxLength),
  device: z.string().max(120).nullable(),
  project: z.string().max(120).nullable(),
  url: z.string().max(512).nullable(),
  duplicate: z.boolean().default(false),
});
export type TaskDispatchResult = z.infer<typeof taskDispatchResultSchema>;

/** Read-only board view: the Host normalizes each tracker's task shape so
 * the App renders the same list for any provider kind. */
export const taskProviderTaskStatusSchema = z.string().trim().min(1).max(32);
export type TaskProviderTaskStatus = z.infer<typeof taskProviderTaskStatusSchema>;

export const taskProviderRunSchema = z.object({
  status: z.string().max(32).default(""),
  bot: z.string().max(120).default(""),
  startedAt: z.string().max(64).default(""),
  finishedAt: z.string().max(64).default(""),
  sessionId: z.string().max(128).default(""),
  mode: z.string().max(32).default(""),
  workdir: z.string().max(1024).default(""),
  changedFiles: z.array(z.string().max(300)).max(50).default([]),
  lastLine: z.string().max(600).default(""),
  elapsedSeconds: z.number().int().nonnegative().nullable().default(null),
  idleSeconds: z.number().int().nonnegative().nullable().default(null),
  changedCount: z.number().int().nonnegative().default(0),
  source: z.string().max(32).default(""),
});
export type TaskProviderRun = z.infer<typeof taskProviderRunSchema>;

export const taskProviderQuestionOptionSchema = z.object({
  label: z.string().max(300),
  value: z.string().max(300),
  description: z.string().max(500).optional(),
});
export type TaskProviderQuestionOption = z.infer<typeof taskProviderQuestionOptionSchema>;

export const taskProviderQuestionFieldSchema = z.object({
  key: z.string().max(120),
  title: z.string().max(300).optional(),
  description: z.string().max(1000).optional(),
  type: z.string().max(40).optional(),
  options: z.array(taskProviderQuestionOptionSchema).max(24).optional(),
  custom: z.boolean().optional(),
});
export type TaskProviderQuestionField = z.infer<typeof taskProviderQuestionFieldSchema>;

export const taskProviderFormAnswerSchema = z.record(
  z.string().max(120),
  z.union([z.string().max(4000), z.array(z.string().max(4000)).max(24)]),
);
export type TaskProviderFormAnswer = z.infer<typeof taskProviderFormAnswerSchema>;

/** A normalized transcript part from the tracker's worker session. Only these
 * known fields are forwarded to clients; unknown provider fields are dropped. */
export const taskProviderTranscriptPartSchema = z.object({
  t: z.enum(["user", "text", "reason", "tool", "step", "question", "permission", "error"]),
  text: z.string().max(20_000).optional(),
  done: z.boolean().optional(),
  id: z.string().max(120).optional(),
  name: z.string().max(80).optional(),
  status: z.string().max(24).optional(),
  input: z.record(z.string(), z.unknown()).optional(),
  inputText: z.string().max(4000).optional(),
  output: z.string().max(4000).optional(),
  error: z.string().max(2000).optional(),
  n: z.number().int().nonnegative().optional(),
  title: z.string().max(300).optional(),
  fields: z.array(taskProviderQuestionFieldSchema).max(12).optional(),
  state: z.string().max(16).optional(),
  answer: taskProviderFormAnswerSchema.optional(),
  decision: z.string().max(16).optional(),
  action: z.string().max(120).optional(),
  resources: z.array(z.string().max(300)).max(12).optional(),
  message: z.string().max(2000).optional(),
});
export type TaskProviderTranscriptPart = z.infer<typeof taskProviderTranscriptPartSchema>;

export const taskProviderPendingFormSchema = z.object({
  kind: z.literal("form"),
  id: z.string().max(120),
  title: z.string().max(300),
  fields: z.array(taskProviderQuestionFieldSchema).max(12),
});
export const taskProviderPendingPermissionSchema = z.object({
  kind: z.literal("permission"),
  id: z.string().max(120),
  action: z.string().max(120),
  resources: z.array(z.string().max(300)).max(12),
  message: z.string().max(500),
});
export const taskProviderPendingSchema = z.discriminatedUnion("kind", [
  taskProviderPendingFormSchema,
  taskProviderPendingPermissionSchema,
]);
export type TaskProviderPending = z.infer<typeof taskProviderPendingSchema>;

export const taskProviderRunDetailSchema = taskProviderRunSchema.extend({
  alive: z.boolean().default(false),
  waitingInput: z.boolean().default(false),
  tail: z.string().max(12_000).default(""),
  transcript: z.array(taskProviderTranscriptPartSchema).max(taskTranscriptMaxParts).default([]),
  pending: taskProviderPendingSchema.nullable().default(null),
});
export type TaskProviderRunDetail = z.infer<typeof taskProviderRunDetailSchema>;

export const taskProviderTaskSchema = z.object({
  id: z.string().min(1).max(64),
  title: z.string().max(300),
  status: taskProviderTaskStatusSchema,
  priority: taskPrioritySchema,
  device: z.string().max(120),
  project: z.string().max(120),
  runDevice: z.string().max(120),
  bot: z.string().max(120),
  owner: z.string().max(120),
  finishedBy: z.string().max(120),
  createdBy: z.string().max(120).default(""),
  hidden: z.boolean(),
  attempts: z.number().int().nonnegative(),
  dueAt: z.string().max(64),
  estMinutes: z.number().int().nonnegative().default(0),
  cycle: z.string().max(32).default("once"),
  cycleInterval: z.number().int().nonnegative().default(0),
  createdAt: z.string().max(64),
  updatedAt: z.string().max(64),
  claimedAt: z.string().max(64),
  tags: z.array(z.string().max(120)).max(64),
  run: taskProviderRunSchema.nullable(),
});
export type TaskProviderTask = z.infer<typeof taskProviderTaskSchema>;

export const taskProviderAttachmentSchema = z.object({
  id: z.string().min(1).max(64),
  taskId: z.string().max(64).default(""),
  name: z.string().max(300),
  mime: z.string().max(120).default(""),
  size: z.number().int().nonnegative().default(0),
  createdAt: z.string().max(64).default(""),
  createdBy: z.string().max(120).default(""),
});
export type TaskProviderAttachment = z.infer<typeof taskProviderAttachmentSchema>;

export const taskProviderTaskDetailSchema = taskProviderTaskSchema.extend({
  body: z.string().max(taskBodyMaxLength),
  result: z.string().max(20_000),
  eventsTotal: z.number().int().nonnegative(),
  eventsTruncated: z.boolean(),
  attachments: z.array(taskProviderAttachmentSchema).max(200).default([]),
  run: taskProviderRunDetailSchema.nullable(),
});
export type TaskProviderTaskDetail = z.infer<typeof taskProviderTaskDetailSchema>;

export const taskProviderTaskStatsSchema = z.object({
  total: z.number().int().nonnegative().default(0),
  byStatus: z.record(z.string(), z.number().int().nonnegative()).default({}),
  hidden: z.number().int().nonnegative().default(0),
  overdue: z.number().int().nonnegative().default(0),
  bots: z.number().int().nonnegative().default(0),
});
export type TaskProviderTaskStats = z.infer<typeof taskProviderTaskStatsSchema>;

export const taskProviderEventSchema = z.object({
  actor: z.string().max(120),
  action: z.string().max(64),
  detail: z.string().max(4000),
  at: z.string().max(64),
});
export type TaskProviderEvent = z.infer<typeof taskProviderEventSchema>;

export const taskProviderTasksSchema = z.object({
  providerId: z.string(),
  providerName: z.string(),
  tasks: z.array(taskProviderTaskSchema),
  stats: taskProviderTaskStatsSchema,
  fetchedAt: z.number(),
});
export type TaskProviderTasks = z.infer<typeof taskProviderTasksSchema>;

export const taskProviderTaskDetailResponseSchema = z.object({
  providerId: z.string(),
  providerName: z.string(),
  task: taskProviderTaskDetailSchema,
  events: z.array(taskProviderEventSchema),
  fetchedAt: z.number(),
});
export type TaskProviderTaskDetailResponse = z.infer<typeof taskProviderTaskDetailResponseSchema>;

export const taskProviderTasksQuerySchema = z.object({
  providerId: z.string().regex(TASK_PROVIDER_ID).optional(),
  status: z.enum(["all", "todo", "doing", "review", "done", "failed", "blocked", "cancelled"]).optional(),
  hidden: z.enum(["visible", "all"]).optional(),
  q: z.string().trim().max(200).optional(),
  device: z.string().trim().max(120).optional(),
  project: z.string().trim().max(120).optional(),
  limit: z.number().int().min(1).max(500).optional(),
}).strict();
export type TaskProviderTasksQuery = z.infer<typeof taskProviderTasksQuerySchema>;

export const taskProviderTaskQuerySchema = z.object({
  providerId: z.string().regex(TASK_PROVIDER_ID),
  id: z.string().trim().min(1).max(64),
}).strict();
export type TaskProviderTaskQuery = z.infer<typeof taskProviderTaskQuerySchema>;

/** The run route may omit `providerId`; the Host then uses its first enabled provider. */
export const taskProviderTaskRunQuerySchema = z.object({
  providerId: z.string().regex(TASK_PROVIDER_ID).optional(),
  id: z.string().trim().min(1).max(64),
}).strict();
export type TaskProviderTaskRunQuery = z.infer<typeof taskProviderTaskRunQuerySchema>;

const taskActionTextSchema = z.string().trim().min(1).max(taskBodyMaxLength);
const taskActionNoteSchema = z.string().trim().max(4000).optional();

export const taskProviderTaskPatchSchema = z.object({
  title: z.string().trim().min(1).max(taskTitleMaxLength).optional(),
  body: z.string().max(taskBodyMaxLength).optional(),
  priority: taskPrioritySchema.optional(),
  due: z.string().trim().max(40).optional(),
  estMinutes: z.number().int().min(0).max(1_000_000).optional(),
  cycle: z.enum(["once", "daily", "weekly", "monthly", "interval"]).optional(),
  cycleInterval: z.number().int().min(0).max(3650).optional(),
  device: z.string().trim().max(120).optional(),
  project: z.string().trim().max(120).optional(),
  tags: z.array(z.string().trim().min(1).max(120)).max(32).optional(),
  bot: z.string().trim().max(64).optional(),
  hidden: z.boolean().optional(),
  result: z.string().max(20_000).optional(),
}).strict().refine(patch => Object.keys(patch).length > 0, { message: "patch must not be empty" });
export type TaskProviderTaskPatch = z.infer<typeof taskProviderTaskPatchSchema>;

export const taskProviderInteractActionSchema = z.discriminatedUnion("kind", [
  z.object({
    type: z.literal("interact"),
    kind: z.literal("form"),
    payload: z.object({ formID: z.string().trim().min(1).max(120), answer: taskProviderFormAnswerSchema }).strict(),
  }).strict(),
  z.object({
    type: z.literal("interact"),
    kind: z.literal("permission"),
    payload: z.object({ requestID: z.string().trim().min(1).max(120), decision: z.enum(["once", "always", "reject"]) }).strict(),
  }).strict(),
  z.object({
    type: z.literal("interact"),
    kind: z.literal("prompt"),
    payload: z.object({ text: taskActionTextSchema }).strict(),
  }).strict(),
  z.object({
    type: z.literal("interact"),
    kind: z.literal("interrupt"),
    payload: z.object({ mode: z.enum(["release", "cancel"]) }).strict(),
  }).strict(),
]);
export type TaskProviderInteractAction = z.infer<typeof taskProviderInteractActionSchema>;

/** Owner task actions accepted by the Host and mapped by each provider adapter. */
export const taskProviderActionSchema = z.union([
  z.object({ type: z.literal("answer"), text: taskActionTextSchema }).strict(),
  z.object({ type: z.literal("comment"), text: taskActionTextSchema }).strict(),
  z.object({
    type: z.literal("transition"),
    action: z.enum(["review", "done", "reopen", "failed", "blocked", "cancelled", "release"]),
    note: taskActionNoteSchema,
  }).strict(),
  taskProviderInteractActionSchema,
  z.object({ type: z.literal("stop"), mode: z.enum(["release", "cancel"]) }).strict(),
  z.object({ type: z.literal("claim"), bot: z.string().trim().min(1).max(120).optional() }).strict(),
  z.object({ type: z.literal("update"), patch: taskProviderTaskPatchSchema }).strict(),
]);
export type TaskProviderAction = z.infer<typeof taskProviderActionSchema>;

export const taskProviderActionRequestSchema = z.object({
  providerId: z.string().regex(TASK_PROVIDER_ID).optional(),
  id: z.string().trim().min(1).max(64),
  action: taskProviderActionSchema,
}).strict();
export type TaskProviderActionRequest = z.infer<typeof taskProviderActionRequestSchema>;

export const taskProviderTaskRunResponseSchema = z.object({
  providerId: z.string(),
  providerName: z.string(),
  taskId: z.string().min(1).max(64),
  run: taskProviderRunDetailSchema.nullable(),
  fetchedAt: z.number(),
});
export type TaskProviderTaskRunResponse = z.infer<typeof taskProviderTaskRunResponseSchema>;

export const taskProviderAttachmentIdSchema = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);
const taskAttachmentBase64Max = Math.ceil(taskAttachmentMaxBytes * 4 / 3) + 1024;

export const taskProviderAttachmentQuerySchema = z.object({
  providerId: z.string().regex(TASK_PROVIDER_ID).optional(),
  id: z.string().trim().min(1).max(64),
  attachmentId: taskProviderAttachmentIdSchema,
}).strict();
export type TaskProviderAttachmentQuery = z.infer<typeof taskProviderAttachmentQuerySchema>;

export const taskProviderAttachmentUploadSchema = z.object({
  providerId: z.string().regex(TASK_PROVIDER_ID).optional(),
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(255),
  mime: z.string().trim().max(120).optional(),
  data: z.string().min(1).max(taskAttachmentBase64Max).regex(/^[A-Za-z0-9+/]*={0,2}$/),
}).strict();
export type TaskProviderAttachmentUpload = z.infer<typeof taskProviderAttachmentUploadSchema>;

export const taskProviderAttachmentUploadResultSchema = z.object({
  providerId: z.string(),
  taskId: z.string().min(1).max(64),
  attachment: taskProviderAttachmentSchema,
});
export type TaskProviderAttachmentUploadResult = z.infer<typeof taskProviderAttachmentUploadResultSchema>;

export const taskProviderAttachmentDownloadSchema = z.object({
  providerId: z.string(),
  taskId: z.string().min(1).max(64),
  attachmentId: z.string().min(1).max(64),
  name: z.string().max(300).default(""),
  mime: z.string().max(120).default(""),
  size: z.number().int().nonnegative().default(0),
  data: z.string().min(1).max(taskAttachmentBase64Max),
});
export type TaskProviderAttachmentDownload = z.infer<typeof taskProviderAttachmentDownloadSchema>;

export const taskProviderAttachmentDeleteResultSchema = z.object({ ok: z.literal(true) });
export type TaskProviderAttachmentDeleteResult = z.infer<typeof taskProviderAttachmentDeleteResultSchema>;
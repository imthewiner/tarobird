import { z } from "zod";

/** Host-side task source: an external task board the composer can post to.
 * The protocol stays generic on purpose — shared code names no product. */
export const TASK_PROVIDERS_CAPABILITY = "tasks.providers.v1";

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
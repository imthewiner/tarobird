import {
  localTaskRequest, saveLocalTaskProviderAutoFromHost, type LocalTaskProviderSnapshot,
} from "./local-task-provider.js";
import { mirrorTaskProvider } from "./task-providers.js";
import type { TaskTransport } from "./task-transport.js";

/** Inputs that decide whether a connected Host's task source should be kept on
 * this device for Host-independent use. Explicit device-local configuration
 * always wins over this automatic copy. */
export type HostTaskMirrorInput = {
  online: boolean;
  owner: boolean;
  showExternalTasks: boolean;
  providersAvailable: boolean;
  mirrorAvailable: boolean;
  local: LocalTaskProviderSnapshot;
};

export function shouldAutoMirrorHostTaskProvider(input: HostTaskMirrorInput): boolean {
  return input.online && input.owner && input.showExternalTasks
    && input.providersAvailable && input.mirrorAvailable
    && (!input.local.configured || input.local.origin === "host");
}

/** Copy the Host's active provider (including its token) onto this device so
 * the external task group and task actions keep working after the Host goes
 * offline. The Host must advertise `tasks.providers.mirror.v1`. */
export async function autoMirrorHostTaskProvider(
  connection: TaskTransport,
  hostKey: string,
  input: HostTaskMirrorInput,
  signal: AbortSignal,
): Promise<boolean> {
  if (!shouldAutoMirrorHostTaskProvider(input)) return false;
  const mirrored = await mirrorTaskProvider(connection, undefined, signal);
  if (!mirrored.provider) return false;
  const saved = await saveLocalTaskProviderAutoFromHost(hostKey, mirrored.provider);
  // Prime the direct provider's bounded snapshots while the Host is online.
  // Failures are harmless: normal reads still retry the board directly.
  void Promise.allSettled([
    localTaskRequest("/api/task-providers"),
    localTaskRequest("/api/task-providers/tasks?status=all&limit=50"),
  ]);
  return saved;
}

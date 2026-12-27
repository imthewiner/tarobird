/** Minimal transport surface used by the external task views. A HubConnection
 * satisfies it as the Host-proxied path; a device-local direct provider also
 * satisfies it so the same panels work without a connected Host. */
export interface TaskTransport {
  readonly state: { status: string };
  subscribe(listener: () => void): () => void;
  http<T = unknown>(route: string, init?: RequestInit): Promise<T>;
}

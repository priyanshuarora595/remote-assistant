export class NotLoggedIn extends Error {
  name = "NotLoggedIn";
}

export interface Session {
  name: string;
  agent: string;
  cwd: string;
  command: string;
  createdAt: number;
  activityAt: number;
  attachedClients: number;
  status: "running" | "waiting" | "idle" | "exited";
  preview: string;
  attention: { message: string; at: number } | null;
}

export async function api<T>(path: string, body?: unknown, opts: { passive?: boolean } = {}): Promise<T> {
  const res = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    credentials: "same-origin",
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(opts.passive ? { "x-ra-passive": "1" } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (res.status === 401) throw new NotLoggedIn(json.error ?? "Not logged in");
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json as T;
}

import { DurableObject } from "cloudflare:workers";

/**
 * One instance per linked laptop. Forwards opaque (end-to-end encrypted) frames between the
 * laptop agent and that machine's phone connections. Uses the WebSocket Hibernation API, so an
 * idle connection costs nothing.
 *
 * Wire format (text frames):
 *   agent -> relay   "<cid>|<frame>"      forward <frame> to client <cid>
 *                    "<cid>|X<code>"      close client <cid> with <code>
 *   relay -> agent   "<cid>|+"            client connected
 *                    "<cid>|-"            client disconnected
 *                    "<cid>|<frame>"      frame from client
 *   relay -> client  "~online" / "~offline"   laptop presence
 *   "ping" -> "pong" is answered by the runtime without waking the object.
 */
const MAX_FRAME = 512 * 1024;

export class Machine extends DurableObject {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  private agent(): WebSocket | undefined {
    return this.ctx.getWebSockets("agent")[0];
  }

  private client(cid: string): WebSocket | undefined {
    return this.ctx.getWebSockets(`c:${cid}`)[0];
  }

  async isOnline(): Promise<boolean> {
    return !!this.agent();
  }

  /** The laptop was removed (account or laptop deleted): disconnect everyone now. */
  async evict(): Promise<void> {
    // Say why before closing: a close frame alone can take a while to surface on the other end.
    for (const ws of this.ctx.getWebSockets()) {
      safeSend(ws, "~removed");
      try { ws.close(4410, "removed from account"); } catch {}
    }
  }

  async fetch(request: Request): Promise<Response> {
    const role = request.headers.get("x-ra-role");
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];

    if (role === "agent") {
      for (const old of this.ctx.getWebSockets("agent")) old.close(4409, "replaced by a newer connection");
      this.ctx.acceptWebSocket(server, ["agent"]);
      for (const c of this.ctx.getWebSockets("client")) {
        safeSend(c, "~online");
        safeSend(server, `${cidOf(c)}|+`);
      }
    } else if (role === "client") {
      const cid = crypto.randomUUID().slice(0, 8);
      this.ctx.acceptWebSocket(server, ["client", `c:${cid}`]);
      server.serializeAttachment({ cid });
      const agent = this.agent();
      safeSend(server, agent ? "~online" : "~offline");
      if (agent) safeSend(agent, `${cid}|+`);
    } else {
      return new Response("bad role", { status: 400 });
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, msg: string | ArrayBuffer) {
    if (typeof msg !== "string" || msg.length > MAX_FRAME) return;
    // Heartbeat answered by this object itself (not the edge), proving the path is really alive.
    if (msg === "~hb") return safeSend(ws, "~hb");
    const tags = this.ctx.getTags(ws);
    if (tags.includes("agent")) {
      const bar = msg.indexOf("|");
      if (bar < 1) return;
      const cid = msg.slice(0, bar);
      const frame = msg.slice(bar + 1);
      const c = this.client(cid);
      if (!c) return safeSend(ws, `${cid}|-`);
      if (frame.startsWith("X")) c.close(Number(frame.slice(1)) || 1000, "closed by laptop");
      else safeSend(c, frame);
    } else {
      const agent = this.agent();
      if (!agent) return safeSend(ws, "~offline");
      safeSend(agent, `${cidOf(ws)}|${msg}`);
    }
  }

  async webSocketClose(ws: WebSocket, code: number) {
    this.gone(ws);
    try { ws.close(code === 1005 ? 1000 : code, "bye"); } catch {}
  }

  async webSocketError(ws: WebSocket) {
    this.gone(ws);
  }

  private gone(ws: WebSocket) {
    const tags = this.ctx.getTags(ws);
    if (tags.includes("agent")) {
      if (this.ctx.getWebSockets("agent").some((a) => a !== ws)) return; // replaced, not offline
      for (const c of this.ctx.getWebSockets("client")) safeSend(c, "~offline");
    } else {
      const agent = this.agent();
      if (agent) safeSend(agent, `${cidOf(ws)}|-`);
    }
  }
}

function cidOf(ws: WebSocket): string {
  return (ws.deserializeAttachment() as { cid: string }).cid;
}

function safeSend(ws: WebSocket, data: string) {
  try {
    ws.send(data);
  } catch {}
}

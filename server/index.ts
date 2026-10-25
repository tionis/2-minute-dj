import { DurableObject } from "cloudflare:workers";
import type { PublicSummary } from "../src/lib/types.js";
import { GameRoomCore, type AuthenticatedActor, type Connection } from "./game-room.js";
import { KvRoomStorage, SUMMARY_TTL_MS, validateSummary } from "./room-store.js";

interface Env {
  ASSETS: Fetcher;
  ROOMS: DurableObjectNamespace<GameRoom>;
  SUMMARIES: DurableObjectNamespace<SummaryArchive>;
}

interface Attachment {
  id: string;
  actor: AuthenticatedActor | null;
}

/** One Durable Object per four-letter room code. WebSockets hibernate between messages. */
export class GameRoom extends DurableObject<Env> {
  private room: GameRoomCore | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request: Request): Promise<Response> {
    const code = new URL(request.url).pathname.split("/").pop() ?? "";
    if (this.ctx.storage.kv.get("code") === undefined) this.ctx.storage.kv.put("code", code);
    if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ id: crypto.randomUUID(), actor: null } satisfies Attachment);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") { socket.close(4400, "Expected text"); return; }
    await this.core().handleMessage(connection(socket), message);
  }

  async webSocketClose(socket: WebSocket): Promise<void> {
    await this.core().handleClose(connection(socket));
  }

  async webSocketError(socket: WebSocket): Promise<void> {
    await this.core().handleClose(connection(socket));
  }

  async alarm(): Promise<void> {
    await this.core().alarm();
  }

  private core(): GameRoomCore {
    this.room ??= new GameRoomCore(this.ctx.storage.kv.get<string>("code") ?? "", new KvRoomStorage(this.ctx.storage.kv), {
      connections: () => this.ctx.getWebSockets().filter((socket) => socket.readyState === WebSocket.OPEN).map(connection),
      saveSummary: (summary) => this.env.SUMMARIES.getByName(summary.id).save(summary),
      setAlarm: (at) => { void (at === null ? this.ctx.storage.deleteAlarm() : this.ctx.storage.setAlarm(at)); },
      later: (callback, ms) => { setTimeout(callback, ms); },
    });
    return this.room;
  }
}

function connection(socket: WebSocket): Connection {
  const attachment = (socket.deserializeAttachment() as Attachment | null) ?? { id: "", actor: null };
  return {
    id: attachment.id,
    actor: attachment.actor,
    authenticate(actor) { socket.serializeAttachment({ ...attachment, actor } satisfies Attachment); },
    send(message) { try { socket.send(JSON.stringify(message)); } catch { /* the close handler follows */ } },
    close(code, reason) { try { socket.close(code, reason); } catch { /* already closed */ } },
  };
}

/** One Durable Object per public, credential-free session summary. Deletes itself after it expires. */
export class SummaryArchive extends DurableObject<Env> {
  async save(summary: PublicSummary): Promise<void> {
    const validated = validateSummary(summary);
    this.ctx.storage.kv.put("summary", validated);
    await this.ctx.storage.setAlarm(validated.createdAt + SUMMARY_TTL_MS);
  }

  async load(): Promise<PublicSummary | null> {
    const summary = this.ctx.storage.kv.get<PublicSummary>("summary");
    if (!summary || Date.now() - summary.createdAt > SUMMARY_TTL_MS) return null;
    return summary;
  }

  async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}

function json(body: unknown, status = 200, headers: HeadersInit = {}): Response {
  return Response.json(body, { status, headers });
}

function originAllowed(request: Request, url: URL): boolean {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    return parsed.host === url.host || ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  } catch { return false; }
}

async function youtubeMetadata(url: URL, ctx: ExecutionContext): Promise<Response> {
  const videoId = url.searchParams.get("videoId") ?? "";
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return json({ error: "Invalid YouTube video ID" }, 400);
  const cacheKey = new Request(`https://youtube-metadata.internal/${videoId}`);
  const cached = await caches.default.match(cacheKey);
  if (cached) return cached;
  try {
    const oembed = `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}`;
    const upstream = await fetch(oembed, { signal: AbortSignal.timeout(5_000) });
    if (!upstream.ok) throw new Error(`YouTube returned ${upstream.status}`);
    const data = await upstream.json() as { title?: unknown };
    const title = String(data.title ?? "Unknown Track").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 200) || "Unknown Track";
    const response = json({ title }, 200, { "Cache-Control": "public, max-age=86400" });
    ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
    return response;
  } catch (error) {
    console.error(JSON.stringify({ event: "youtube_metadata_failed", videoId, error: String(error) }));
    return json({ error: "YouTube metadata is unavailable" }, 502);
  }
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/healthz") return json({ ok: true });
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    if (!originAllowed(request, url)) return json({ error: "Origin not allowed" }, 403);

    const corsHeaders: Record<string, string> = request.headers.get("Origin")
      ? { "Access-Control-Allow-Origin": request.headers.get("Origin")!, "Vary": "Origin" }
      : {};
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: { ...corsHeaders, "Access-Control-Allow-Methods": "GET,HEAD,OPTIONS" } });
    }

    const room = url.pathname.match(/^\/api\/rooms\/([A-Za-z]{4})$/);
    if (room) return env.ROOMS.getByName(room[1].toUpperCase()).fetch(new Request(`https://room/${room[1].toUpperCase()}`, request));

    let response: Response;
    const summary = url.pathname.match(/^\/api\/summaries\/([0-9a-f-]{36})$/i);
    if (summary) {
      const found = await env.SUMMARIES.getByName(summary[1].toLowerCase()).load();
      response = found
        ? json(found, 200, { "Cache-Control": "public, max-age=300, stale-while-revalidate=3600" })
        : json({ error: "Summary not found" }, 404);
    } else if (url.pathname === "/api/youtube-metadata") {
      response = await youtubeMetadata(url, ctx);
    } else {
      response = json({ error: "Not found" }, 404);
    }
    response = new Response(response.body, response);
    for (const [name, value] of Object.entries(corsHeaders)) response.headers.set(name, value);
    return response;
  },
} satisfies ExportedHandler<Env>;

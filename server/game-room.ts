import { CloseCode, type ClientMessage, type CommandEnvelope, type JoinRequest, type PublicSummary, type ServerMessage } from "../src/lib/types.js";
import { advanceState, applyCommand, createInitialState, shouldAutoAdvance, shouldStartQueuedSong, startQueuedSong, type Actor } from "./game-engine.js";
import { ROOM_TTL_MS, type PersistedRoom, type RoomStorage } from "./room-store.js";

export interface AuthenticatedActor extends Actor {
  peerId: string;
  authToken: string;
}

/** One WebSocket as the room sees it; the transport keeps the actor across hibernation. */
export interface Connection {
  readonly id: string;
  readonly actor: AuthenticatedActor | null;
  authenticate(actor: AuthenticatedActor): void;
  send(message: ServerMessage): void;
  close(code: number, reason: string): void;
}

/** What the room needs from the runtime hosting it. */
export interface RoomHost {
  connections(): Connection[];
  saveSummary(summary: PublicSummary): Promise<void>;
  setAlarm(at: number | null): void;
  later(callback: () => void, ms: number): void;
}

export class RoomRejection extends Error {
  constructor(readonly code: number, message: string) { super(message); }
}

// The host is a connection but is not part of the 50-player gameplay cap.
// Leave a little headroom for reconnects.
const MAX_CONNECTIONS = 64;
const MAX_MESSAGE_BYTES = 16 * 1024;

/**
 * The authoritative room: authenticates connections, acknowledges and deduplicates
 * commands, persists state before acknowledging it, publishes snapshots, and runs
 * server-owned timers. Messages are processed strictly one at a time.
 */
export class GameRoomCore {
  private persisted: PersistedRoom | null;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    readonly code: string,
    private readonly storage: RoomStorage,
    private readonly host: RoomHost,
    private readonly ttlMs = ROOM_TTL_MS,
  ) {
    this.persisted = storage.load();
  }

  handleMessage(connection: Connection, raw: string): Promise<void> {
    return this.enqueue(async () => {
      let message: ClientMessage;
      try {
        if (raw.length > MAX_MESSAGE_BYTES) throw new Error("Message is too large");
        message = JSON.parse(raw) as ClientMessage;
      } catch {
        connection.close(CloseCode.BadRequest, "Malformed message");
        return;
      }
      if (message?.type === "join") {
        this.join(connection, message);
      } else if (message?.type === "command" && connection.actor) {
        await this.handleCommand(connection, connection.actor, { id: message.id, command: message.command });
      } else {
        connection.close(CloseCode.BadRequest, "Join the room first");
      }
    });
  }

  handleClose(connection: Connection): Promise<void> {
    return this.enqueue(() => {
      const playerId = connection.actor?.playerId;
      if (!this.persisted || !playerId) return;
      if (this.host.connections().some((other) => other.id !== connection.id && other.actor?.playerId === playerId)) return;
      const player = this.persisted.state.players.find((candidate) => candidate.id === playerId);
      if (player?.connected) {
        player.connected = false;
        this.commit(this.persisted);
      }
    });
  }

  alarm(now = Date.now()): Promise<void> {
    return this.enqueue(() => {
      if (!this.persisted) { this.host.setAlarm(null); return; }
      if (now - this.persisted.updatedAt >= this.ttlMs && this.host.connections().length === 0) {
        this.storage.delete();
        this.persisted = null;
        this.host.setAlarm(null);
        return;
      }
      this.settle(now);
    });
  }

  private enqueue(task: () => void | Promise<void>): Promise<void> {
    const run = this.queue.then(task);
    this.queue = run.catch((error) => console.error(JSON.stringify({ event: "room_task_failed", error: String(error) })));
    return run;
  }

  private join(connection: Connection, request: JoinRequest): void {
    try {
      if (connection.actor) throw new RoomRejection(CloseCode.BadRequest, "Already joined");
      const actor = this.authenticate(request);
      for (const other of this.host.connections()) {
        // A player reconnecting from a fresh socket supersedes its stale one.
        if (other.id !== connection.id && actor.playerId && other.actor?.playerId === actor.playerId) {
          other.close(CloseCode.Replaced, "This player connected from another tab");
        }
      }
      connection.authenticate(actor);
      const room = this.persisted!;
      if (actor.role === "player" && actor.playerId) {
        room.playerTokens[actor.playerId] = actor.authToken;
        const existing = room.state.players.find((player) => player.id === actor.playerId);
        if (existing) {
          existing.connected = true;
        } else {
          const nickname = cleanJoinNickname(request.nickname);
          room.state.players.push({
            id: actor.playerId, userId: actor.peerId, nickname, avatarSeed: nickname,
            joinedAt: Date.now(), connected: true,
          });
        }
        this.commit(room);
      } else {
        connection.send({ type: "state", snapshot: room.state });
      }
    } catch (error) {
      if (error instanceof RoomRejection) connection.close(error.code, error.message);
      else {
        console.error(JSON.stringify({ event: "room_join_failed", error: String(error) }));
        connection.close(CloseCode.ServerError, "Room data could not be restored");
      }
    }
  }

  private authenticate(request: JoinRequest): AuthenticatedActor {
    if (typeof request.authToken !== "string" || request.authToken.length < 16 || request.authToken.length > 128 ||
        typeof request.peerId !== "string" || !request.peerId || request.peerId.length > 128) {
      throw new RoomRejection(CloseCode.BadRequest, "Missing client identity");
    }
    if (this.host.connections().filter((connection) => connection.actor).length >= MAX_CONNECTIONS) {
      throw new RoomRejection(CloseCode.Full, "Room is full");
    }
    if (request.mode === "host") {
      if (!this.persisted) this.create(request);
      if (request.authToken !== this.persisted!.hostToken) throw new RoomRejection(CloseCode.Forbidden, "Host identity rejected");
      return { role: "host", peerId: request.peerId, authToken: request.authToken };
    }

    if (!this.persisted) throw new RoomRejection(CloseCode.NotFound, "Room not found");
    if (typeof request.playerId !== "string" || !request.playerId || request.playerId.length > 64 ||
        typeof request.nickname !== "string" || !request.nickname.trim()) {
      throw new RoomRejection(CloseCode.BadRequest, "Player details are required");
    }
    if (this.persisted.revokedTokens.includes(request.authToken)) throw new RoomRejection(CloseCode.Forbidden, "Player was removed from this room");
    const knownToken = this.persisted.playerTokens[request.playerId];
    if (knownToken && knownToken !== request.authToken) throw new RoomRejection(CloseCode.Forbidden, "Player identity rejected");
    if (!knownToken && this.persisted.state.players.length >= 50) throw new RoomRejection(CloseCode.Full, "Room is full");
    return { role: "player", playerId: request.playerId, peerId: request.peerId, authToken: request.authToken };
  }

  private create(request: JoinRequest): void {
    this.persisted = {
      version: 1,
      state: createInitialState(this.code, request.peerId),
      hostToken: request.authToken,
      playerTokens: {},
      revokedTokens: [],
      processedCommands: [],
      updatedAt: Date.now(),
    };
    this.save(this.persisted);
  }

  private async handleCommand(connection: Connection, actor: AuthenticatedActor, envelope: CommandEnvelope): Promise<void> {
    const room = this.persisted;
    try {
      if (!room) throw new Error("The room was closed");
      if (typeof envelope.id !== "string" || !envelope.id || envelope.id.length > 64 || !envelope.command) throw new Error("Malformed command");
      if (JSON.stringify(envelope).length > 8_192) throw new Error("Command is too large");
      if (room.processedCommands.includes(envelope.id)) {
        connection.send({ type: "ack", id: envelope.id, ok: true });
        return;
      }
      const state = applyCommand(room.state, actor, envelope.command);
      if (envelope.command.type === "closeRoom") {
        connection.send({ type: "ack", id: envelope.id, ok: true });
        this.storage.delete();
        this.persisted = null;
        this.host.setAlarm(null);
        this.broadcast({ type: "roomClosed", reason: "The host closed this room" });
        this.host.later(() => { for (const other of this.host.connections()) other.close(CloseCode.Closed, "Room closed"); }, 50);
        return;
      }
      const next: PersistedRoom = {
        ...room,
        state,
        playerTokens: { ...room.playerTokens },
        revokedTokens: [...room.revokedTokens],
        processedCommands: [...room.processedCommands.slice(-1023), envelope.id],
      };
      if (envelope.command.type === "kickPlayer") {
        const revoked = next.playerTokens[envelope.command.playerId];
        if (revoked) next.revokedTokens = [...next.revokedTokens.slice(-255), revoked];
        delete next.playerTokens[envelope.command.playerId];
      }
      if (envelope.command.type === "leaveRoom" && actor.playerId) delete next.playerTokens[actor.playerId];
      if (envelope.command.type === "endSession" && state.room.status === "FINISHED" && room.state.room.status !== "FINISHED") {
        await this.host.saveSummary(createSummary(state));
      }
      this.commit(next);
      connection.send({ type: "ack", id: envelope.id, ok: true });
      if (envelope.command.type === "kickPlayer") this.disconnectPlayer(envelope.command.playerId, "You were removed from the room");
      if (envelope.command.type === "leaveRoom") this.host.later(() => connection.close(CloseCode.Left, "Left room"), 25);
      this.settle();
    } catch (error) {
      connection.send({ type: "ack", id: envelope?.id, ok: false, error: error instanceof Error ? error.message : "Command rejected" });
    }
  }

  /** Applies server-owned transitions that are due and schedules the next one. */
  private settle(now = Date.now()): void {
    if (!this.persisted) return;
    for (let step = 0; step < 8; step++) {
      const state = this.persisted.state;
      if (shouldStartQueuedSong(state)) {
        const next = structuredClone(state);
        startQueuedSong(next, now);
        this.commit({ ...this.persisted, state: next });
      } else if (shouldAutoAdvance(state, now)) {
        const next = structuredClone(state);
        advanceState(next, true, now);
        this.commit({ ...this.persisted, state: next });
      } else break;
    }
    this.scheduleAlarm();
  }

  private scheduleAlarm(): void {
    if (!this.persisted) return;
    const { room } = this.persisted.state;
    const expiry = this.persisted.updatedAt + this.ttlMs;
    const trackEnd = room.status === "PLAYING" && room.autoSkip !== false && room.currentVideoId && room.playbackStartedAt
      ? room.playbackStartedAt + (room.timerDuration ?? 120) * 1000
      : Infinity;
    this.host.setAlarm(Math.min(expiry, trackEnd));
  }

  private save(room: PersistedRoom): void {
    room.updatedAt = Date.now();
    this.storage.save(room);
  }

  private commit(next: PersistedRoom): void {
    this.save(next);
    this.persisted = next;
    this.broadcast({ type: "state", snapshot: next.state });
  }

  private broadcast(message: ServerMessage): void {
    for (const connection of this.host.connections()) if (connection.actor) connection.send(message);
  }

  private disconnectPlayer(playerId: string, reason: string): void {
    for (const connection of this.host.connections()) {
      if (connection.actor?.playerId === playerId) {
        connection.send({ type: "kicked", reason });
        connection.close(CloseCode.Kicked, reason);
      }
    }
  }
}

function cleanJoinNickname(value: unknown): string {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 12) || "DJ";
}

function createSummary(state: PersistedRoom["state"]): PublicSummary {
  const id = state.room.summaryId;
  if (!id) throw new Error("Summary ID is missing");
  return {
    id,
    roomCode: state.room.code,
    createdAt: Date.now(),
    songs: state.queueItems
      .filter((item) => item.status === "PLAYED" || item.status === "SKIPPED")
      .map((item) => ({
        id: item.id,
        video_id: item.videoId,
        video_title: item.videoTitle ?? "Unknown Track",
        player_nickname: state.players.find((player) => player.id === item.playerId)?.nickname ?? "Unknown",
        votes: Object.values(item.votes ?? {}),
        status: item.status as "PLAYED" | "SKIPPED",
      })),
  };
}

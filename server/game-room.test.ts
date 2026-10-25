import { describe, expect, it, vi } from "vitest";
import { CloseCode, type ClientMessage, type GameStateSnapshot, type PublicSummary, type ServerMessage } from "../src/lib/types.js";
import { createInitialState } from "./game-engine.js";
import { GameRoomCore, type AuthenticatedActor, type Connection, type RoomHost } from "./game-room.js";
import type { PersistedRoom, RoomStorage } from "./room-store.js";

class MemoryStorage implements RoomStorage {
  record: PersistedRoom | null = null;
  load() { return this.record && structuredClone(this.record); }
  save(room: PersistedRoom) { this.record = structuredClone(room); }
  delete() { this.record = null; }
}

class FakeConnection implements Connection {
  static next = 0;
  readonly id = `connection-${FakeConnection.next++}`;
  actor: AuthenticatedActor | null = null;
  sent: ServerMessage[] = [];
  closed: { code: number; reason: string } | null = null;
  authenticate(actor: AuthenticatedActor) { this.actor = actor; }
  send(message: ServerMessage) { this.sent.push(structuredClone(message)); }
  close(code: number, reason: string) { this.closed = { code, reason }; }
  acks() { return this.sent.filter((message) => message.type === "ack"); }
}

const HOST_TOKEN = "host-secret-token-long";
const ALICE_TOKEN = "alice-secret-token-long";
const SONG_ID = "00000000-0000-4000-8000-000000000001";

function persisted(): PersistedRoom {
  const state: GameStateSnapshot = createInitialState("TEST", "host");
  state.players.push({ id: "alice", userId: "peer", nickname: "Alice", avatarSeed: "a", joinedAt: 1, connected: true });
  return { version: 1, state, hostToken: HOST_TOKEN, playerTokens: { alice: ALICE_TOKEN },
    revokedTokens: [], processedCommands: [], updatedAt: Date.now() };
}

function setup(initial: PersistedRoom | null = persisted()) {
  const storage = new MemoryStorage(); if (initial) storage.save(initial);
  const connections: FakeConnection[] = [];
  const summaries: PublicSummary[] = [];
  const host: RoomHost = {
    connections: () => connections.filter((connection) => !connection.closed),
    saveSummary: async (summary) => { summaries.push(structuredClone(summary)); },
    setAlarm: vi.fn(),
    later: (callback) => callback(),
  };
  const room = new GameRoomCore("TEST", storage, host);
  const send = (connection: FakeConnection, message: ClientMessage) => room.handleMessage(connection, JSON.stringify(message));
  const connect = async (message: ClientMessage) => {
    const connection = new FakeConnection(); connections.push(connection); await send(connection, message); return connection;
  };
  const joinAlice = () => connect({ type: "join", mode: "player", authToken: ALICE_TOKEN, peerId: "peer", playerId: "alice", nickname: "Alice" });
  const joinHost = () => connect({ type: "join", mode: "host", authToken: HOST_TOKEN, peerId: "host" });
  return { room, storage, host, summaries, send, connect, joinAlice, joinHost };
}

describe("GameRoomCore protocol", () => {
  it("creates a room for the first host and rejects players for unknown rooms", async () => {
    const { storage, connect, joinHost } = setup(null);
    const player = await connect({ type: "join", mode: "player", authToken: ALICE_TOKEN, peerId: "peer", playerId: "alice", nickname: "Alice" });
    expect(player.closed?.code).toBe(CloseCode.NotFound);
    const host = await joinHost();
    expect(host.closed).toBeNull();
    expect(host.sent[0]).toMatchObject({ type: "state", snapshot: { room: { code: "TEST", status: "LOBBY" } } });
    expect(storage.record?.hostToken).toBe(HOST_TOKEN);
  });

  it("rejects a host with the wrong credential", async () => {
    const { connect } = setup();
    const impostor = await connect({ type: "join", mode: "host", authToken: "another-token-entirely", peerId: "x" });
    expect(impostor.closed?.code).toBe(CloseCode.Forbidden);
  });

  it("deduplicates retried command IDs while acknowledging every delivery", async () => {
    const { storage, send, joinAlice } = setup();
    const alice = await joinAlice();
    const command: ClientMessage = { type: "command", id: "same-command", command: { type: "queueSong",
      queueItemId: SONG_ID, videoId: "dQw4w9WgXcQ", videoTitle: "Song", highlightStart: 0 } };
    await send(alice, command); await send(alice, command);
    expect(storage.record?.state.queueItems).toHaveLength(1);
    expect(alice.acks()).toEqual([{ type: "ack", id: "same-command", ok: true }, { type: "ack", id: "same-command", ok: true }]);
  });

  it("refuses commands from connections that have not joined", async () => {
    const { storage, connect } = setup();
    const stranger = await connect({ type: "command", id: "x", command: { type: "closeRoom" } });
    expect(stranger.closed?.code).toBe(CloseCode.BadRequest);
    expect(storage.record).not.toBeNull();
  });

  it("revokes a kicked session and disconnects its active client", async () => {
    const { storage, send, connect, joinAlice, joinHost } = setup();
    const alice = await joinAlice(); const host = await joinHost();
    await send(host, { type: "command", id: "kick", command: { type: "kickPlayer", playerId: "alice" } });
    expect(storage.record?.playerTokens.alice).toBeUndefined();
    expect(storage.record?.revokedTokens).toContain(ALICE_TOKEN);
    expect(alice.sent.at(-1)).toEqual({ type: "kicked", reason: "You were removed from the room" });
    expect(alice.closed?.code).toBe(CloseCode.Kicked);
    const again = await connect({ type: "join", mode: "player", authToken: ALICE_TOKEN, peerId: "peer", playerId: "alice", nickname: "Alice" });
    expect(again.closed).toEqual({ code: CloseCode.Forbidden, reason: "Player was removed from this room" });
  });

  it("rejects oversized commands before applying them", async () => {
    const { storage, send, joinAlice } = setup();
    const alice = await joinAlice();
    await send(alice, { type: "command", id: "large", command: { type: "renamePlayer", nickname: "x".repeat(9_000) } });
    expect(storage.record?.state.players[0].nickname).toBe("Alice");
    expect(alice.acks()[0]).toMatchObject({ id: "large", ok: false });
  });

  it("keeps a dropped player's record and marks it connected again on reconnect", async () => {
    const { room, storage, joinAlice } = setup();
    const first = await joinAlice();
    first.close(1006, "network");
    await room.handleClose(first);
    expect(storage.record?.state.players[0]).toMatchObject({ id: "alice", connected: false });
    const second = await joinAlice();
    expect(second.closed).toBeNull();
    expect(storage.record?.state.players[0].connected).toBe(true);
  });

  it("replaces a stale socket when the same player reconnects", async () => {
    const { room, storage, joinAlice } = setup();
    const stale = await joinAlice(); const fresh = await joinAlice();
    expect(stale.closed?.code).toBe(CloseCode.Replaced);
    await room.handleClose(stale);
    expect(fresh.closed).toBeNull();
    expect(storage.record?.state.players[0].connected).toBe(true);
  });

  it("persists a credential-free public summary when a session ends", async () => {
    const initial = persisted();
    initial.state.room.status = "PLAYING";
    initial.state.queueItems.push({ id: SONG_ID, playerId: "alice",
      videoId: "dQw4w9WgXcQ", videoTitle: "Song", highlightStart: 0, status: "PENDING", createdAt: 1 });
    initial.state.room.activeQueueItemId = SONG_ID;
    initial.state.room.currentVideoId = "dQw4w9WgXcQ";
    const { summaries, send, joinHost } = setup(initial);
    const host = await joinHost();
    await send(host, { type: "command", id: "end", command: { type: "endSession" } });
    expect(summaries[0].songs[0]).toMatchObject({ video_title: "Song", player_nickname: "Alice", status: "PLAYED" });
    expect(JSON.stringify(summaries[0])).not.toContain("secret-token");
    expect(host.acks()).toEqual([{ type: "ack", id: "end", ok: true }]);
  });

  it("deletes the room and notifies everyone when the host closes it", async () => {
    const { storage, send, joinAlice, joinHost } = setup();
    const alice = await joinAlice(); const host = await joinHost();
    await send(host, { type: "command", id: "close", command: { type: "closeRoom" } });
    expect(storage.record).toBeNull();
    expect(alice.sent.at(-1)).toEqual({ type: "roomClosed", reason: "The host closed this room" });
    expect(alice.closed?.code).toBe(CloseCode.Closed);
  });

  it("schedules an alarm for the end of the current track and advances when it fires", async () => {
    const initial = persisted();
    initial.state.room.status = "PLAYING";
    initial.state.queueItems.push({ id: SONG_ID, playerId: "alice",
      videoId: "dQw4w9WgXcQ", highlightStart: 0, status: "PENDING", createdAt: 1 });
    const { room, storage, host, send, joinHost } = setup(initial);
    const display = await joinHost();
    await send(display, { type: "command", id: "time", command: { type: "setTimer", seconds: 30 } });
    const startedAt = storage.record!.state.room.playbackStartedAt!;
    expect(storage.record?.state.room.activeQueueItemId).toBe(SONG_ID);
    expect(host.setAlarm).toHaveBeenLastCalledWith(startedAt + 30_000);
    await room.alarm(startedAt + 30_000);
    expect(storage.record?.state.queueItems[0].status).toBe("PLAYED");
  });

  it("forgets an expired room only once nobody is connected", async () => {
    const { room, storage, joinHost } = setup();
    const display = await joinHost();
    await room.alarm(Date.now() + 25 * 60 * 60 * 1000);
    expect(storage.record).not.toBeNull();
    display.close(1000, "bye");
    await room.alarm(Date.now() + 25 * 60 * 60 * 1000);
    expect(storage.record).toBeNull();
  });
});

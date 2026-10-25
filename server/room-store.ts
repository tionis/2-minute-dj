import type { GameStateSnapshot, PublicSummary } from "../src/lib/types.js";

export interface PersistedRoom {
  version: 1;
  state: GameStateSnapshot;
  hostToken: string;
  playerTokens: Record<string, string>;
  revokedTokens: string[];
  processedCommands: string[];
  updatedAt: number;
}

export const ROOM_TTL_MS = 24 * 60 * 60 * 1000;
export const SUMMARY_TTL_MS = 90 * 24 * 60 * 60 * 1000;

/** One room's durable snapshot. Synchronous so a save completes before the matching acknowledgement is sent. */
export interface RoomStorage {
  load(): PersistedRoom | null;
  save(room: PersistedRoom): void;
  delete(): void;
}

/** The subset of a SQLite-backed Durable Object's synchronous KV API the room needs. */
export interface SyncKv {
  get<T = unknown>(key: string): T | undefined;
  put<T>(key: string, value: T): void;
  delete(key: string): boolean;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateRoom(value: unknown): PersistedRoom {
  if (!isObject(value) || !isObject(value.state) || !isObject(value.state.room)) throw new Error("Invalid room snapshot");
  const state = value.state as unknown as GameStateSnapshot;
  if (!Array.isArray(state.players) || !Array.isArray(state.queueItems)) throw new Error("Invalid room collections");
  if (state.players.length > 50 || state.queueItems.length > 200) throw new Error("Room snapshot exceeds limits");
  if (typeof state.room.id !== "string" || !/^[A-Z]{4}$/.test(String(state.room.code))) throw new Error("Invalid room identity");
  if (!["LOBBY", "PLAYING", "PAUSED", "FINISHED"].includes(state.room.status) ||
      typeof state.room.creatorId !== "string" || typeof state.room.createdAt !== "number") throw new Error("Invalid room state");
  if (!state.players.every((player) => isObject(player) && typeof player.id === "string" &&
      typeof player.userId === "string" && typeof player.nickname === "string" &&
      typeof player.avatarSeed === "string" && typeof player.joinedAt === "number")) throw new Error("Invalid player record");
  if (!state.queueItems.every((item) => isObject(item) && typeof item.id === "string" &&
      typeof item.playerId === "string" && /^[A-Za-z0-9_-]{11}$/.test(String(item.videoId)) &&
      typeof item.highlightStart === "number" && Number.isFinite(item.highlightStart) &&
      ["PENDING", "PLAYED", "SKIPPED"].includes(item.status) && typeof item.createdAt === "number")) {
    throw new Error("Invalid queue record");
  }
  if (!isObject(value.playerTokens) || typeof value.hostToken !== "string" || value.hostToken.length < 16) throw new Error("Invalid room credentials");
  if (!Array.isArray(value.processedCommands) || !value.processedCommands.every((id) => typeof id === "string")) throw new Error("Invalid command history");
  if (value.revokedTokens !== undefined && (!Array.isArray(value.revokedTokens) || !value.revokedTokens.every((token) => typeof token === "string"))) throw new Error("Invalid revocation list");
  if (typeof value.updatedAt !== "number" || !Number.isFinite(value.updatedAt)) throw new Error("Invalid room timestamp");
  return { ...value, version: 1, revokedTokens: value.revokedTokens ?? [] } as unknown as PersistedRoom;
}

export function validateSummary(value: unknown): PublicSummary {
  if (!isObject(value) || typeof value.id !== "string" || !/^[0-9a-f-]{36}$/i.test(value.id) ||
      typeof value.roomCode !== "string" || typeof value.createdAt !== "number" || !Array.isArray(value.songs) || value.songs.length > 200) {
    throw new Error("Invalid public summary");
  }
  if (!value.songs.every((song) => isObject(song) && typeof song.id === "string" &&
      /^[A-Za-z0-9_-]{11}$/.test(String(song.video_id)) && typeof song.video_title === "string" &&
      typeof song.player_nickname === "string" && Array.isArray(song.votes) &&
      song.votes.every((vote) => typeof vote === "number" && Number.isFinite(vote) && vote >= 0 && vote <= 100) &&
      ["PLAYED", "SKIPPED"].includes(String(song.status)))) throw new Error("Invalid summary song");
  return value as unknown as PublicSummary;
}

const ROOM_KEY = "room";
const BACKUP_KEY = "room.bak";

export class KvRoomStorage implements RoomStorage {
  constructor(private readonly kv: SyncKv, private readonly ttlMs = ROOM_TTL_MS) {}

  load(): PersistedRoom | null {
    const stored = this.kv.get<string>(ROOM_KEY);
    if (stored === undefined) return null;
    let room: PersistedRoom;
    try {
      room = this.read(stored);
    } catch (error) {
      const backup = this.kv.get<string>(BACKUP_KEY);
      if (backup === undefined) throw error;
      room = this.read(backup);
      this.kv.put(ROOM_KEY, backup);
    }
    if (Date.now() - room.updatedAt > this.ttlMs) {
      this.delete();
      return null;
    }
    return room;
  }

  save(room: PersistedRoom): void {
    const serialized = JSON.stringify(validateRoom(room));
    const previous = this.kv.get<string>(ROOM_KEY);
    if (previous !== undefined) this.kv.put(BACKUP_KEY, previous);
    this.kv.put(ROOM_KEY, serialized);
  }

  delete(): void {
    this.kv.delete(ROOM_KEY);
    this.kv.delete(BACKUP_KEY);
  }

  private read(serialized: string): PersistedRoom {
    if (serialized.length > 2 * 1024 * 1024) throw new Error("Room snapshot is too large");
    return validateRoom(JSON.parse(serialized));
  }
}

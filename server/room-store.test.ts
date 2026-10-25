import { describe, expect, it } from "vitest";
import { createInitialState } from "./game-engine.js";
import { KvRoomStorage, type PersistedRoom, type SyncKv } from "./room-store.js";

class MapKv implements SyncKv {
  values = new Map<string, unknown>();
  get<T>(key: string) { return this.values.get(key) as T | undefined; }
  put<T>(key: string, value: T) { this.values.set(key, value); }
  delete(key: string) { return this.values.delete(key); }
}

function setup(ttlMs?: number): [MapKv, KvRoomStorage] {
  const kv = new MapKv();
  return [kv, new KvRoomStorage(kv, ttlMs)];
}

function record(updatedAt = Date.now()): PersistedRoom {
  return { version: 1, state: createInitialState("TEST", "host"), hostToken: "host-secret-token-long",
    playerTokens: { alice: "player-secret" }, revokedTokens: [], processedCommands: ["command"], updatedAt };
}

describe("KvRoomStorage", () => {
  it("persists and restores validated room snapshots", () => {
    const [, storage] = setup(); const value = record(); storage.save(value);
    expect(storage.load()).toEqual(value);
  });

  it("refuses to persist an invalid snapshot", () => {
    const [kv, storage] = setup(); const value = record(); value.hostToken = "short";
    expect(() => storage.save(value)).toThrow("credentials");
    expect(kv.values.size).toBe(0);
  });

  it("recovers the previous snapshot when the primary record is corrupt", () => {
    const [kv, storage] = setup(); storage.save(record());
    const second = record(Date.now() + 1); second.state.room.status = "PLAYING"; storage.save(second);
    kv.put("room", "not json");
    expect(storage.load()?.state.room.status).toBe("LOBBY");
    expect(storage.load()?.state.room.status).toBe("LOBBY");
  });

  it("expires and deletes stale rooms", () => {
    const [kv, storage] = setup(10); storage.save(record());
    kv.put("room", JSON.stringify(record(Date.now() - 100)));
    expect(storage.load()).toBeNull();
    expect(kv.values.size).toBe(0);
  });

  it("deletes room credentials and snapshots", () => {
    const [kv, storage] = setup(); storage.save(record()); storage.save(record()); storage.delete();
    expect(storage.load()).toBeNull();
    expect(kv.values.size).toBe(0);
  });

  it("returns null for unknown rooms", () => { const [, storage] = setup(); expect(storage.load()).toBeNull(); });
});

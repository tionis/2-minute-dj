import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RealtimeGameClient } from "./realtime-client";
import { CloseCode } from "./types";

const snapshot = { room: { id: "r", code: "TEST", creatorId: "host", status: "LOBBY", createdAt: 1 }, players: [], queueItems: [] };

class FakeWebSocket {
  static OPEN = 1;
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  constructor(readonly url: string) { FakeWebSocket.instances.push(this); }
  send(data: string) { this.sent.push(data); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.(); }
  receive(message: unknown) { this.onmessage?.({ data: JSON.stringify(message) }); }
  drop(code: number, reason = "") { this.readyState = 3; this.onclose?.({ code, reason }); }
  commands() { return this.sent.map((data) => JSON.parse(data)).filter((message) => message.type === "command"); }
}

async function connectedClient() {
  const client = new RealtimeGameClient();
  const connected = client.connectHost("TEST", "host", "host-secret-token-long");
  const socket = FakeWebSocket.instances.at(-1)!;
  socket.open();
  expect(JSON.parse(socket.sent[0])).toMatchObject({ type: "join", mode: "host", authToken: "host-secret-token-long" });
  socket.receive({ type: "state", snapshot });
  await connected;
  return { client, socket };
}

describe("RealtimeGameClient command delivery", () => {
  beforeEach(() => {
    vi.useFakeTimers(); FakeWebSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.stubGlobal("window", { location: { port: "", origin: "https://dj.example", protocol: "https:", hostname: "dj.example" } });
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("connects to the room's WebSocket on the same origin", async () => {
    const { socket } = await connectedClient();
    expect(socket.url).toBe("wss://dj.example/api/rooms/TEST");
  });

  it("retries with the same command ID until the server acknowledges it", async () => {
    const { client, socket } = await connectedClient();
    const result = client.send({ type: "startGame" });
    expect(socket.commands()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2_100);
    const [first, second] = socket.commands();
    expect(second).toEqual(first);
    socket.receive({ type: "ack", id: first.id, ok: true });
    await expect(result).resolves.toBeUndefined();
  });

  it("reconnects after a dropped connection and resends unacknowledged commands", async () => {
    const { client, socket } = await connectedClient();
    const result = client.send({ type: "startGame" });
    const [original] = socket.commands();
    socket.drop(1006);
    await vi.advanceTimersByTimeAsync(600);
    const replacement = FakeWebSocket.instances.at(-1)!;
    expect(replacement).not.toBe(socket);
    replacement.open(); replacement.receive({ type: "state", snapshot });
    await vi.advanceTimersByTimeAsync(0);
    expect(replacement.commands()[0]).toEqual(original);
    replacement.receive({ type: "ack", id: original.id, ok: true });
    await expect(result).resolves.toBeUndefined();
  });

  it("does not reconnect after the player is kicked", async () => {
    const views: string[] = [];
    const { client, socket } = await connectedClient();
    client.subscribe((view) => views.push(view.status));
    socket.drop(CloseCode.Kicked, "You were removed from the room");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(views.at(-1)).toBe("error");
  });
});

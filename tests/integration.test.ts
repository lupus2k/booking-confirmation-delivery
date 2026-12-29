import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Booking } from "../src/server/store.js";

const reservation = { reservationId: "R123", guest: "ana@example.com" };
const retryMs = 80;
const wait = { interval: 25, timeout: 3000 };
let dir: string;
let serverUrl: string;
let phoneUrl: string;
let server: ChildProcess;
let phone: ChildProcess;

/** Ask the OS for an available local port. */
async function freePort() {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const address = socket.address();
  socket.close();
  await once(socket, "close");
  if (!address || typeof address === "string") throw new Error("Expected a TCP address");
  return address.port;
}

/** Start the real entry point with only local destinations and isolated storage. */
function start(role: "server" | "phone") {
  return spawn(process.execPath, ["--import", "tsx", `src/${role}/main.ts`], {
    stdio: "inherit",
    env: {
      ...process.env,
      SERVER_PORT: new URL(serverUrl).port,
      PHONE_PORT: new URL(phoneUrl).port,
      SERVER_URL: serverUrl,
      WEBHOOK_URL: phoneUrl + "/webhook",
      BOOKINGS_FILE: join(dir, "bookings.json"),
      INBOX_FILE: join(dir, "inbox.json"),
      DELIVERY_POLL_MS: "10",
      INITIAL_JITTER_MS: "20",
      RETRY_MS: String(retryMs),
      MAX_RETRY_MS: "160",
      WEBHOOK_TIMEOUT_MS: "500",
      ACK_TIMEOUT_MS: "500",
    },
  });
}

/** Wait for process exit before reusing its port or deleting its files. */
async function stop(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM") {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill(signal);
  await exited;
}

/** Probe existing read endpoints until both processes accept requests. */
async function ready() {
  await vi.waitFor(async () => {
    expect((await fetch(serverUrl + "/XXXXX")).status).toBe(404);
    expect(await inbox()).toEqual([]);
  }, wait);
}

/** Launch a fresh server and phone for each scenario. */
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "delivery-"));
  const [apiPort, devicePort] = await Promise.all([freePort(), freePort()]);
  serverUrl = "http://127.0.0.1:" + apiPort;
  phoneUrl = "http://127.0.0.1:" + devicePort;
  phone = start("phone");
  server = start("server");
  await ready();
});

/** Release both child processes and their temporary storage even after failures. */
afterEach(async () => {
  await Promise.all([stop(server), stop(phone)]);
  await rm(dir, { recursive: true, force: true });
});

/** Submit JSON and check the expected HTTP status. */
async function post(url: string, body: object, status: number) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  await response.body?.cancel();
  expect(response.status).toBe(status);
}

/** Read the persisted delivery state independently of the public API. */
async function booking(): Promise<Booking> {
  const data = JSON.parse(await readFile(join(dir, "bookings.json"), "utf8"));
  expect(data.bookings).toHaveLength(1);
  return data.bookings[0];
}

/** Read the guest's view through the phone's HTTP endpoint. */
async function inbox() {
  const response = await fetch(phoneUrl + "/inbox");
  expect(response.status).toBe(200);
  return response.json();
}

/** Verify durable acknowledgement and exactly one matching inbox entry. */
async function deliveredOnce() {
  await vi.waitFor(async () => {
    expect((await booking()).delivery.status).toBe("ACKED");
  }, wait);
  const saved = await booking();
  expect(await inbox()).toEqual([{
    deliveryId: saved.delivery.id,
    to: reservation.guest,
    confirmation: {
      reservationId: reservation.reservationId,
      confirmationCode: saved.confirmationCode,
    },
  }]);
}

test("an online phone receives and acknowledges a booking", async () => {
  await post(serverUrl + "/bookings", reservation, 201);
  await deliveredOnce();
});

test("an offline phone receives the booking once after reconnecting", async () => {
  await post(phoneUrl + "/control", { mode: "offline" }, 204);
  await post(serverUrl + "/bookings", reservation, 201);
  await sleep(3 * retryMs);
  expect(await inbox()).toEqual([]);
  expect((await booking()).delivery.status).toBe("PENDING");
  await post(phoneUrl + "/control", { mode: "online" }, 204);
  await deliveredOnce();
});

test("a lost ACK triggers redelivery without a second inbox entry", async () => {
  await post(phoneUrl + "/control", { mode: "drop-ack" }, 204);
  await post(serverUrl + "/bookings", reservation, 201);
  await vi.waitFor(async () => expect(await inbox()).toHaveLength(1), wait);
  expect((await booking()).delivery.status).toBe("PENDING");
  await post(phoneUrl + "/control", { mode: "online" }, 204);
  await deliveredOnce();
});

test("a killed server resumes the same pending delivery after restart", async () => {
  await post(phoneUrl + "/control", { mode: "offline" }, 204);
  await post(serverUrl + "/bookings", reservation, 201);
  const pending = await booking();
  expect(pending.delivery.status).toBe("PENDING");
  await stop(server, "SIGKILL");
  expect(await inbox()).toEqual([]);
  await post(phoneUrl + "/control", { mode: "online" }, 204);
  server = start("server");
  await deliveredOnce();
  expect((await booking()).delivery.id).toBe(pending.delivery.id);
});

import { once } from "node:events";
import { request } from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { launch } from "../scripts/processes.js";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Booking } from "../src/server/store.js";

const reservation = { reservationId: "R123", guest: "ana@example.com" };

const wait = { interval: 25, timeout: 3000 };
let dir: string;
let serverUrl: string;
let phoneUrl: string;
let pair: Awaited<ReturnType<typeof launch>>;

/** Probe existing read endpoints until both processes accept requests. */
async function ready() {
  await vi.waitFor(async () => {
    expect((await fetch(serverUrl + "/ready")).status).toBe(200);
    expect(await inbox()).toEqual([]);
  }, wait);
}

/** Launch a fresh server and phone for each scenario. */
beforeEach(async () => {
  pair = await launch();
  ({ dir, serverUrl, phoneUrl } = pair);
  await ready();
});

/** Release both child processes and their temporary storage even after failures. */
afterEach(async () => {
  await pair.close();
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
async function deliveredOnce(to = reservation.guest) {
  await vi.waitFor(async () => {
    expect((await booking()).delivery.status).toBe("ACKED");
  }, wait);
  const saved = await booking();
  expect(await inbox()).toEqual([{
    deliveryId: saved.delivery.id,
    to,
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
  expect((await fetch(serverUrl + "/health")).status).toBe(200);
  expect((await fetch(serverUrl + "/ready")).status).toBe(200);
  await post(serverUrl + "/bookings", reservation, 201);
  await sleep(3 * pair.retryMs);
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
  const serverMetrics = await (await fetch(serverUrl + "/metrics")).json();
  const phoneMetrics = await (await fetch(phoneUrl + "/metrics")).json();
  expect(serverMetrics.deliveryRetries).toBeGreaterThanOrEqual(1);
  expect(serverMetrics).not.toHaveProperty("duplicatesPrevented");
  expect(phoneMetrics.duplicatesPrevented).toBeGreaterThanOrEqual(1);
});

test("a killed server resumes the same pending delivery after restart", async () => {
  await post(phoneUrl + "/control", { mode: "offline" }, 204);
  await post(serverUrl + "/bookings", reservation, 201);
  const pending = await booking();
  expect(pending.delivery.status).toBe("PENDING");
  await pair.restartServer();
  expect(await inbox()).toEqual([]);
  await post(phoneUrl + "/control", { mode: "online" }, 204);

  await deliveredOnce();
  expect((await booking()).delivery.id).toBe(pending.delivery.id);
});

/** Pause a booking after the server accepts its headers but before the body completes. */
async function beginBooking() {
  const body = JSON.stringify(reservation);
  const req = request(serverUrl + "/bookings", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
      Expect: "100-continue",
    },
  });
  req.flushHeaders();
  await once(req, "continue");
  req.write(body.slice(0, -1));
  return req;
}

test.each(["SIGTERM", "SIGINT"] as const)("%s drains an accepted booking and stops polling", async signal => {
  const req = await beginBooking();
  const response = once(req, "response");
  const exited = once(pair.server, "exit");
  pair.server.kill(signal);
  await vi.waitFor(async () => {
    await expect(fetch(serverUrl + "/metrics")).rejects.toThrow();
  }, wait);
  req.end("}");
  const [reply] = await response;
  reply.resume();
  expect(reply.statusCode).toBe(201);
  expect(await exited).toEqual([0, null]);
  expect((await booking()).delivery.status).toBe("PENDING");
  expect(await inbox()).toEqual([]);
  await pair.restartServer();
  await deliveredOnce();
});

test("shutdown forces a nonzero exit when an accepted request stalls", async () => {
  const req = await beginBooking();
  req.on("error", () => {});
  const exited = once(pair.server, "exit");
  pair.server.kill("SIGTERM");
  expect(await exited).toEqual([1, null]);
  req.destroy();
});

test("a delayed phone recovers from total ACK loss with duplicate ACKs", async () => {
  await post(phoneUrl + "/control", { mode: "online", latencyMs: 25, ackLossProbability: 1 }, 204);
  await post(serverUrl + "/bookings", reservation, 201);
  await vi.waitFor(async () => {
    const metrics = await (await fetch(phoneUrl + "/metrics")).json();
    expect(metrics.duplicatesPrevented).toBeGreaterThan(0);
  }, wait);
  expect((await booking()).delivery.status).toBe("PENDING");
  await post(phoneUrl + "/control", { mode: "online", duplicateAck: true }, 204);
  await deliveredOnce();
});

const phone = "+5491112345678";
test.each([
  [{ phone }, "phone", phone],
  [{ phone, channel: "phone" }, "phone", phone],
  [{ phone, guest: reservation.guest }, "phone", phone],
  [{ phone, guest: reservation.guest, channel: "guest" }, "guest", reservation.guest],
] as const)("routes the confirmation for %j", async (contact, channel, to) => {
  const body = { reservationId: reservation.reservationId, ...contact };
  await post(serverUrl + "/bookings", body, 201);
  await deliveredOnce(to);
  const response = await fetch(serverUrl + "/" + (await booking()).confirmationCode);
  expect(await response.json()).toMatchObject({ ...body, channel });
});

test("pending retries use the fallback contact after a PATCH", async () => {
  await post(phoneUrl + "/control", { mode: "offline" }, 204);
  await post(serverUrl + "/bookings", { ...reservation, phone }, 201);
  const response = await fetch(serverUrl + "/bookings/" + reservation.reservationId, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ phone: "" }),
  });
  expect(response.status).toBe(200);
  expect(await booking()).not.toHaveProperty("phone");
  await post(phoneUrl + "/control", { mode: "online" }, 204);
  await deliveredOnce();
});

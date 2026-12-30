import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, test, vi } from "vitest";
import { buildApp } from "../src/server/app.js";
import { openStore } from "../src/server/store.js";
import { writeAtomic } from "../src/shared/atomic-file.js";

const payload = { reservationId: "R123", guest: "ana@example.com" };
const code = "A2B34";
let app: ReturnType<typeof buildApp>;
let store: Awaited<ReturnType<typeof openStore>>;
const write = vi.fn(writeAtomic);

/** Use an isolated file and a fixed code to exercise collisions deterministically. */
beforeEach(async () => {
  const dir = await mkdtemp(join(tmpdir(), "api-"));
  write.mockReset();
  store = await openStore(join(dir, "bookings.json"), () => code, write);
  app = buildApp(store);
  return async () => {
    await app.close();
    await rm(dir, { recursive: true });
  };
});

/** Submit a booking through Fastify's validation and routing pipeline. */
function post(body: object) {
  return app.inject({ method: "POST", url: "/bookings", payload: body });
}

test("creation, replay and conflict expose only the reservation ID", async () => {
  const created = await post(payload);
  const replay = await post(payload);
  const conflict = await post({ ...payload, guest: "bob@example.com" });
  expect([created.statusCode, replay.statusCode, conflict.statusCode]).toEqual([201, 200, 409]);
  expect(write).toHaveBeenCalledTimes(1);
  const [booking] = store.pending();
  for (const response of [created, replay, conflict]) {
    expect(response.json()).toEqual({ reservationId: payload.reservationId });
    const headers = JSON.stringify(response.headers);
    expect(headers).not.toContain(code);
    expect(headers).not.toContain(booking.delivery.id);
  }
});

test.each([
  { reservationId: "R1", phone: "123456", channel: "guest" },
  { ...payload, version: 99 }, { ...payload, channel: "sms" }, { ...payload, channel: "phone" },
  { ...payload, phone: 123 }, { ...payload, phone: "abc" }, { ...payload, phone: "" },
  {}, { guest: payload.guest }, { reservationId: "R1" },
  { ...payload, guest: "invalid" }, { ...payload, guest: 123 },
  { ...payload, reservationId: 123 }, { ...payload, reservationId: "" },
  { ...payload, reservationId: "   " }, { ...payload, reservationId: "x".repeat(101) },
])("rejects invalid input %j without writing", async body => {
  expect((await post(body)).statusCode).toBe(400);
  expect(write).not.toHaveBeenCalled();
});

test("accepts a 100-character reservation ID", async () => {
  expect((await post({ ...payload, reservationId: "x".repeat(100) })).statusCode).toBe(201);
});

test("GET accepts lowercase and returns only public booking fields", async () => {
  await post(payload);
  const response = await app.inject("/a2b34");
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({
    ...payload, confirmationCode: code, createdAt: store.pending()[0].createdAt,
  });
  expect((await app.inject("/A2B3")).statusCode).toBe(400);
  expect((await app.inject("/A2B3-")).statusCode).toBe(400);
  expect((await app.inject("/XXXXX")).statusCode).toBe(404);
});

test("a failed write returns 503 and a retry creates the booking", async () => {
  write.mockRejectedValueOnce(new Error("Disk full"));
  expect((await post(payload)).statusCode).toBe(503);
  expect((await app.inject("/" + code)).statusCode).toBe(404);
  expect((await post(payload)).statusCode).toBe(201);
});

test("code exhaustion returns 503 without another write", async () => {
  await post(payload);
  expect((await post({ ...payload, reservationId: "R2" })).statusCode).toBe(503);
  expect(write).toHaveBeenCalledTimes(1);
});

test("GET reads committed state while POST waits for disk", async () => {
  /** Query the API before allowing the write to reach disk. */
  write.mockImplementationOnce(async (path, contents) => {
    expect((await app.inject("/" + code)).statusCode).toBe(404);
    await writeAtomic(path, contents);
  });
  expect((await post(payload)).statusCode).toBe(201);
  expect(write).toHaveBeenCalledTimes(1);
  expect((await app.inject("/" + code)).statusCode).toBe(200);
});

test("ACK persists once and unknown delivery IDs return 404", async () => {
  await post(payload);
  const id = store.pending()[0].delivery.id;
  const ack = { method: "POST", url: `/deliveries/${id}/ack` } as const;
  expect((await app.inject({ method: "POST", url: "/deliveries/unknown/ack" })).statusCode).toBe(404);
  expect((await app.inject(ack)).statusCode).toBe(204);
  expect(store.byDelivery(id)?.delivery.status).toBe("ACKED");
  expect((await app.inject(ack)).statusCode).toBe(204);
  expect(write).toHaveBeenCalledTimes(2);
});

test("failed ACK persistence leaves the delivery pending for retry", async () => {
  await post(payload);
  const id = store.pending()[0].delivery.id;
  const ack = { method: "POST", url: `/deliveries/${id}/ack` } as const;
  write.mockRejectedValueOnce(new Error("Disk full"));
  expect((await app.inject(ack)).statusCode).toBe(503);
  expect(store.byDelivery(id)?.delivery.status).toBe("PENDING");
  expect((await app.inject(ack)).statusCode).toBe(204);
});

/** Read the server snapshot through the public metrics route. */
async function metrics() {
  const response = await app.inject("/metrics");
  expect(response.statusCode).toBe(200);
  return response.json();
}

test("metrics distinguish missing samples, failed writes and committed bookings", async () => {
  expect(await metrics()).toEqual({
    totalBookings: 0, confirmed: 0, pending: 0, confirmedPercent: 0, pendingPercent: 0,
    queuedMutations: 0, averageCommitMs: null, postLatencyP95Ms: null, deliveryRetries: 0,
  });
  write.mockRejectedValueOnce(new Error("Disk full"));
  await post(payload);
  expect(await metrics()).toMatchObject({ totalBookings: 0, averageCommitMs: null });
  expect((await metrics()).postLatencyP95Ms).toBeGreaterThan(0);
  await post(payload);
  const first = await metrics();
  expect(first.averageCommitMs).toBeGreaterThan(0);
  expect(first).toMatchObject({ totalBookings: 1, pending: 1, pendingPercent: 100 });
  await post(payload);
  expect((await metrics()).averageCommitMs).toBe(first.averageCommitMs);
  await store.acknowledge(store.pending()[0].delivery.id);
  expect(await metrics()).toMatchObject({ confirmed: 1, confirmedPercent: 100, pending: 0 });
});

test("metrics exclude the active write and its uncommitted candidate", async () => {
  let snapshot;
  write.mockImplementationOnce(async (file, contents) => {
    snapshot = await metrics();
    await writeAtomic(file, contents);
  });
  await Promise.all([store.create("R1", payload.guest), store.create("R1", payload.guest)]);
  expect(snapshot).toMatchObject({ queuedMutations: 1, totalBookings: 0 });
  expect(await metrics()).toMatchObject({ queuedMutations: 0, totalBookings: 1 });
});

test("only probes are available during recovery and activation enables bookings", async () => {
  const starting = buildApp();
  try {
    expect((await starting.inject("/health")).statusCode).toBe(200);
    expect((await starting.inject("/ready")).statusCode).toBe(503);
    expect((await starting.inject("/A2B34")).statusCode).toBe(503);
    const request = { method: "POST", url: "/bookings", payload } as const;
    expect((await starting.inject(request)).statusCode).toBe(503);
    expect(write).not.toHaveBeenCalled();
    starting.activate(store, { retries: 0 });
    expect((await starting.inject("/ready")).statusCode).toBe(200);
    expect((await starting.inject(request)).statusCode).toBe(201);
  } finally {
    await starting.close();
  }
});

test("compares the phone and effective channel on retries", async () => {
  const body = { ...payload, phone: "+5491112345678" };
  expect((await post(body)).statusCode).toBe(201);
  expect((await post({ ...body, channel: "phone" })).statusCode).toBe(200);
  expect((await post({ ...body, channel: "guest" })).statusCode).toBe(409);
  expect((await post({ ...body, phone: "123456" })).statusCode).toBe(409);
  expect(write).toHaveBeenCalledTimes(1);
});

function patch(changes: object) {
  return app.inject({ method: "PATCH", url: "/bookings/R123", payload: changes });
}

const phone = "+5491112345678";

test.each([
  [{ phone }, { phone: "" }],
  [{ guest: payload.guest }, { guest: "" }],
  [{ guest: payload.guest, phone }, { guest: "", phone: "" }],
])("cannot remove the last contact from %j", async (contact, changes) => {
  await post({ reservationId: payload.reservationId, ...contact });
  const response = await patch(changes);
  expect(response.statusCode).toBe(400);
  expect(response.json().error).toContain("Keep at least one of guest or phone");
  expect(write).toHaveBeenCalledTimes(1);
  expect(store.pending()[0]).toMatchObject(contact);
});

test("reports automatic channel changes and preserves the pending delivery", async () => {
  await post({ ...payload, phone });
  const original = store.pending()[0];
  const response = await patch({ phone: "" });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({
    reservationId: payload.reservationId, channel: "guest",
    channelChange: { from: "phone", to: "guest", reason: "contact_removed" },
  });
  expect(store.pending()[0]).toEqual({ ...original, version: 2, phone: undefined, channel: undefined });
  expect((await patch({ phone })).json().channelChange).toEqual({
    from: "guest", to: "phone", reason: "phone_added",
  });
  await patch({ channel: "guest" });
  expect((await patch({ guest: "" })).json().channelChange).toEqual({
    from: "guest", to: "phone", reason: "contact_removed",
  });
});

test("merges a contact replacement and validates explicit channel against stored data", async () => {
  expect((await patch({ phone })).statusCode).toBe(404);
  await post(payload);
  expect((await patch({ phone, guest: "" })).statusCode).toBe(200);
  expect((await patch({ guest: payload.guest, channel: "guest" })).statusCode).toBe(200);
  expect((await patch({ channel: "phone" })).json()).toEqual({ reservationId: "R123", channel: "phone" });
  expect(store.pending()[0]).toMatchObject({ ...payload, phone, channel: "phone" });
});

test.each([{}, { version: 7 }, { guest: "bad" }, { phone: "abc" }, { phone: null }, { channel: "sms" },
  { channel: "phone" }, { channel: "guest", guest: "", phone }, { reservationId: "R2" },
])("rejects invalid patch %j before writing", async changes => {
  await post(payload);
  expect((await patch(changes)).statusCode).toBe(400);
  expect(write).toHaveBeenCalledTimes(1);
});

test("failed contact writes leave the original booking visible", async () => {
  await post(payload);
  write.mockRejectedValueOnce(new Error("Disk full"));
  expect((await patch({ phone })).statusCode).toBe(503);
  expect(store.pending()[0].phone).toBeUndefined();
});

test("unchanged contacts keep their version and an explicit email preference survives adding a phone", async () => {
  await post(payload);
  expect((await patch({ guest: payload.guest })).statusCode).toBe(200);
  expect(write).toHaveBeenCalledTimes(1);
  await patch({ channel: "guest" });
  expect(store.pending()[0].version).toBe(1);
  expect((await patch({ phone })).json()).toEqual({ reservationId: "R123", channel: "guest" });
  await patch({ phone, channel: "guest" });
  expect(store.pending()[0].version).toBe(2);
});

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

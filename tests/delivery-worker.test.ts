import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, test, vi } from "vitest";
import { config } from "../src/server/config.js";
import { createWorker, sendWebhook } from "../src/server/delivery-worker.js";
import { openStore, type Booking } from "../src/server/store.js";

const guest = "ana@example.com";
let path: string;
let store: Awaited<ReturnType<typeof openStore>>;
let time: number;
const send = vi.fn<(booking: Booking) => Promise<void>>();
const options = { now: () => time, random: () => 0.5, send };

/** Reset the clock, sender and on-disk state for every test. */
beforeEach(async () => {
  time = 0;
  send.mockReset().mockResolvedValue(undefined);
  const dir = await mkdtemp(join(tmpdir(), "worker-"));
  path = join(dir, "bookings.json");
  store = await openStore(path);
  return () => {
    vi.unstubAllGlobals();
    return rm(dir, { recursive: true });
  };
});

test("202 without ACK retries with exponential backoff capped at 60 seconds", async () => {
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 202 }));
  vi.stubGlobal("fetch", fetchMock);
  const worker = createWorker(store, { ...options, send: sendWebhook });
  await store.create("R1", guest);
  await worker.tick();
  const booking = store.pending()[0];
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe(config.webhookUrl);
  expect(init?.method).toBe("POST");
  expect(init?.signal).toBeInstanceOf(AbortSignal);
  expect(JSON.parse(String(init?.body))).toEqual({
    deliveryId: booking.delivery.id,
    to: guest,
    confirmation: { reservationId: "R1", confirmationCode: booking.confirmationCode },
  });
  let calls = 1;
  for (const seconds of [1, 2, 4, 8, 16, 32, 60, 60]) {
    time += seconds * 1000 - 1;
    await worker.tick();
    expect(fetchMock).toHaveBeenCalledTimes(calls);
    time++;
    await worker.tick();
    expect(fetchMock).toHaveBeenCalledTimes(++calls);
  }
});

test("an ACK cancels a scheduled retry", async () => {
  const worker = createWorker(store, options);
  await store.create("R1", guest);
  await worker.tick();
  await store.acknowledge(store.pending()[0].delivery.id);
  time = 60000;
  await worker.tick();
  expect(send).toHaveBeenCalledTimes(1);
});

test("an ACK during a send remains terminal", async () => {
  const worker = createWorker(store, options);
  await store.create("R1", guest);
  const id = store.pending()[0].delivery.id;
  send.mockImplementationOnce(async () => { await store.acknowledge(id); });
  await worker.tick();
  time = 60000;
  await worker.tick();
  expect(store.byDelivery(id)?.delivery.status).toBe("ACKED");
  expect(send).toHaveBeenCalledTimes(1);
});

test("restart staggers pending bookings and forgets previous backoff", async () => {
  const worker = createWorker(store, options);
  await store.create("R1", guest);
  await store.create("R2", guest);
  await worker.tick();
  await store.acknowledge(store.pending()[0].delivery.id);
  send.mockClear();
  const restarted = createWorker(await openStore(path), options);
  time = 499;
  await restarted.tick();
  expect(send).not.toHaveBeenCalled();
  time++;
  await restarted.tick();
  expect(send).toHaveBeenCalledExactlyOnceWith(store.pending()[0]);
});

test("overlapping ticks respect both concurrency limits and isolate failures", async () => {
  const settings = { ...config, concurrency: 2 };
  const worker = createWorker(store, { ...options, settings });
  for (const id of ["R1", "R2", "R3"]) await store.create(id, guest);
  let finish!: () => void;
  send.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
  send.mockRejectedValueOnce(new Error("Offline"));
  const running = worker.tick();
  const overlapping = worker.tick();
  expect(send).toHaveBeenCalledTimes(2);
  await overlapping;
  await worker.tick();
  expect(send.mock.calls.map(([b]) => b.reservationId)).toEqual(["R1", "R2", "R3"]);
  finish();
  await running;
  time = 1000;
  await worker.tick();
  expect(send).toHaveBeenCalledTimes(5);
});

test.each([[0, 800, 48000], [1, 1200, 60000]])(
  "jitter at random value %s respects the retry ceiling",
  async (random, firstDelay, cappedDelay) => {
    const worker = createWorker(store, { ...options, random: () => random });
    await store.create("R1", guest);
    await worker.tick();
    time = firstDelay - 1;
    await worker.tick();
    expect(send).toHaveBeenCalledTimes(1);
    time++;
    await worker.tick();
    expect(send).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 5; i++) {
      time += 60000;
      await worker.tick();
    }
    time += cappedDelay - 1;
    await worker.tick();
    expect(send).toHaveBeenCalledTimes(7);
    time++;
    await worker.tick();
    expect(send).toHaveBeenCalledTimes(8);
  },
);

test("a stale batch sends the latest contact and skips newly acknowledged deliveries", async () => {
  const worker = createWorker(store, options);
  await store.create("R1", guest);
  await store.create("R2", guest);
  const batch = store.pending();
  await store.updateContact("R1", { phone: "123456", channel: "phone" });
  await store.acknowledge(batch[1].delivery.id);
  vi.spyOn(store, "pending").mockReturnValueOnce(batch);
  await worker.tick();
  expect(send).toHaveBeenCalledExactlyOnceWith({
    ...batch[0], version: 2, phone: "123456", channel: "phone",
  });
});

test("a contact change during an in-flight attempt keeps one retry loop and redirects its retry", async () => {
  const worker = createWorker(store, options);
  await store.create("R1", guest);
  const [original] = store.pending();
  let finish!: () => void;
  send.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
  const running = worker.tick();
  await store.updateContact("R1", { phone: "123456" });
  await worker.tick();
  expect(send).toHaveBeenCalledExactlyOnceWith(original);
  finish();
  await running;
  time = 60000;
  await Promise.all([worker.tick(), worker.tick()]);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1][0]).toMatchObject({
    version: 2, phone: "123456", delivery: original.delivery,
  });
});

test("a late ACK for the original recipient stops delivery after a contact change", async () => {
  const worker = createWorker(store, options);
  await store.create("R1", guest);
  await worker.tick();
  const [original] = send.mock.calls[0];
  await store.updateContact("R1", { guest: "", phone: "123456" });
  expect(await store.acknowledge(original.delivery.id)).toBe(true);
  time = 60000;
  await worker.tick();
  expect(send).toHaveBeenCalledTimes(1);
  const restored = await openStore(path);
  expect(restored.pending()).toEqual([]);
  expect(restored.byDelivery(original.delivery.id)).toMatchObject({
    version: 2, phone: "123456", delivery: { status: "ACKED" },
  });
});

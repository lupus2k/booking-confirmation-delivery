import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, test, vi } from "vitest";
import { openStore, type Booking } from "../src/server/store.js";
import { writeAtomic } from "../src/shared/atomic-file.js";

const guest = "ana@example.com";
let path: string;

/** Give each test a temporary directory and remove it after the test. */
beforeEach(async () => {
  const dir = await mkdtemp(join(tmpdir(), "bookings-"));
  path = join(dir, "bookings.json");
  return () => rm(dir, { recursive: true });
});

/** Read persisted bookings independently of the in-memory indexes. */
async function onDisk(): Promise<Booking[]> {
  return JSON.parse(await readFile(path, "utf8")).bookings;
}

test("200 concurrent reservations persist with unique codes", async () => {
  const store = await openStore(path);
  const ids = Array.from({ length: 200 }, (_, i) => "R" + i);
  await Promise.all(ids.map(id => store.create(id, guest)));
  const bookings = await onDisk();
  expect(bookings).toHaveLength(200);
  expect(new Set(bookings.map(b => b.reservationId))).toEqual(new Set(ids));
  const codes = bookings.map(b => b.confirmationCode);
  expect(new Set(codes).size).toBe(200);
  for (const code of codes) expect(code).toMatch(/^[A-Z0-9]{5}$/);
});

test("50 concurrent requests for one reservation create a single booking", async () => {
  const store = await openStore(path);
  const results = await Promise.all(Array.from({ length: 50 }, () => store.create("R1", guest)));
  expect(results.filter(result => result === "created")).toHaveLength(1);
  expect(await onDisk()).toHaveLength(1);
});

test("collisions trigger regeneration up to ten attempts", async () => {
  const next = vi.fn(() => "BBBBB").mockReturnValueOnce("AAAAA").mockReturnValueOnce("AAAAA");
  const store = await openStore(path, next);
  await store.create("R1", guest);
  await store.create("R2", guest);
  expect(store.byCode("BBBBB")?.reservationId).toBe("R2");
  expect(next).toHaveBeenCalledTimes(3);
  next.mockClear();
  await expect(store.create("R3", guest)).rejects.toThrow("No confirmation code");
  expect(next).toHaveBeenCalledTimes(10);
  expect(await onDisk()).toHaveLength(2);
});

test("a failed candidate stays invisible and the queue recovers", async () => {
  const write = vi.fn(writeAtomic).mockImplementationOnce(async () => {
    expect(store.byCode("ABCDE")).toBeUndefined();
    expect(store.pending()).toEqual([]);
    throw new Error("Disk full");
  });
  const store = await openStore(path, () => "ABCDE", write);
  await expect(store.create("R1", guest)).rejects.toThrow("Disk full");
  expect(store.byCode("ABCDE")).toBeUndefined();
  expect(store.pending()).toEqual([]);
  expect(await store.create("R1", guest)).toBe("created");
  expect(await onDisk()).toEqual(store.pending());
});

test("reload restores all indexes and delivery states", async () => {
  const store = await openStore(path);
  await store.create("R1", guest);
  await store.create("R2", guest);
  const [first, second] = store.pending();
  await store.acknowledge(first.delivery.id);
  const restored = await openStore(path);
  expect(restored.pending()).toEqual([second]);
  expect(restored.byCode(first.confirmationCode)).toEqual(store.byCode(first.confirmationCode));
  expect(restored.byDelivery(first.delivery.id)?.delivery.status).toBe("ACKED");
  expect(await restored.create("R1", guest)).toBe("existing");
});

test.each(["{", '{"version":2,"bookings":[]}', '{"version":1,"bookings":[{}]}'])(
  "refuses to overwrite invalid data %s", async contents => {
    await writeFile(path, contents);
    await expect(openStore(path)).rejects.toThrow();
    expect(await readFile(path, "utf8")).toBe(contents);
  }
);

test("reopening the store restores delivery totals but resets commit timing", async () => {
  const store = await openStore(path);
  await store.create("R1", guest);
  await store.create("R2", guest);
  await store.acknowledge(store.pending()[0].delivery.id);
  const restored = await openStore(path);
  expect(restored.metrics()).toEqual({
    totalBookings: 2, confirmed: 1, pending: 1, pendingPercent: 50, confirmedPercent: 50,
    queuedMutations: 0, averageCommitMs: null,
  });
});

test("new booking codes cannot collide with the readiness route", async () => {
  const next = vi.fn(() => "ABCDE").mockReturnValueOnce("READY");
  const store = await openStore(path, next);
  await store.create("R1", guest);
  expect(store.byCode("ABCDE")?.reservationId).toBe("R1");
});

test("shutdown drains active and queued mutations even after a failed write", async () => {
  const write = vi.fn(writeAtomic).mockRejectedValueOnce(new Error("Disk full"));
  const store = await openStore(path, undefined, write);
  const first = store.create("R1", guest).catch(() => "failed");
  const second = store.create("R2", guest);
  const third = store.create("R3", guest);
  await store.drain();
  expect((await onDisk()).map(b => b.reservationId)).toEqual(["R2", "R3"]);
  expect(await Promise.all([first, second, third])).toEqual(["failed", "created", "created"]);
});

test("only successful patches advance the persisted booking version", async () => {
  const store = await openStore(path);
  await store.create("R1", guest);
  const [first] = await onDisk();
  expect(first.version).toBe(1);
  await store.create("R1", guest);
  await store.updateContact("R1", { guest: "" });
  expect(store.byCode(first.confirmationCode)?.version).toBe(1);
  await Promise.all([
    store.updateContact("R1", { phone: "123456" }),
    store.updateContact("R1", { channel: "guest" }),
  ]);
  await store.acknowledge(first.delivery.id);
  const restored = await openStore(path);
  expect(restored.byDelivery(first.delivery.id)).toMatchObject({ version: 3, channel: "guest" });
});

test("legacy bookings start at version 1 independently of the snapshot version", async () => {
  const store = await openStore(path);
  await store.create("R1", guest);
  const [{ version, ...legacy }] = await onDisk();
  await writeFile(path, JSON.stringify({ version: 1, bookings: [legacy] }));
  const restored = await openStore(path);
  expect(restored.pending()[0].version).toBe(1);
  await restored.updateContact("R1", { guest });
  expect(restored.pending()[0].version).toBe(1);
  await restored.updateContact("R1", { phone: "123456" });
  expect((await onDisk())[0].version).toBe(2);
});

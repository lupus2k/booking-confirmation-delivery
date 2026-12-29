import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, test, vi } from "vitest";
import { buildApp } from "../src/server/app.js";
import { createWorker } from "../src/server/delivery-worker.js";
import { openStore, type Booking } from "../src/server/store.js";
import { buildPhone } from "../src/phone/app.js";
import { openInbox } from "../src/phone/inbox.js";
import { writeAtomic } from "../src/shared/atomic-file.js";

const message = {
  deliveryId: "delivery-1",
  to: "ana@example.com",
  confirmation: { confirmationCode: "A2B34", reservationId: "R123" },
};
const ack = vi.fn<(id: string) => Promise<void>>();
const random = vi.fn<() => number>();
const delay = vi.fn<(ms: number) => Promise<void>>();
const write = vi.fn(writeAtomic);
let phone: ReturnType<typeof buildPhone>;
let path: string;

/** Isolate each phone and its persisted inbox. */
beforeEach(async () => {
  const dir = await mkdtemp(join(tmpdir(), "phone-"));
  path = join(dir, "inbox.json");
  ack.mockReset().mockResolvedValue(undefined);
  random.mockReset().mockReturnValue(0.5);
  delay.mockReset().mockResolvedValue(undefined);
  write.mockReset();
  phone = buildPhone(await openInbox(path, write), ack, { random, delay });
  return async () => {
    await phone.close();
    await rm(dir, { recursive: true });
  };
});

/** Deliver the same confirmation and return the webhook status. */
async function deliver() {
  return (await phone.inject({ method: "POST", url: "/webhook", payload: message })).statusCode;
}

/** Read the inbox through the guest-facing endpoint. */
async function inbox() {
  return (await phone.inject("/inbox")).json();
}

/** Select a phone mode for subsequent deliveries. */
async function control(mode: string, options = {}, expected = 204) {
  const payload = { mode, ...options };
  const response = await phone.inject({ method: "POST", url: "/control", payload });
  expect(response.statusCode).toBe(expected);
}

test("a lost ACK is sent again only on redelivery", async () => {
  ack.mockRejectedValueOnce(new Error("Offline"));
  expect(await deliver()).toBe(202);
  expect(ack).toHaveBeenCalledExactlyOnceWith(message.deliveryId);
  expect(await deliver()).toBe(202);
  expect(ack.mock.calls).toEqual([[message.deliveryId], [message.deliveryId]]);
  expect(await inbox()).toEqual([message]);
  expect(write).toHaveBeenCalledTimes(1);
});

test("simultaneous duplicates produce one write and two ACKs", async () => {
  expect(await Promise.all([deliver(), deliver()])).toEqual([202, 202]);
  expect(await inbox()).toEqual([message]);
  expect(write).toHaveBeenCalledTimes(1);
  expect(ack).toHaveBeenCalledTimes(2);
});

test("a restarted phone remembers the delivery and acknowledges it again", async () => {
  expect(await deliver()).toBe(202);
  await phone.close();
  phone = buildPhone(await openInbox(path, write), ack, { random, delay });
  expect(await inbox()).toEqual([message]);
  expect(await deliver()).toBe(202);
  expect(await inbox()).toEqual([message]);
  expect(write).toHaveBeenCalledTimes(1);
  expect(ack).toHaveBeenCalledTimes(2);
});

test("a failed write neither displays nor acknowledges the message", async () => {
  write.mockRejectedValueOnce(new Error("Disk full"));
  expect(await deliver()).toBe(503);
  expect(await inbox()).toEqual([]);
  expect(ack).not.toHaveBeenCalled();
  expect(await deliver()).toBe(202);
  expect(ack).toHaveBeenCalledTimes(1);
});

test("drop-ack stores the message and online acknowledges the duplicate", async () => {
  await control("drop-ack");
  expect(await deliver()).toBe(202);
  expect(await inbox()).toEqual([message]);
  expect(ack).not.toHaveBeenCalled();
  await control("online");
  expect(await deliver()).toBe(202);
  expect(write).toHaveBeenCalledTimes(1);
  expect(ack).toHaveBeenCalledTimes(1);
});

test("offline closes the connection without storing or acknowledging", async () => {
  const address = await phone.listen({ host: "127.0.0.1", port: 0 });
  await control("offline");
  await expect(fetch(address + "/webhook", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(message),
    signal: AbortSignal.timeout(2000),
  })).rejects.toThrow("fetch failed");
  expect(await inbox()).toEqual([]);
  expect(write).not.toHaveBeenCalled();
  expect(ack).not.toHaveBeenCalled();
});

test("three ACK endpoint failures trigger redelivery but only one inbox write", async () => {
  const persist = vi.fn(writeAtomic);
  const store = await openStore(path + ".bookings", () => "A2B34", persist);
  const server = buildApp(store);
  let time = 0;
  let ackResponse: Promise<number> | undefined;

  /** Route each phone ACK through the server endpoint and capture its response. */
  async function postAck(id: string) {
    const response = await server.inject({ method: "POST", url: `/deliveries/${id}/ack` });
    return response.statusCode;
  }

  /** Forward each worker attempt to the phone with the persisted delivery ID. */
  async function send(booking: Booking) {
    await phone.inject({
      method: "POST",
      url: "/webhook",
      payload: { ...message, deliveryId: booking.delivery.id },
    });
  }

  ack.mockImplementation(async id => {
    ackResponse = postAck(id);
    await ackResponse;
  });
  const worker = createWorker(store, { send, now: () => time, random: () => 0.5 });

  try {
    await store.create(message.confirmation.reservationId, message.to);
    const id = store.pending()[0].delivery.id;
    for (const status of [503, 503, 503, 204]) {
      if (status === 503) persist.mockRejectedValueOnce(new Error("Disk full"));
      ackResponse = undefined;
      await worker.tick();
      expect(await ackResponse).toBe(status);
      expect(store.byDelivery(id)?.delivery.status).toBe(status === 503 ? "PENDING" : "ACKED");
      expect(await inbox()).toEqual([{ ...message, deliveryId: id }]);
      time += 60000;
    }
    await worker.tick();
    expect((await phone.inject("/metrics")).json()).toEqual({ duplicatesPrevented: 3 });
    expect(ack).toHaveBeenCalledTimes(4);
    expect(write).toHaveBeenCalledTimes(1);
  } finally {
    await server.close();
  }
});

test("latency, probabilistic loss and duplicate ACKs work together", async () => {
  await control("online", { latencyMs: 500, ackLossProbability: 0.3, duplicateAck: true });
  random.mockReturnValueOnce(0.29).mockReturnValueOnce(0.3);
  expect(await deliver()).toBe(202);
  expect(delay).toHaveBeenCalledExactlyOnceWith(500);
  expect(delay.mock.invocationCallOrder[0]).toBeLessThan(write.mock.invocationCallOrder[0]);
  expect(ack).not.toHaveBeenCalled();
  expect(await deliver()).toBe(202);
  expect(delay).toHaveBeenCalledTimes(2);
  expect(ack.mock.calls).toEqual([[message.deliveryId], [message.deliveryId]]);
  expect(await inbox()).toEqual([message]);
  expect(write).toHaveBeenCalledTimes(1);
});

test("online alone clears all faults and restores one ACK per receipt", async () => {
  await control("online", { latencyMs: 100, ackLossProbability: 1, duplicateAck: true });
  await deliver();
  expect(ack).not.toHaveBeenCalled();
  await control("online");
  await deliver();
  expect(ack).toHaveBeenCalledTimes(1);
  expect(delay).toHaveBeenCalledTimes(1);
});

test("invalid settings leave the previous controls unchanged", async () => {
  await control("drop-ack");
  for (const options of [
    { ackLossProbability: -0.1 }, { ackLossProbability: 1.01 }, { ackLossProbability: "0.5" },
    { latencyMs: -1 }, { latencyMs: 1.5 }, { duplicateAck: "false" }, { unknown: true },
  ]) {
    await control("online", options, 400);
  }
  await deliver();
  expect(ack).not.toHaveBeenCalled();
});

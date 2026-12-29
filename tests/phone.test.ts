import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, test, vi } from "vitest";
import { buildPhone } from "../src/phone/app.js";
import { openInbox } from "../src/phone/inbox.js";
import { writeAtomic } from "../src/shared/atomic-file.js";

const message = {
  deliveryId: "delivery-1",
  to: "ana@example.com",
  confirmation: { confirmationCode: "A2B34", reservationId: "R123" },
};
const ack = vi.fn<(id: string) => Promise<void>>();
const write = vi.fn(writeAtomic);
let phone: ReturnType<typeof buildPhone>;
let path: string;

/** Isolate each phone and its persisted inbox. */
beforeEach(async () => {
  const dir = await mkdtemp(join(tmpdir(), "phone-"));
  path = join(dir, "inbox.json");
  ack.mockReset().mockResolvedValue(undefined);
  write.mockReset();
  phone = buildPhone(await openInbox(path, write), ack);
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
async function control(mode: string) {
  const response = await phone.inject({ method: "POST", url: "/control", payload: { mode } });
  expect(response.statusCode).toBe(204);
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
  phone = buildPhone(await openInbox(path, write), ack);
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

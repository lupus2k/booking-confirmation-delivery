import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Booking } from "../src/server/store.js";
import type { Message } from "../src/phone/inbox.js";
import { launch } from "./processes.js";

const pair = await launch();
const { serverUrl, phoneUrl, dir } = pair;
const guest = "ana@example.com";

/** Wait for an observable result and fail with the last error on timeout. */
async function waitFor(check: () => Promise<void>) {
  const deadline = Date.now() + 5000;
  while (true) {
    try {
      await check();
      return;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await sleep(30);
    }
  }
}

/** Submit a command and verify the HTTP response. */
async function post(url: string, body: object, status: number) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(2000),
  });
  assert.equal(response.status, status, await response.text());
}

/** Set the simulated phone's behavior for the next delivery attempts. */
async function mode(value: string) {
  await post(phoneUrl + "/control", { mode: value }, 204);
  console.log("  Phone mode:", value);
}

/** Look up the persisted booking without exposing delivery IDs through the API. */
async function saved(id: string) {
  const { bookings }: { bookings: Booking[] } = JSON.parse(
    await readFile(join(dir, "bookings.json"), "utf8"),
  );
  const booking = bookings.find(b => b.reservationId === id);
  assert.ok(booking, "Missing booking " + id);
  return booking;
}

/** Count only messages for this scenario, keeping earlier bookings in the inbox. */
async function messages(id: string) {
  const response = await fetch(phoneUrl + "/inbox", { signal: AbortSignal.timeout(1000) });
  assert.equal(response.status, 200);
  const inbox: Message[] = await response.json();
  return inbox.filter(m => m.confirmation.reservationId === id);
}

/** Create a reservation and keep its original delivery ID for later checks. */
async function create(id: string) {
  await post(serverUrl + "/bookings", { reservationId: id, guest }, 201);
  console.log("  Reservation", id, "created (201)");
  return saved(id);
}

/** Check both sides of an unacknowledged delivery. */
async function pending(id: string, count: number) {
  assert.equal((await saved(id)).delivery.status, "PENDING");
  assert.equal((await messages(id)).length, count);
  console.log("  PENDING | inbox entries:", count);
}

/** Require a durable ACK and one matching message for the original delivery. */
async function confirmed(booking: Booking) {
  const { reservationId, confirmationCode, delivery } = booking;
  await waitFor(async () => {
    const current = await saved(reservationId);
    assert.equal(current.delivery.status, "ACKED");
    assert.equal(current.delivery.id, delivery.id);
  });
  assert.deepEqual(await messages(reservationId), [{
    deliveryId: delivery.id, to: guest, confirmation: { reservationId, confirmationCode },
  }]);
  console.log("  ACKED | inbox entries: 1 | code:", confirmationCode);
}

try {
  console.log("Starting local server and phone...");
  await waitFor(async () => {
    const response = await fetch(serverUrl + "/ready", { signal: AbortSignal.timeout(1000) });
    assert.equal(response.status, 200);
    assert.deepEqual(await messages("R1"), []);
  });

  console.log("\n1. Normal delivery");
  await confirmed(await create("R1"));

  console.log("\n2. Offline phone");
  await mode("offline");
  const offline = await create("R2");
  console.log("  Waiting through the retry interval while disconnected...");
  await sleep(3 * pair.retryMs);
  await pending("R2", 0);
  await mode("online");
  await confirmed(offline);

  console.log("\n3. Lost ACK");
  await mode("drop-ack");
  const lost = await create("R3");
  await waitFor(async () => assert.equal((await messages("R3")).length, 1));
  await pending("R3", 1);
  await mode("online");
  console.log("  Waiting for redelivery and a new ACK...");
  await confirmed(lost);

  console.log("\n4. Server crash with a pending delivery");
  await mode("offline");
  const interrupted = await create("R4");
  await pending("R4", 0);
  await pair.restartServer();
  console.log("  Killed the server and started a new process using the same file.");
  await mode("online");
  await confirmed(interrupted);
  console.log("\nAll four scenarios passed.");
} finally {
  await pair.close();
}

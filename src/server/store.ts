import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { writeAtomic } from "../shared/atomic-file.js";
import { SerialQueue } from "../shared/serial-queue.js";
import { generateCode } from "./code-generator.js";

export type Booking = Readonly<{
  reservationId: string;
  guest: string;
  confirmationCode: string;
  createdAt: string;
  delivery: Readonly<{
    id: string;
    status: "PENDING" | "ACKED";
    acknowledgedAt: string | null;
  }>;
}>;

/** Read a version 1 snapshot. Only a missing file starts an empty store. */
async function load(path: string): Promise<Booking[]> {
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const data = JSON.parse(contents);
  if (data?.version !== 1 || !Array.isArray(data.bookings)) {
    throw new Error("Invalid or unsupported booking file");
  }
  return data.bookings;
}

/** Check required fields and whether the ACK timestamp matches the delivery status. */
function validBooking(b: Booking) {
  const d = b?.delivery;
  return typeof b?.reservationId === "string" && b.reservationId.length > 0 &&
    typeof b.guest === "string" && b.guest.length > 0 &&
    typeof b.confirmationCode === "string" && /^[A-Z0-9]{5}$/.test(b.confirmationCode) &&
    typeof b.createdAt === "string" && Number.isFinite(Date.parse(b.createdAt)) &&
    typeof d?.id === "string" && d.id.length > 0 &&
    ((d.status === "PENDING" && d.acknowledgedAt === null) ||
     (d.status === "ACKED" && typeof d.acknowledgedAt === "string" &&
      Number.isFinite(Date.parse(d.acknowledgedAt))));
}

/** Rebuild the three indexes from disk. Reject invalid records and duplicate keys. */
export async function openStore(path: string, nextCode = generateCode, write = writeAtomic) {
  let commits = 0;
  let commitMs = 0;
  const queue = new SerialQueue();
  const reservations = new Map<string, Booking>();
  const codes = new Map<string, Booking>();
  const deliveries = new Map<string, Booking>();

  /** Publish a persisted booking to all three indexes together. */
  function index(booking: Booking) {
    reservations.set(booking.reservationId, booking);
    codes.set(booking.confirmationCode, booking);
    deliveries.set(booking.delivery.id, booking);
  }

  for (const booking of await load(path)) {
    if (!validBooking(booking) || reservations.has(booking.reservationId) ||
        codes.has(booking.confirmationCode) || deliveries.has(booking.delivery.id)) {
      throw new Error("Invalid or duplicate booking");
    }
    index(booking);
  }

  /** Write a private snapshot before making the candidate visible to readers. */
  async function commit(candidate: Booking) {
    const start = performance.now();
    const snapshot = new Map(reservations);
    snapshot.set(candidate.reservationId, candidate);
    await write(path, JSON.stringify({ version: 1, bookings: [...snapshot.values()] }));
    index(candidate);
    commits++;
    commitMs += performance.now() - start;
  }

  /** Try up to ten codes against committed bookings while holding the queue. */
  function availableCode() {
    for (let attempt = 0; attempt < 10; attempt++) {
      const code = nextCode();
      if (code !== "READY" && !codes.has(code)) return code;
    }
    throw new Error("No confirmation code available");
  }

  /** Persist a new booking and pending delivery together. For repeated IDs, compare guests without writing. */
  function create(reservationId: string, guest: string) {
    return queue.run(async () => {
      const existing = reservations.get(reservationId);
      if (existing) return existing.guest === guest ? "existing" : "conflict";

      await commit({
        reservationId,
        guest,
        confirmationCode: availableCode(),
        createdAt: new Date().toISOString(),
        delivery: { id: randomUUID(), status: "PENDING", acknowledgedAt: null },
      });
      return "created";
    });
  }

  /** Persist the first ACK only. Return false for an unknown delivery. */
  function acknowledge(id: string) {
    return queue.run(async () => {
      const booking = deliveries.get(id);
      if (!booking) return false;
      if (booking.delivery.status === "ACKED") return true;

      await commit({
        ...booking,
        delivery: { id, status: "ACKED", acknowledgedAt: new Date().toISOString() },
      });
      return true;
    });
  }

  /** Derive delivery totals from committed records and timings from successful writes. */
  function metrics() {
    const totalBookings = reservations.size;
    let confirmed = 0;
    for (const booking of deliveries.values()) {
      if (booking.delivery.status === "ACKED") confirmed++;
    }
    const pending = totalBookings - confirmed;
    return {
      totalBookings, confirmed, pending,
      confirmedPercent: totalBookings ? 100 * confirmed / totalBookings : 0,
      pendingPercent: totalBookings ? 100 * pending / totalBookings : 0,
      queuedMutations: queue.waiting,
      averageCommitMs: commits ? commitMs / commits : null,
    };
  }

  return {
    /** Finish queued writes even if their HTTP clients have disconnected. */
    drain: () => queue.drain(),
    metrics,
    create,
    acknowledge,
    /** Look up a committed booking by its uppercase confirmation code. */
    byCode: (code: string) => codes.get(code),
    /** Read the latest committed booking for a delivery ID. */
    byDelivery: (id: string) => deliveries.get(id),
    /** List committed bookings still waiting for an ACK. */
    pending: () => [...deliveries.values()].filter(b => b.delivery.status === "PENDING"),
  };
}

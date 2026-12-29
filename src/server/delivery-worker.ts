import { config } from "./config.js";
import type { Booking, openStore } from "./store.js";

type Attempt = { attempts: number; nextAt: number; sending: boolean };

/** Send one bounded webhook. Only the separate ACK can confirm delivery. */
export async function sendWebhook(booking: Booking) {
  const { delivery, guest, confirmationCode, reservationId } = booking;
  const response = await fetch(config.webhookUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      deliveryId: delivery.id,
      to: guest,
      confirmation: { confirmationCode, reservationId },
    }),
    signal: AbortSignal.timeout(config.timeoutMs),
    redirect: "error",
  });
  await response.body?.cancel();
}

/** Restore pending deliveries with staggered start times and fresh retry counters. */
export function createWorker(
  store: Awaited<ReturnType<typeof openStore>>,
  { send = sendWebhook, now = Date.now, random = Math.random, settings = config } = {},
) {
  const jobs = new Map<string, Attempt>();
  let active = 0;
  let retries = 0;

  for (const { delivery } of store.pending()) {
    const nextAt = now() + random() * settings.initialJitterMs;
    jobs.set(delivery.id, { attempts: 0, nextAt, sending: false });
  }

  /** Apply 20% jitter to the exponential delay and enforce the hard ceiling. */
  function delay(attempts: number) {
    const base = Math.min(settings.maxRetryMs, settings.retryMs * 2 ** (attempts - 1));
    return Math.min(settings.maxRetryMs, Math.round(base * (0.8 + random() * 0.4)));
  }

  /** Reserve a slot before sending and check for a concurrent ACK after completion. */
  async function deliver(booking: Booking, job: Attempt) {
    const id = booking.delivery.id;
    job.sending = true;
    if (job.attempts > 0) retries++;
    job.attempts++;
    active++;
    try {
      await send(booking);
    } catch {
      // A failed request follows the same retry schedule as a missing ACK.
    } finally {
      active--;
      job.sending = false;
      if (store.byDelivery(id)?.delivery.status === "PENDING") {
        job.nextAt = now() + delay(job.attempts);
      } else {
        jobs.delete(id);
      }
    }
  }

  /** Pick up new bookings and start due attempts without waiting for earlier ticks. */
  async function tick() {
    for (const id of jobs.keys()) {
      if (store.byDelivery(id)?.delivery.status !== "PENDING") jobs.delete(id);
    }

    const started: Promise<void>[] = [];
    for (const booking of store.pending()) {
      if (active >= settings.concurrency) break;
      const id = booking.delivery.id;
      const job = jobs.get(id) ?? { attempts: 0, nextAt: now(), sending: false };
      if (job.sending || job.nextAt > now()) continue;
      jobs.set(id, job);
      started.push(deliver(booking, job));
    }
    await Promise.all(started);
  }

  return {
    tick,
    /** Count actual repeat sends in this worker lifetime. */
    get retries() { return retries; },
  };
}

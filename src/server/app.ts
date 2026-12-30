import { createHistogram } from "node:perf_hooks";
import Fastify from "fastify";
import { effectiveChannel, phonePattern, type Contact, type openStore } from "./store.js";

type BookingRequest = Contact & { reservationId: string };
type Store = Awaited<ReturnType<typeof openStore>>;

const body = {
  type: "object",
  required: ["reservationId"],
  not: { required: ["version"] },
  properties: {
    reservationId: { type: "string", maxLength: 100, pattern: "\\S" },
    guest: { type: "string", format: "email" },
    phone: { type: "string", pattern: phonePattern.source },
    channel: { type: "string", enum: ["guest", "phone"] },
  },
  anyOf: [
    { required: ["guest"], properties: { channel: { const: "guest" } } },
    { required: ["phone"], properties: { channel: { const: "phone" } } },
  ],
};

const patchSchema = {
  params: {
    type: "object",
    required: ["reservationId"],
    properties: { reservationId: body.properties.reservationId },
  },
  body: {
    type: "object",
    minProperties: 1,
    propertyNames: { enum: ["guest", "phone", "channel"] },
    properties: {
      guest: { anyOf: [body.properties.guest, { const: "" }] },
      phone: { anyOf: [body.properties.phone, { const: "" }] },
      channel: body.properties.channel,
    },
  },
};

/** Build the booking API without opening a network socket. */
export function buildApp(store?: Store, worker = { retries: 0 }) {
  const app = Fastify({ ajv: { customOptions: { coerceTypes: false } } });

  /** Publish the recovered store and worker together after startup. */
  function activate(recovered: Store, running: { retries: number }) {
    worker = running;
    store = recovered;
  }

  /** Report process liveness independently of storage and phone availability. */
  app.get("/health", async () => ({ status: "ok" }));

  /** Only accept business requests after all persisted indexes are available. */
  app.get("/ready", async (_request, reply) => {
    if (!store) return reply.code(503).send({ status: "starting" });
    return { status: "ready" };
  });

  /** Keep probes accessible while the store is loading. */
  app.addHook("onRequest", async (request, reply) => {
    const route = request.routeOptions.url;
    if (!store && route !== "/health" && route !== "/ready") {
      return reply.code(503).send({ status: "starting" });
    }
  });

  /** Drain outstanding mutations after Fastify finishes active requests. */
  app.addHook("onClose", async () => store?.drain());

  const latency = createHistogram();

  /** Record completed booking requests in microseconds, including validation failures. */
  app.addHook("onResponse", async (request, reply) => {
    if (request.method === "POST" && request.routeOptions.url === "/bookings") {
      latency.record(Math.max(1, Math.round(reply.elapsedTime * 1000)));
    }
  });

  /** Expose a local snapshot without contacting the phone or joining the queue. */
  app.get("/metrics", async () => ({
    ...store!.metrics(),
    postLatencyP95Ms: latency.count ? latency.percentile(95) / 1000 : null,
    deliveryRetries: worker.retries,
  }));

  /** Wait for persistence and expose only the reservation ID to the caller. */
  app.post<{ Body: BookingRequest }>("/bookings", { schema: { body } }, async (request, reply) => {
    const { reservationId, guest, phone, channel } = request.body;
    try {
      const result = await store!.create(reservationId, guest, { phone, channel });
      if (result === "conflict") return reply.code(409).send({ reservationId });
      return reply.code(result === "created" ? 201 : 200).send({ reservationId });
    } catch {
      return reply.code(503).send({ reservationId });
    }
  });

  app.patch<{ Params: { reservationId: string }; Body: Contact }>(
    "/bookings/:reservationId", { schema: patchSchema }, async (request, reply) => {
      const { reservationId } = request.params;
      try {
        const { status, ...result } = await store!.updateContact(reservationId, request.body);
        return reply.code(status).send(result);
      } catch {
        return reply.code(503).send({ reservationId });
      }
    },
  );

  /** Read a committed booking by code without exposing delivery details. */
  app.get<{ Params: { code: string } }>("/:code", async (request, reply) => {
    const { code } = request.params;
    if (!/^[a-zA-Z0-9]{5}$/.test(code)) return reply.code(400).send();

    const booking = store!.byCode(code.toUpperCase());
    if (!booking) return reply.code(404).send();

    const { reservationId, guest, phone, channel, confirmationCode, createdAt } = booking;
    return { reservationId, guest, phone, channel: phone ? effectiveChannel(booking) : channel, confirmationCode, createdAt };
  });

  /** Confirm a known delivery once, replying only after the ACK is durable. */
  app.post<{ Params: { deliveryId: string } }>("/deliveries/:deliveryId/ack", async (request, reply) => {
    try {
      const found = await store!.acknowledge(request.params.deliveryId);
      return reply.code(found ? 204 : 404).send();
    } catch {
      return reply.code(503).send();
    }
  });

  return Object.assign(app, { activate });
}

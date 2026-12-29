import Fastify from "fastify";
import type { openStore } from "./store.js";

type BookingRequest = { reservationId: string; guest: string };

const body = {
  type: "object",
  required: ["reservationId", "guest"],
  properties: {
    reservationId: { type: "string", maxLength: 100, pattern: "\\S" },
    guest: { type: "string", format: "email" },
  },
};

/** Build the booking API without opening a network socket. */
export function buildApp(store: Awaited<ReturnType<typeof openStore>>) {
  const app = Fastify({ ajv: { customOptions: { coerceTypes: false } } });

  /** Wait for persistence and expose only the reservation ID to the caller. */
  app.post<{ Body: BookingRequest }>("/bookings", { schema: { body } }, async (request, reply) => {
    const { reservationId, guest } = request.body;
    try {
      const result = await store.create(reservationId, guest);
      if (result === "conflict") return reply.code(409).send({ reservationId });
      return reply.code(result === "created" ? 201 : 200).send({ reservationId });
    } catch {
      return reply.code(503).send({ reservationId });
    }
  });

  /** Read a committed booking by code without exposing delivery details. */
  app.get<{ Params: { code: string } }>("/:code", async (request, reply) => {
    const { code } = request.params;
    if (!/^[a-zA-Z0-9]{5}$/.test(code)) return reply.code(400).send();

    const booking = store.byCode(code.toUpperCase());
    if (!booking) return reply.code(404).send();

    const { reservationId, guest, confirmationCode, createdAt } = booking;
    return { reservationId, guest, confirmationCode, createdAt };
  });

  /** Confirm a known delivery once, replying only after the ACK is durable. */
  app.post<{ Params: { deliveryId: string } }>("/deliveries/:deliveryId/ack", async (request, reply) => {
    try {
      const found = await store.acknowledge(request.params.deliveryId);
      return reply.code(found ? 204 : 404).send();
    } catch {
      return reply.code(503).send();
    }
  });

  return app;
}

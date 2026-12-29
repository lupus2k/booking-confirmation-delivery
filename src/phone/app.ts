import { setTimeout as sleep } from "node:timers/promises";
import Fastify from "fastify";
import type { Message, openInbox } from "./inbox.js";

type Controls = {
  mode: "online" | "offline" | "drop-ack";
  ackLossProbability?: number;
  latencyMs?: number;
  duplicateAck?: boolean;
};

const body = {
  type: "object",
  required: ["mode"],
  additionalProperties: false,
  properties: {
    mode: { enum: ["online", "offline", "drop-ack"] },
    ackLossProbability: { type: "number", minimum: 0, maximum: 1 },
    latencyMs: { type: "integer", minimum: 0, maximum: 2147483647 },
    duplicateAck: { type: "boolean" },
  },
};

/** Simulate all guest devices with one durable inbox and a shared failure mode. */
export function buildPhone(
  inbox: Awaited<ReturnType<typeof openInbox>>,
  sendAck: (id: string) => Promise<void>,
  { random = Math.random, delay = (ms: number) => sleep(ms) } = {},
) {
  const app = Fastify({ ajv: { customOptions: { coerceTypes: false, removeAdditional: false } } });
  let controls: Controls = { mode: "online" };

  /** Report deduplication where it happens, independently of ACK success. */
  app.get("/metrics", async () => ({ duplicatesPrevented: inbox.duplicates }));

  /** Show the messages visible to guests. */
  app.get("/inbox", async () => inbox.list());

  /** Replace all controls for future requests. Omitted options return to defaults. */
  app.post<{ Body: Controls }>("/control", { schema: { body } }, async (request, reply) => {
    controls = request.body;
    return reply.code(204).send();
  });

  /** Accept persisted duplicates too, so a lost ACK can be sent again. */
  app.post<{ Body: Message }>("/webhook", async (request, reply) => {
    const { mode, latencyMs = 0, ackLossProbability = 0, duplicateAck } = controls;
    if (mode === "offline") {
      reply.hijack();
      request.raw.socket.destroy();
      return;
    }

    const message = request.body;
    if (typeof message?.deliveryId !== "string" || !message.deliveryId) {
      return reply.code(400).send();
    }
    if (latencyMs) await delay(latencyMs);
    try {
      await inbox.receive(message);
    } catch {
      return reply.code(503).send();
    }

    reply.code(202).send();
    if (mode === "online" && random() >= ackLossProbability) {
      // Decide loss once per receipt, then send both copies independently.
      const copies = duplicateAck ? 2 : 1;
      for (let i = 0; i < copies; i++) {
        void sendAck(message.deliveryId).catch(() => {});
      }
    }
    return reply;
  });

  return app;
}

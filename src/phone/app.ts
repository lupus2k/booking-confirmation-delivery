import Fastify from "fastify";
import type { Message, openInbox } from "./inbox.js";

type Mode = "online" | "offline" | "drop-ack";

/** Simulate all guest devices with one durable inbox and a shared failure mode. */
export function buildPhone(
  inbox: Awaited<ReturnType<typeof openInbox>>,
  sendAck: (id: string) => Promise<void>,
) {
  const app = Fastify();
  let mode: Mode = "online";

  /** Report deduplication where it happens, independently of ACK success. */
  app.get("/metrics", async () => ({ duplicatesPrevented: inbox.duplicates }));

  /** Show the messages visible to guests. */
  app.get("/inbox", async () => inbox.list());

  /** Change how subsequent webhook requests are handled. */
  app.post<{ Body: { mode: Mode } }>("/control", async (request, reply) => {
    const next = request.body?.mode;
    if (!["online", "offline", "drop-ack"].includes(next)) return reply.code(400).send();
    mode = next;
    return reply.code(204).send();
  });

  /** Accept persisted duplicates too, so a lost ACK can be sent again. */
  app.post<{ Body: Message }>("/webhook", async (request, reply) => {
    const current = mode;
    if (current === "offline") {
      reply.hijack();
      request.raw.socket.destroy();
      return;
    }

    const message = request.body;
    if (typeof message?.deliveryId !== "string" || !message.deliveryId) {
      return reply.code(400).send();
    }
    try {
      await inbox.receive(message);
    } catch {
      return reply.code(503).send();
    }

    reply.code(202).send();
    if (current === "online") {
      // The server retries delivery if this ACK fails.
      void sendAck(message.deliveryId).catch(() => {});
    }
    return reply;
  });

  return app;
}

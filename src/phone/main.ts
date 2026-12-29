import { buildPhone } from "./app.js";
import { openInbox } from "./inbox.js";

const server = process.env.SERVER_URL ?? "http://127.0.0.1:3000";
const timeoutMs = Number(process.env.ACK_TIMEOUT_MS ?? 2000);

/** Make one bounded ACK request without following redirects or retrying. */
async function sendAck(id: string) {
  const response = await fetch(`${server}/deliveries/${encodeURIComponent(id)}/ack`, {
    method: "POST",
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "error",
  });
  await response.body?.cancel();
}

const inbox = await openInbox(process.env.INBOX_FILE ?? "data/inbox.json");
const phone = buildPhone(inbox, sendAck);
await phone.listen({ port: Number(process.env.PHONE_PORT ?? 3001) });

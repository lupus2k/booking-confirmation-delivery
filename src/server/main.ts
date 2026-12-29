import { createWorker } from "./delivery-worker.js";
import { buildApp } from "./app.js";
import { config } from "./config.js";
import { openStore } from "./store.js";

const app = buildApp();
let closing = false;

/** Close keep-alive sockets once their final response has been sent. */
app.addHook("onSend", async (_request, reply, payload) => {
  if (closing) reply.header("connection", "close");
  return payload;
});

await app.listen({ host: "127.0.0.1", port: config.port });
const store = await openStore(config.bookingsFile);
const worker = createWorker(store);
app.activate(store, worker);
const polling = setInterval(worker.tick, config.pollMs);

/** Stop dispatching deliveries and let accepted HTTP requests and writes finish. */
async function shutdown() {
  if (closing) return;
  closing = true;
  clearInterval(polling);

  setTimeout(() => {
    console.error("Server shutdown timed out");
    process.exit(1);
  }, config.shutdownTimeoutMs);

  try {
    await app.close();
    process.exit(0);
  } catch (error) {
    console.error("Server shutdown failed", error);
    process.exit(1);
  }
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

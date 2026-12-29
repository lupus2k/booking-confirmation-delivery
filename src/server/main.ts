import { createWorker } from "./delivery-worker.js";
import { buildApp } from "./app.js";
import { config } from "./config.js";
import { openStore } from "./store.js";

const store = await openStore(config.bookingsFile);
const worker = createWorker(store);
const app = buildApp(store, worker);
await app.listen({ port: config.port });
setInterval(worker.tick, config.pollMs);

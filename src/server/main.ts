import { buildApp } from "./app.js";
import { config } from "./config.js";
import { openStore } from "./store.js";

const store = await openStore(config.bookingsFile);
const app = buildApp(store);
await app.listen({ port: config.port });

import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Ask the OS for an available local port. */
async function freePort() {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const address = socket.address();
  socket.close();
  await once(socket, "close");
  if (!address || typeof address === "string") throw new Error("Expected a TCP address");
  return address.port;
}

/** Wait for process exit before reusing its port or deleting its files. */
async function stop(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM") {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill(signal);
  await exited;
}

/** Run both entry points against temporary files and local ports. */
export async function launch() {
  const [apiPort, devicePort] = await Promise.all([freePort(), freePort()]);
  const serverUrl = "http://127.0.0.1:" + apiPort;
  const phoneUrl = "http://127.0.0.1:" + devicePort;
  const dir = await mkdtemp(join(tmpdir(), "delivery-"));
  const retryMs = 80;

  /** Start the real entry point with only local destinations and isolated storage. */
  function start(role: "server" | "phone") {
    return spawn(process.execPath, ["--import", "tsx", `src/${role}/main.ts`], {
      stdio: "inherit",
      env: {
        ...process.env,
        SHUTDOWN_TIMEOUT_MS: "1000",
        SERVER_PORT: new URL(serverUrl).port,
        PHONE_PORT: new URL(phoneUrl).port,
        SERVER_URL: serverUrl,
        WEBHOOK_URL: phoneUrl + "/webhook",
        BOOKINGS_FILE: join(dir, "bookings.json"),
        INBOX_FILE: join(dir, "inbox.json"),
        DELIVERY_POLL_MS: "10",
        INITIAL_JITTER_MS: "20",
        RETRY_MS: String(retryMs),
        MAX_RETRY_MS: "160",
        WEBHOOK_TIMEOUT_MS: "500",
        ACK_TIMEOUT_MS: "500",
      },
    });
  }

  const phone = start("phone");
  let server = start("server");

  /** Simulate a crash and reuse the same booking file on startup. */
  async function restartServer() {
    await stop(server, "SIGKILL");
    server = start("server");
  }

  /** Stop both processes before removing the temporary files. */
  async function close() {
    await Promise.all([stop(server), stop(phone)]);
    await rm(dir, { recursive: true, force: true });
  }

  return {
    serverUrl, phoneUrl, dir, retryMs, restartServer, close,
    /** Expose the current server process for signal and exit assertions. */
    get server() { return server; },
  };
}

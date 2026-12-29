export const config = {
  shutdownTimeoutMs: Number(process.env.SHUTDOWN_TIMEOUT_MS ?? 10000),
  port: Number(process.env.SERVER_PORT ?? 3000),
  bookingsFile: process.env.BOOKINGS_FILE ?? "data/bookings.json",
  webhookUrl: process.env.WEBHOOK_URL ?? "http://127.0.0.1:3001/webhook",
  timeoutMs: Number(process.env.WEBHOOK_TIMEOUT_MS ?? 2000),
  pollMs: Number(process.env.DELIVERY_POLL_MS ?? 100),
  concurrency: Number(process.env.DELIVERY_CONCURRENCY ?? 10),
  initialJitterMs: Number(process.env.INITIAL_JITTER_MS ?? 1000),
  retryMs: Number(process.env.RETRY_MS ?? 1000),
  maxRetryMs: Number(process.env.MAX_RETRY_MS ?? 60000),
};

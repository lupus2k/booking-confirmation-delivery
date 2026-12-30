# Booking confirmation delivery

A Fastify server saves a booking and delivers its confirmation code to a simulated phone. The phone stores one message per delivery ID. Both processes use asynchronous local file I/O. No database or external messaging service is required.

## HOW TO RUN

Use Node.js 24 or later and npm. Run these commands from the repository root.

```sh
npm ci
npm test
npm run demo
```

The demo starts both processes on local ports with temporary files. It checks normal delivery, an offline phone, a lost acknowledgement (ACK), and a server crash with a pending delivery. Each scenario must finish with a persisted ACK and exactly one matching inbox entry. A failed check exits with a nonzero status. The demo cleans up its processes and files on exit through its `finally` block.

Run `npm run typecheck` for strict TypeScript checks. The tests include real local HTTP requests and process restarts, so the environment must allow loopback connections.

## ASSUMPTIONS

- **A guest can receive the code twice across contacts.** If the old recipient received the code but its ACK was lost, a retry to the new recipient can deliver it again. The simulator shares one inbox and deduplicates by delivery ID, so it hides this risk across independent real channels. A late ACK from the old contact is accepted and stops future attempts, even after a contact change. An already dispatched request cannot be recalled.
- **Only the ACK confirms delivery.** A 202 from the webhook is not enough. The server keeps retrying, with no attempt limit, until it saves the ACK.
- **Delivery is simulated.** The email and SMS implementations of `DeliveryChannel` use the same local webhook. Both are assumed to call the ACK endpoint with the delivery ID after receiving and storing the code. No real email or SMS is sent.
- **A reservation ID identifies one booking.** Repeating it with the same email, phone and effective channel is a safe retry and does not send a new confirmation. Repeating it with different contact details or channel is a conflict.
- **Codes are case-insensitive.** They are stored in uppercase, and `GET /:code` accepts either case.
- **One server process owns the booking file.** Uniqueness checks rely on that single writer.

## NOT BUILT

Known gaps in the current code:

- **Fair retry order.** The worker checks pending deliveries from oldest to newest. If hundreds are pending and the phone hangs until each request times out, older retries can take every slot and delay new bookings by minutes. I would dispatch the delivery that has been due the longest first.
- **Error logging.** Failed writes return 503 and failed webhooks are retried, but the cause is not logged. I would add structured logs without guest emails or confirmation codes.
- **Configuration validation.** An invalid number in an environment variable is not rejected at startup.

Left out of scope:

- **Authentication and rate limiting.** Without them, a caller who knows or guesses a reservation ID can use the 200 and 409 responses to test which guest contact it belongs to. Confirmation codes can also be guessed through `GET /:code`.
- **Multiple server instances.** This would need shared storage with conditional writes.
- **Group commit and backpressure.** I have no measured load that justifies the added complexity.
- **Real delivery providers and a UI.** Email and SMS are simulated.

See [Limits and production considerations](#limits-and-production-considerations) for the production approach.

## Delivery flow

```text
Client                 Server and worker                   Phone
  | POST /bookings       |                                   |
  |--------------------->| save booking + PENDING            |
  |<-- 201 {reservationId}                                   |
  |                      | POST /webhook (stable deliveryId) |
  |                      |---------------------------------->|
  |                      |                       save once per deliveryId
  |                      |<----------------------------- 202 |
  |                      |<-- POST /deliveries/:id/ack ------|
  |                      | save ACKED                        |
  |                      |----------------------------- 204->|
  | GET /:code           |                                   |
  |--------------------->|                                   |
  |<-- booking details --|                                   |
```

The server retries until it records the ACK, even after a successful webhook response. If an ACK gets lost, **the same message can cross the network more than once**. The phone recognizes the persisted delivery ID, skips the second inbox write and sends another ACK. The server provides at-least-once delivery under eventual recovery. Deduplication makes the message visible once as long as the phone retains its inbox.

## Try it manually

After installation, run `npm run phone` and `npm run dev` in separate terminals. Both processes keep their files under `data/` across restarts. In a third terminal, create a booking and check the phone after delivery.

```sh
curl -i http://127.0.0.1:3000/bookings \
  -H 'Content-Type: application/json' \
  -d '{"reservationId":"R123","guest":"ana@example.com"}'
curl http://127.0.0.1:3001/inbox
```

Use the five-character `confirmationCode` from the inbox in `GET /:code` on port 3000. The POST response omits both the code and the delivery ID, including in headers.

### Server API

| Request | Behavior |
| --- | --- |
| `POST /bookings` | Returns only `reservationId` on success. A new booking returns 201 after persistence. Repeating the ID with the same email, phone and effective channel returns 200, or 409 if any differ. Invalid input returns 400. A failed write or ten code collisions returns 503. |
| `PATCH /bookings/:reservationId` | Updates contact details and returns 200 with the reservation ID and effective channel. Invalid changes return 400, unknown bookings 404 and failed writes 503. |
| `GET /:code` | Accepts five ASCII letters or digits, case-insensitively. Returns 200 with `reservationId`, `guest`, `phone` and `channel` (contact fields may be absent), `confirmationCode` and `createdAt`. Invalid format returns 400 and an unknown code returns 404. |
| `POST /deliveries/:deliveryId/ack` | Returns 204 after persistence or immediately for an already acknowledged delivery. An unknown ID returns 404 and a failed write returns 503. |

The reservation ID must be a string with at least one non-whitespace character and at most 100 characters. The guest is an email address validated using Fastify's email format. Type coercion is disabled. IDs and email addresses are compared exactly as received.

Provide `guest` (email), `phone`, or both. An explicit `channel` must name a supplied contact (`"guest"` or `"phone"`), otherwise the API returns 400. On creation without `channel`, the server prefers `phone` and falls back to `guest`. For example, `{"reservationId":"R124","guest":"ana@example.com","phone":"+5491112345678","channel":"phone"}`. Phone strings are compared exactly, including formatting.

### Updating contacts

Send any nonempty subset of `guest`, `phone` and `channel`. Omitted contacts and valid explicit preferences stay unchanged. Without an explicit preference, adding a phone switches delivery to it and reports `phone_added`. An empty string removes a contact. The merged booking must retain at least one contact and any explicitly requested channel must have a matching contact. Invalid updates leave the booking unchanged.

If the current channel loses its contact and no channel was requested, the server switches to the remaining contact. For example, sending `{"phone":""}` to a booking using phone with an email on file returns `{"reservationId":"R124","channel":"guest","channelChange":{"from":"phone","to":"guest","reason":"contact_removed"}}`. Only automatic switches include `channelChange`.

Each booking starts at internal version 1, including older records without a version. A PATCH increments it once only when the email, phone or effective channel changes. Making an automatic choice explicit preserves the version if the destination stays the same. Both endpoints reject client-supplied versions. One retry job per delivery ID survives contact changes. POST retries and ACKs preserve it. Before each send the worker checks the batch version against the committed in-memory record, uses the latest contacts and skips acknowledged deliveries. Updates keep the delivery ID and do not recall in-flight messages or resend acknowledged confirmations. This local demo has no authentication. Protect this endpoint before deployment to prevent unauthorized redirects.

### Server probes

- `GET /health` returns 200 while the HTTP server is running, including during recovery.
- `GET /ready` returns 503 until the booking file has been loaded and the worker initialized, then 200. Business routes return 503 during recovery. An offline phone does not affect readiness.

An uncertain rename still terminates the process. The probes become reachable again when the next process opens its listener. Invalid persisted data aborts startup. New bookings skip the code `READY` because lowercase `/ready` is reserved for the probe. Existing bookings with that code remain accessible via `/READY`.

### Phone API

One process simulates all guests. `GET /inbox` shows all saved messages. Each `POST /webhook` carries a delivery ID, recipient and confirmation. A successful save or recognized duplicate returns 202. A failed save returns 503 and suppresses the ACK.

Send a JSON body to `POST /control` to select a mode for subsequent webhooks.

| Body | Behavior |
| --- | --- |
| `{"mode":"online"}` | Save once and send an ACK on every receipt. This is the startup default. |
| `{"mode":"offline"}` | Close the webhook connection without saving or acknowledging. |
| `{"mode":"drop-ack"}` | Save once and return 202 without sending an ACK. |

By default the phone sends one ACK per accepted online webhook. The server owns the retry schedule. To simulate a slow phone, lost ACKs and duplicate ACKs together, run this command before creating a new booking.

```sh
curl -i http://127.0.0.1:3001/control \
  -H 'Content-Type: application/json' \
  -d '{"mode":"online","latencyMs":500,"ackLossProbability":0.3,"duplicateAck":true}'
```

- `latencyMs` delays each webhook before the inbox check, including redeliveries. Use a nonnegative integer in milliseconds. Offline mode disconnects immediately.
- `ackLossProbability` ranges from 0 to 1. In online mode the phone draws once per receipt after persistence. With the example settings, about 30% of receipts produce no ACK.
- `duplicateAck` sends two copies of each surviving ACK with the same delivery ID. The server persists the first ACK only. In drop-ack mode the phone suppresses both copies.

Each valid request replaces the previous settings for future webhooks and returns 204. Invalid settings return 400 without changing the active configuration. Send `{"mode":"online"}` or restart the phone to reset latency and loss to zero and disable duplicate ACKs.

## Graceful server shutdown

The server listens on `127.0.0.1`. On `SIGTERM` or `SIGINT`, the server stops worker polling and closes the HTTP listener. Fastify lets active requests finish, then the server drains any remaining queued mutations, including writes from disconnected clients. Repeated signals do not restart the deadline.

The server exits with code 0 after draining. It does not wait for guest ACKs. An in-flight webhook may be interrupted, so the next startup retries persisted pending deliveries with their original IDs. The phone deduplicates them.

If shutdown fails or exceeds `SHUTDOWN_TIMEOUT_MS` (10 seconds by default), the server exits with code 1. An unfinished request may have committed without returning a response. Retry it with the same reservation ID and guest.

## Metrics

Each process serves a read-only JSON snapshot. With the default ports, run these commands while both processes are running.

```sh
curl http://127.0.0.1:3000/metrics
curl http://127.0.0.1:3001/metrics
```

| Owner | Field | Meaning |
| --- | --- | --- |
| Server | `totalBookings`, `confirmed`, `pending` | Committed reservations and counts by delivery status, restored from disk at startup. |
| Server | `confirmedPercent`, `pendingPercent` | Shares of committed reservations from 0 to 100. Both are zero for an empty store. |
| Server | `postLatencyP95Ms` | Approximate 95th percentile of completed `POST /bookings` requests, including errors, measured with a Node.js histogram. |
| Server | `queuedMutations` | Operations waiting for the serial queue, excluding the active operation. |
| Server | `averageCommitMs` | Mean duration of successful snapshot commits, including serialization, file replacement and index updates. Excludes queue time. |
| Server | `deliveryRetries` | Repeat webhook sends started after the first attempt for each delivery in this process. |
| Phone | `duplicatesPrevented` | Webhooks skipped because the inbox already contained the delivery ID, regardless of ACK success. |

Timings are in milliseconds and return `null` before the first sample. Timings and operational counters reset when their process restarts. Each endpoint reads local state independently, so the server can report metrics even if the phone is offline.

## Design decisions

- **One durable record.** Each booking includes its delivery state. Saving both together prevents a crash between accepting a booking and scheduling delivery. The server writes once on creation and once on the first successful ACK. ACKED is terminal.
- **Serialized mutations.** Each process has its own promise queue. Checks and writes share a queue slot, so concurrent requests cannot claim the same ID or code. A failed operation releases the queue. Reads use committed in-memory indexes and can proceed during writes.
- **Atomic replacement.** Each write builds a private snapshot, writes a temporary file in the same directory, calls `fsync`, closes the file and renames it over the target. Only then are readers allowed to see the change. A failure before rename leaves the previous state visible. A rename error terminates the process because the outcome is uncertain. Startup reads disk again. Missing files start empty. Malformed JSON or an unsupported booking version stops startup.
- **Short codes.** Five independent draws with `crypto.randomInt` over A–Z and 0–9 provide 60,466,176 possible codes. The server checks its index and tries up to ten candidates to bound the work per request.
- **Bounded concurrency.** The worker allows one active request per delivery and ten overall by default. Each webhook times out after two seconds. After a send, the worker checks the committed state again so an ACK received during the request stops further retries.
- **In-memory retries.** Delays double from one second to 60 seconds with ±20% jitter and a hard 60-second delay cap. Polling and busy slots can delay actual dispatch. Restarting resets attempt counts and deadlines. Pending deliveries resume with an initial random delay of up to one second to spread the load.

## Configuration

[.env.example](.env.example) lists the defaults for ports, file paths, URLs, concurrency and timing in milliseconds. Export overrides in the shell before starting each process. The scripts do not load a `.env` file automatically. Keep URLs local. When changing ports, update the corresponding `SERVER_URL` or `WEBHOOK_URL` as well.

## Limits and production considerations

- **Security.** This simulation trusts local callers. Production endpoints would require authentication, authorization and rate limiting. A five-character confirmation code is not an authentication credential.
- **Durability.** Atomic replacement and file synchronization protect against partial writes. The parent directory is not synchronized, so a power failure could still lose a recent rename.
- **Scalability.** I chose JSON persistence because the challenge prohibits databases. Under high concurrency (e.g. 10,000 simultaneous requests), the single writer, unbounded mutation queue and full-file serialization would become potential bottlenecks. Group commit and backpressure could improve throughput, but would not solve horizontal scalability. This scenario has not been benchmarked.
- **Production architecture.** I would consider API Gateway, Lambda and DynamoDB. The key-based access patterns fit DynamoDB well, and conditional writes and transactions would preserve booking idempotency, code uniqueness and outbox consistency across multiple instances without process-local coordination. PostgreSQL would also be a valid alternative.
- **Delivery infrastructure.** DynamoDB Streams and SQS would decouple booking creation from delivery processing. A reconciliation mechanism would recover outstanding deliveries. Persistent ACKs and receiver-side deduplication would still be necessary, regardless of the infrastructure.

### Possible improvement: group commit

Today, each mutation that changes state writes its own snapshot. I kept this approach because each request has a clear success or failure outcome and I have no measured throughput requirement that justifies batching.

If concurrent writes become a bottleneck, the server could group mutations that arrive during a disk write into the next snapshot without adding a batching delay. This would spread the cost of rewriting and syncing the file across several requests. Each mutation would need to see earlier changes in the batch to preserve uniqueness. All successful changes would become visible together after the rename, and a failed write would fail the whole batch. That shared failure handling is the main complexity I chose to avoid.

## Extras

I finished the core with some time left, so I added these features beyond the brief:

- Observability and metrics
- Graceful shutdown
- Configurable failure simulator
- Health and readiness checks

## AI LOG

1. **Claude:** I started by discussing the brief and how I would approach it. We debated the logic and behavior of the system.
2. **ChatGPT:** I took that discussion further and put together the first implementation plan.
3. **Claude:** I went back to review and correct the plan.
4. **Codex:** It implemented the plan, including tests, the demo and documentation. I reviewed the code line by line as it was written, ran the tests and suggested changes along the way, such as additional coverage for repeated ACK failures.
5. **Claude Code:** It reviewed the repository before submission and helped edit this README.

## TIME SPENT

Less than 4 hours in total, including the design discussions, implementation, review and documentation.

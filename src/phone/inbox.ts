import { readFile } from "node:fs/promises";
import { writeAtomic } from "../shared/atomic-file.js";
import { SerialQueue } from "../shared/serial-queue.js";

export type Message = {
  deliveryId: string;
  to: string;
  confirmation: { confirmationCode: string; reservationId: string };
};

/** Restore the inbox from disk, starting empty only when the file is missing. */
export async function openInbox(path: string, write = writeAtomic) {
  let duplicates = 0;
  const queue = new SerialQueue();
  const messages = new Map<string, Message>();
  try {
    const saved: Message[] = JSON.parse(await readFile(path, "utf8"));
    if (!Array.isArray(saved)) throw new Error("Invalid inbox");
    for (const message of saved) {
      if (!message.deliveryId || messages.has(message.deliveryId)) {
        throw new Error("Invalid or duplicate delivery ID");
      }
      messages.set(message.deliveryId, message);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  /** Check and persist in one queue slot so simultaneous duplicates share one entry. */
  function receive(message: Message) {
    return queue.run(async () => {
      if (messages.has(message.deliveryId)) {
        duplicates++;
        return;
      }
      await write(path, JSON.stringify([...messages.values(), message]));
      messages.set(message.deliveryId, message);
    });
  }

  /** Return only messages already committed to disk. */
  function list() {
    return [...messages.values()];
  }

  return {
    receive, list,
    /** Count duplicate messages skipped since the inbox was opened. */
    get duplicates() { return duplicates; },
  };
}

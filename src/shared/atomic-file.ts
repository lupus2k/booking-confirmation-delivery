import { randomUUID } from "node:crypto";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";

/** Sync a temporary file before replacing the target. Exit if rename leaves the outcome uncertain. */
export async function writeAtomic(path: string, contents: string) {
  await mkdir(dirname(path), { recursive: true });
  const temp = path + "." + randomUUID() + ".tmp";
  const file = await open(temp, "wx");
  try {
    try {
      await file.writeFile(contents);
      await file.sync();
    } finally {
      await file.close();
    }
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }

  try {
    await rename(temp, path);
  } catch (error) {
    console.error("Rename failed, disk state is uncertain", error);
    process.exit(1);
  }
}

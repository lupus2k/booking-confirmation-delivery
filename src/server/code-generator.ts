import { randomInt } from "node:crypto";

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/** Draw five random uppercase letters or digits. The store checks uniqueness. */
export function generateCode() {
  let code = "";
  for (let i = 0; i < 5; i++) {
    code += alphabet[randomInt(alphabet.length)];
  }
  return code;
}

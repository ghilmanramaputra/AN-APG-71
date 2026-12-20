// Passcode encryption for the online data: PBKDF2-SHA256 + AES-256-GCM over gzipped JSON.
// The page (index.html) does the same steps in reverse with WebCrypto.
import { gzipSync, gunzipSync } from "node:zlib";

const ITER = 600000;
const b64 = (b) => Buffer.from(b).toString("base64");
const unb64 = (s) => new Uint8Array(Buffer.from(s, "base64"));

async function keyFrom(passcode, salt, iterations) {
  const raw = await crypto.subtle.importKey("raw", new TextEncoder().encode(passcode), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, raw, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

// The salt is kept from the previous build so a device that remembered its key can keep using it.
export async function seal(obj, passcode, salt = crypto.getRandomValues(new Uint8Array(16))) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await keyFrom(passcode, salt, ITER), gzipSync(JSON.stringify(obj)));
  return { v: 1, iter: ITER, salt: b64(salt), iv: b64(iv), data: b64(data) };
}

export async function unseal(box, passcode) {
  const salt = unb64(box.salt);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(box.iv) }, await keyFrom(passcode, salt, box.iter), unb64(box.data));
  return { data: JSON.parse(gunzipSync(Buffer.from(plain)).toString("utf8")), salt };
}

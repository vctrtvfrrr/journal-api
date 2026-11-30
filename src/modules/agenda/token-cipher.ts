const NONCE_LENGTH = 12;

function importKey(key: Uint8Array, usage: "encrypt" | "decrypt") {
  return crypto.subtle.importKey("raw", new Uint8Array(key), "AES-GCM", false, [usage]);
}

export async function sealSecret(key: Uint8Array, plaintext: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(NONCE_LENGTH));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    await importKey(key, "encrypt"),
    new TextEncoder().encode(plaintext),
  );
  return `v1.${Buffer.from(iv).toString("base64url")}.${Buffer.from(ciphertext).toString("base64url")}`;
}

function decode(encoded: string): Buffer<ArrayBuffer> {
  const bytes = Buffer.from(encoded, "base64url");
  if (bytes.toString("base64url") !== encoded) throw new Error("Invalid sealed secret.");
  return bytes;
}

export async function openSecret(key: Uint8Array, sealed: string): Promise<string> {
  const [version, nonce, ciphertext, ...extra] = sealed.split(".");
  if (version !== "v1" || !nonce || !ciphertext || extra.length > 0) {
    throw new Error("Invalid sealed secret.");
  }

  const iv = decode(nonce);
  if (iv.length !== NONCE_LENGTH) throw new Error("Invalid sealed secret.");
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv },
    await importKey(key, "decrypt"),
    decode(ciphertext),
  );
  return new TextDecoder().decode(plaintext);
}

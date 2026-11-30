import { expect, test } from "bun:test";
import { openSecret, sealSecret } from "./token-cipher";

const key = new Uint8Array(32).fill(42);

test("opens a sealed OAuth secret", async () => {
  const sealed = await sealSecret(key, "refresh-token");
  expect(sealed).toMatch(/^v1\.[\w-]+\.[\w-]+$/);
  expect(await openSecret(key, sealed)).toBe("refresh-token");
});

test("sealing the same secret uses a fresh nonce each time", async () => {
  expect(await sealSecret(key, "refresh-token")).not.toBe(await sealSecret(key, "refresh-token"));
});

test("rejects an altered ciphertext", async () => {
  const [version, nonce, ciphertext] = (await sealSecret(key, "refresh-token")).split(".");
  const bytes = Buffer.from(ciphertext!, "base64url");
  bytes[0] = bytes[0]! ^ 1;
  await expect(
    openSecret(key, `${version}.${nonce}.${bytes.toString("base64url")}`),
  ).rejects.toThrow();
});

test("rejects decryption with another key", async () => {
  const sealed = await sealSecret(key, "refresh-token");
  await expect(openSecret(new Uint8Array(32), sealed)).rejects.toThrow();
});

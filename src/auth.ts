import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { KeyCfg } from "./config.ts";

export const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

export function extractKey(h: Record<string, string | string[] | undefined>): string | null {
  const bearer =
    typeof h.authorization === "string" ? /^Bearer\s+(.+)$/i.exec(h.authorization)?.[1] : undefined;
  const x = typeof h["x-api-key"] === "string" ? h["x-api-key"] : undefined;
  return (bearer ?? x ?? "").trim() || null;
}

/** The client key is hashed and compared in constant time against every stored hash. */
export function authenticate(
  h: Record<string, string | string[] | undefined>,
  keys: KeyCfg[],
): KeyCfg | null {
  const given = extractKey(h);
  if (!given) return null;
  const digest = Buffer.from(sha256(given), "hex");
  let found: KeyCfg | null = null;
  for (const k of keys) {
    const stored = Buffer.from(k.sha256, "hex");
    if (stored.length === digest.length && timingSafeEqual(stored, digest)) found = k;
  }
  return found;
}

export function newKey(): { key: string; sha256: string } {
  const key = `tag_${randomBytes(24).toString("base64url")}`;
  return { key, sha256: sha256(key) };
}

/**
 * Cursor pagination for the four MCP list methods (`tools/list`,
 * `resources/list`, `resources/templates/list`, `prompts/list`).
 *
 * A cursor is an opaque base64url encoding of `{ v, m, o, f }`: format
 * version, the list method it was issued for, the next offset, and a
 * fingerprint (truncated SHA-256 of the canonical JSON of the full
 * list) of the list as it stood when the cursor was issued. Decoding
 * is fail-closed: malformed encodings, a cursor replayed against a
 * different list method, an out-of-range offset, or a fingerprint that
 * no longer matches the current list (the list changed between pages,
 * or the cursor was tampered with) all throw `InvalidCursorError`
 * instead of silently returning a shifted page with duplicates or
 * omissions.
 *
 * Honest boundary: this is in-process pagination over a static (or
 * snapshot-at-call-time) list. The cursor encodes an offset, not a
 * server-side session, and the fingerprint is an integrity check
 * against stale or mismatched cursors, not a signature — anyone who
 * can see the list can recompute it. It carries no authority: guarded
 * lists still check the API key on every page.
 */

import { createHash } from "node:crypto";
import { canonicalJson } from "./audit.js";

/** Default ceiling for one page when the server is not configured otherwise. */
export const DEFAULT_MAX_PAGE_SIZE = 50;

/** Thrown for any cursor that cannot be trusted for the current list. */
export class InvalidCursorError extends Error {
  readonly code = "INVALID_CURSOR";
  constructor(message: string) {
    super(message);
    this.name = "InvalidCursorError";
  }
}

/** Fingerprint of a full list: truncated SHA-256 of its canonical JSON. */
export function listFingerprint(items: readonly unknown[]): string {
  return createHash("sha256").update(canonicalJson(items), "utf8").digest("hex").slice(0, 16);
}

/** Encode the cursor for `offset` into `items` as listed by `method`. */
export function encodeCursor(method: string, items: readonly unknown[], offset: number): string {
  const payload = { v: 1, m: method, o: offset, f: listFingerprint(items) };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

/**
 * Decode and validate `cursor` for `method` against the current
 * `items`, returning the offset it points at. Throws
 * `InvalidCursorError` on any mismatch — never guesses.
 */
export function decodeCursor(method: string, items: readonly unknown[], cursor: string): number {
  if (cursor === "" || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
    throw new InvalidCursorError("cursor is not a valid opaque pagination cursor");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new InvalidCursorError("cursor is not a valid opaque pagination cursor");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new InvalidCursorError("cursor is not a valid opaque pagination cursor");
  }
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.join(",") !== "f,m,o,v" || record.v !== 1) {
    throw new InvalidCursorError("cursor is not a valid opaque pagination cursor");
  }
  if (record.m !== method) {
    throw new InvalidCursorError(`cursor was issued for a different list: ${String(record.m)}`);
  }
  if (typeof record.o !== "number" || !Number.isInteger(record.o) || record.o < 0 || record.o > items.length) {
    throw new InvalidCursorError("cursor offset is out of range for this list");
  }
  if (record.f !== listFingerprint(items)) {
    throw new InvalidCursorError("cursor does not match the current list (stale or tampered)");
  }
  return record.o;
}

export interface Page<T> {
  items: T[];
  /** Present only when more items follow; absent on the last page. */
  nextCursor?: string;
}

/**
 * Slice one page out of `items`. `pageSize` is clamped to
 * `maxPageSize` (an oversized request gets the ceiling, not an
 * error); the caller validates that it is a positive integer.
 */
export function paginate<T>(
  method: string,
  items: readonly T[],
  options: { cursor?: string; pageSize?: number; maxPageSize: number },
): Page<T> {
  const offset = options.cursor === undefined ? 0 : decodeCursor(method, items, options.cursor);
  const size = Math.min(options.pageSize ?? options.maxPageSize, options.maxPageSize);
  const page = items.slice(offset, offset + size);
  const nextOffset = offset + page.length;
  return nextOffset < items.length
    ? { items: page, nextCursor: encodeCursor(method, items, nextOffset) }
    : { items: page };
}

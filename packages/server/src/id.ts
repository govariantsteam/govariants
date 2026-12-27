import { randomInt } from "node:crypto";
import {
  Collection,
  Document,
  MongoServerError,
  ObjectId,
  OptionalUnlessRequiredId,
} from "mongodb";

/** Base62 alphanumeric alphabet (Lichess-style, URL-safe and double-click friendly). */
export const ID_ALPHABET =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

export const ID_LENGTH = 8;

const MAX_INSERT_ATTEMPTS = 5;

/**
 * Matches the canonical 24-hex-character representation of a MongoDB ObjectId.
 *
 * We check this explicitly rather than calling `ObjectId.isValid()`, which also
 * accepts any 12-character string as raw bytes.
 */
const OBJECT_ID_HEX_RE = /^[0-9a-fA-F]{24}$/;

/** Stored `_id` type during coexistence of legacy ObjectIds and new short IDs. */
export type DbId = string | ObjectId;

/** Generate a cryptographically random base62 alphanumeric ID. */
export function generateId(length: number = ID_LENGTH): string {
  let id = "";
  for (let i = 0; i < length; i++) {
    id += ID_ALPHABET[randomInt(ID_ALPHABET.length)];
  }
  return id;
}

/**
 * Build a MongoDB `_id` filter that matches both new string IDs and legacy
 * ObjectId documents, without throwing on non-ObjectId strings.
 */
export function idFilter(id: string): DbId | { $in: DbId[] } {
  if (OBJECT_ID_HEX_RE.test(id)) {
    return { $in: [id, new ObjectId(id)] };
  }
  return id;
}

/**
 * Build a MongoDB `_id` filter for looking up multiple IDs that may be a mix of
 * new string IDs and legacy ObjectId documents.
 */
export function idsFilter(ids: string[]): { $in: DbId[] } {
  const candidates: DbId[] = [];
  for (const id of ids) {
    candidates.push(id);
    if (OBJECT_ID_HEX_RE.test(id)) {
      candidates.push(new ObjectId(id));
    }
  }
  return { $in: candidates };
}

function isDuplicateIdError(err: unknown): boolean {
  return (
    err instanceof MongoServerError &&
    err.code === 11000 &&
    Boolean(err.keyPattern && "_id" in err.keyPattern)
  );
}

/** Distributive Omit so union document types (like DbUser) keep their branches. */
type OmitId<T> = T extends unknown ? Omit<T, "_id"> : never;

/**
 * Insert a document with a freshly generated short string `_id`, retrying if
 * the generated ID collides with an existing document in the same collection.
 */
export async function insertWithShortId<T extends Document & { _id: DbId }>(
  collection: Collection<T>,
  doc: OmitId<T>,
  nextId: () => string = generateId,
): Promise<string> {
  for (let attempt = 1; attempt <= MAX_INSERT_ATTEMPTS; attempt++) {
    const id = nextId();
    try {
      await collection.insertOne({
        ...doc,
        _id: id,
      } as unknown as OptionalUnlessRequiredId<T>);
      return id;
    } catch (err) {
      if (isDuplicateIdError(err) && attempt < MAX_INSERT_ATTEMPTS) {
        continue;
      }
      throw err;
    }
  }
  // Unreachable because the loop either returns or rethrows on the last attempt.
  throw new Error("Failed to generate unique ID");
}

/**
 * The slots of a dispatcher: the count of machines that the host of the machines grants it.
 *
 * The number of a grant has two parts: the epoch and the sequence. The dispatcher follows the newest grant that it read.
 * When it reads no grant, it keeps the last one. Thus a silent host gives no new slot, and it takes no slot back.
 */
import { DISPATCH_CAPACITY_MAX } from "./settings.ts";

/** This constant is the format id of the document of a grant. */
export const SLOT_GRANT_FORMAT = "slot-grant/1";

/** This record is one grant of slots. A slot is the place of one machine. */
export interface SlotGrant {
  /** This field is the epoch of the host that grants. A host that starts again with no memory takes a higher epoch. */
  readonly epoch: number;
  /** This field is the sequence number of the grant in its epoch. */
  readonly seq: number;
  /** This field is the count of the machines that the dispatcher can have at one time. */
  readonly slots: number;
}

/** This type is the result of `parseSlotGrant`: the grant, or the list of the problems. */
export type SlotGrantResult = { readonly ok: true; readonly grant: SlotGrant } | { readonly ok: false; readonly problems: readonly string[] };

const FIELDS = ["epoch", "seq", "slots"] as const;
const KEYS: readonly string[] = ["format", ...FIELDS];

/**
 * This function reads the document of a grant.
 *
 * @param value - The parsed JSON of the document
 * @returns The grant, or each problem
 */
export function parseSlotGrant(value: unknown): SlotGrantResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { ok: false, problems: ["The grant is not an object."] };
  const document = value as Readonly<Record<string, unknown>>;
  const problems: string[] = [];
  if (document["format"] !== SLOT_GRANT_FORMAT) problems.push(`The field format is not "${SLOT_GRANT_FORMAT}".`);
  for (const key of Object.keys(document)) if (!KEYS.includes(key)) problems.push(`The grant has the unknown field ${JSON.stringify(key.slice(0, 40))}.`);
  for (const key of FIELDS) {
    const most = key === "slots" ? DISPATCH_CAPACITY_MAX : Number.MAX_SAFE_INTEGER;
    const field = document[key];
    if (typeof field !== "number" || !Number.isInteger(field) || field < 0 || field > most) problems.push(`The field ${key} is not a whole number from 0 to ${String(most)}.`);
  }
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, grant: { epoch: document["epoch"] as number, seq: document["seq"] as number, slots: document["slots"] as number } };
}

/**
 * This type tells what a read of the grant gave:
 *
 * - `new`: a grant with a higher number than the grant that the dispatcher had.
 * - `same`: the grant that the dispatcher had.
 * - `old`: a grant with a lower number, or a different count with the same number. The dispatcher does not follow it.
 * - `silent`: no grant.
 */
export type SlotRead = "new" | "same" | "old" | "silent";

/** This list has each kind of the read of a grant. */
export const SLOT_READS: readonly SlotRead[] = Object.freeze(["new", "same", "old", "silent"]);

/**
 * This function compares a grant with the grant that a dispatcher has. The epoch is before the sequence.
 *
 * @param held - The grant that the dispatcher has, or `null` when it has none
 * @param next - The grant that the dispatcher read
 * @returns `new` when the dispatcher must follow the grant, `same` for the grant that it has, or `old`
 */
export function compareGrant(held: SlotGrant | null, next: SlotGrant): Exclude<SlotRead, "silent"> {
  if (held === null) return "new";
  const order = next.epoch - held.epoch || next.seq - held.seq;
  if (order > 0) return "new";
  return order === 0 && next.slots === held.slots ? "same" : "old";
}

/** This record tells what one pass did with the grant. */
export interface SlotReport {
  /** This field is the grant that the pass followed. It is `null` when the dispatcher read no grant from its start. */
  readonly grant: SlotGrant | null;
  /** This field tells what the read of the pass gave. */
  readonly read: SlotRead;
  /** This field is the count of the machines after the pass. It is `null` when the dispatcher read no list of the provider from its start. */
  readonly used: number | null;
  /** This field tells why the pass did not follow the grant of its read, or it is `null`. The pass does not fail. */
  readonly error: string | null;
}

/**
 * This record is the answer of a dispatcher to its grant. A host that lowers a grant waits for two facts before it uses a slot again.
 * The first is the new number in the field `grant`. The second is a count `used` that fits the new grant.
 */
export interface SlotStatus {
  /** This field is the grant of the last pass that ended. It is `null` before the first grant. */
  readonly grant: SlotGrant | null;
  /** This field is the count of the machines at this time. It is `null` when the dispatcher read no list of the provider from its start. */
  readonly used: number | null;
}

import { isObject, show } from "./policy.ts";
import { isId, parseRunLabel, type RunLabelParts } from "./records.ts";

/** This record has the settings of a dispatcher. */
export interface DispatchSettings {
  /** This field is the first part of the name of each machine. No other runner of the served repositories uses it. */
  readonly prefix: string;
  /** This field is the largest count of machines at one time. */
  readonly capacity: number;
  /** This list has each size class that the provider makes. */
  readonly sizes: readonly string[];
  /** This field is the size class of a job that names no size. It is in the list `sizes`. */
  readonly standard: string;
  /**
   * This optional field is the path of the file of the first list. The dispatcher reads the file at each pass.
   * The runs that the file names get their machines before the other runs. Refer to `parseFirstList`.
   */
  readonly firstFile?: string;
  /**
   * This optional list has the prefix of each other dispatcher that serves the same repositories and sizes.
   * A runner registration of such a prefix with no job counts as one machine of its run that waits for a job.
   * A registration with no connection counts only for the times `make` plus `register` after the first pass that saw it.
   * The dispatcher removes no registration of these prefixes, and it adopts no machine of them.
   */
  readonly peers?: readonly string[];
  /**
   * This optional field is a time in seconds. The dispatcher makes a machine for a job only when it saw the job in the queue for this time.
   * Without it, the dispatcher makes the machine in the first pass that shows the job.
   */
  readonly after?: number;
  /**
   * This optional record has the count of the spares of each size. A spare is a machine that started before its job.
   * A spare uses a free slot: the dispatcher keeps no spare above the capacity or above the grant of the host.
   * The dispatcher needs a provider with the method `spares`.
   */
  readonly spares?: Readonly<Record<string, number>>;
}

/** This text is the format of a document of the settings of a dispatcher. */
export const DISPATCH_SETTINGS_FORMAT = "dispatch-settings/1";

/** This number is the largest capacity of a dispatcher. */
export const DISPATCH_CAPACITY_MAX = 1000;

/** This type is the result of `parseDispatchSettings`: the settings, or the list of the problems. */
export type DispatchSettingsResult =
  | { readonly ok: true; readonly settings: DispatchSettings }
  | { readonly ok: false; readonly problems: readonly string[] };

const PREFIX = /^[a-z][a-z0-9]{0,15}$/;
const SIZE = /^[a-z][a-z0-9-]{0,31}$/;
const SUFFIX = /^[0-9a-f]{8}$/;
const KEYS: readonly string[] = Object.freeze(["format", "prefix", "capacity", "sizes", "standard", "firstFile", "peers", "after", "spares"]);

const isSize = (value: unknown): value is string => typeof value === "string" && SIZE.test(value) && parseRunLabel(value) === null;

/**
 * This function gives the problems of a record of settings. It reads each field of `DispatchSettings`.
 *
 * @param value - The record
 * @returns The problems. The list is empty for valid settings.
 */
export function settingsProblems(value: unknown): string[] {
  if (!isObject(value)) return ["The settings are not an object."];
  const problems: string[] = [];
  const { prefix, capacity, sizes, standard, firstFile, peers, after, spares } = value;
  if (typeof prefix !== "string" || !PREFIX.test(prefix)) {
    problems.push(`The field prefix is not a small letter, then 15 small letters or digits at most: ${show(prefix)}.`);
  }
  if (!isId(capacity) || capacity > DISPATCH_CAPACITY_MAX) {
    problems.push(`The field capacity is not a whole number from 1 to ${DISPATCH_CAPACITY_MAX}: ${show(capacity)}.`);
  }
  const seen = new Set<string>();
  if (!Array.isArray(sizes) || sizes.length === 0) {
    problems.push("The field sizes is not a list with an entry.");
  } else {
    sizes.forEach((entry: unknown, index) => {
      if (!isSize(entry)) {
        problems.push(`The entry ${index} of sizes is not the name of a size, or it is a run label: ${show(entry)}.`);
      } else if (seen.has(entry)) {
        problems.push(`The entry ${index} of sizes is in the list two times: ${show(entry)}.`);
      } else {
        seen.add(entry);
      }
    });
  }
  if (typeof standard !== "string" || !seen.has(standard)) {
    problems.push(`The field standard is not a size of the list sizes: ${show(standard)}.`);
  }
  if (firstFile !== undefined && (typeof firstFile !== "string" || firstFile.trim() === "")) {
    problems.push(`The field firstFile is not the path of a file: ${show(firstFile)}.`);
  }
  if (peers !== undefined && !Array.isArray(peers)) {
    problems.push(`The field peers is not a list: ${show(peers)}.`);
  } else if (peers !== undefined) {
    const others = new Set<string>();
    peers.forEach((entry: unknown, index) => {
      if (typeof entry !== "string" || !PREFIX.test(entry)) {
        problems.push(`The entry ${index} of peers is not a small letter, then 15 small letters or digits at most: ${show(entry)}.`);
      } else if (entry === prefix) {
        problems.push(`The entry ${index} of peers is the prefix of this dispatcher: ${show(entry)}.`);
      } else if (others.has(entry)) {
        problems.push(`The entry ${index} of peers is in the list two times: ${show(entry)}.`);
      } else {
        others.add(entry);
      }
    });
  }
  if (after !== undefined && after !== 0 && !isId(after)) {
    problems.push(`The field after is not a whole number of seconds from 0: ${show(after)}.`);
  }
  if (spares !== undefined && (!isObject(spares) || Array.isArray(spares))) {
    problems.push(`The field spares is not an object: ${show(spares)}.`);
  } else if (spares !== undefined) {
    let sum = 0;
    for (const [size, count] of Object.entries(spares)) {
      if (!seen.has(size)) problems.push(`The field spares names a size that is not in the list sizes: ${show(size)}.`);
      if (isId(count)) sum += count;
      else problems.push(`The count of the spares of the size ${show(size)} is not a whole number from 1: ${show(count)}.`);
    }
    if (isId(capacity) && sum > capacity) problems.push(`The field spares has ${sum} spares. It is more than the capacity ${capacity}.`);
  }
  return problems;
}

/**
 * This function reads a document of the settings of a dispatcher, for example from a JSON file.
 * The document has no default: the operator gives each field. Only the fields `firstFile`, `peers`, `after` and `spares` are optional.
 *
 * @param value - The value of the document
 * @returns The settings, or the list of the problems
 */
export function parseDispatchSettings(value: unknown): DispatchSettingsResult {
  if (!isObject(value)) return { ok: false, problems: ["The document is not an object."] };
  const problems: string[] = [];
  if (value["format"] !== DISPATCH_SETTINGS_FORMAT) {
    problems.push(`The field format is not "${DISPATCH_SETTINGS_FORMAT}".`);
  }
  for (const key of Object.keys(value)) {
    if (!KEYS.includes(key)) problems.push(`The document has the unknown field ${show(key)}.`);
  }
  problems.push(...settingsProblems(value));
  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    settings: Object.freeze({
      prefix: value["prefix"] as string,
      capacity: value["capacity"] as number,
      sizes: Object.freeze([...(value["sizes"] as string[])]),
      standard: value["standard"] as string,
      ...(value["firstFile"] === undefined ? {} : { firstFile: value["firstFile"] as string }),
      ...(value["peers"] === undefined ? {} : { peers: Object.freeze([...(value["peers"] as string[])]) }),
      ...(value["after"] === undefined ? {} : { after: value["after"] as number }),
      ...(value["spares"] === undefined ? {} : { spares: Object.freeze({ ...(value["spares"] as Record<string, number>) }) }),
    }),
  };
}

/**
 * This function gives the name of a machine: `<prefix>-<id of the run>-<try>-<suffix>`.
 * The runner of the machine has the same name.
 *
 * @param prefix - The prefix of the settings
 * @param run - The id of the run and the number of its try
 * @param suffix - 8 digits of base 16, in small letters. It makes the name different from each other name of the run.
 * @returns The name
 * @throws RangeError when a part is not valid
 */
export function machineName(prefix: string, run: RunLabelParts, suffix: string): string {
  if (typeof prefix !== "string" || !PREFIX.test(prefix)) throw new RangeError("The prefix of a machine name is not valid.");
  if (!isId(run.runId) || !isId(run.runAttempt)) {
    throw new RangeError("A machine name needs the id of the run and the number of its try, each a whole number from 1.");
  }
  if (typeof suffix !== "string" || !SUFFIX.test(suffix)) {
    throw new RangeError("The suffix of a machine name is not 8 digits of base 16 in small letters.");
  }
  return `${prefix}-${run.runId}-${run.runAttempt}-${suffix}`;
}

/**
 * This function reads the name of a machine. Each name that it reads is a name that `machineName` gives for the prefix.
 * The dispatcher uses it to find its runner registrations.
 *
 * @param prefix - The prefix of the settings
 * @param name - The name of a machine or of a runner
 * @returns The id of the run and the number of its try, or `null` when the name is not a name of this dispatcher
 */
export function parseMachineName(prefix: string, name: string): RunLabelParts | null {
  if (typeof prefix !== "string" || typeof name !== "string" || !PREFIX.test(prefix)) return null;
  const parts = name.split("-");
  if (parts.length !== 4 || parts[0] !== prefix || !SUFFIX.test(parts[3] ?? "")) return null;
  return parseRunLabel(`run-${parts[1]}-${parts[2]}`);
}

/**
 * This function reads the name of a machine of a peer: a name that `machineName` gives for a prefix of the field `peers`.
 *
 * @param settings - The settings of the dispatcher
 * @param name - The name of a machine or of a runner
 * @returns The id of the run and the number of its try, or `null` when the name is not a name of a peer
 */
export function parsePeerName(settings: DispatchSettings, name: string): RunLabelParts | null {
  for (const prefix of settings.peers ?? []) {
    const parts = parseMachineName(prefix, name);
    if (parts !== null) return parts;
  }
  return null;
}

/**
 * This function gives the size class that the labels of a job ask for.
 * A job that the dispatcher serves names the run label, and one size of the settings at most.
 *
 * @param settings - The settings of the dispatcher
 * @param label - The run label of the run of the job
 * @param labels - The labels of the job
 * @returns The size, or `null` when the job names no run label or a label that the dispatcher does not serve
 */
export function sizeOfLabels(settings: DispatchSettings, label: string, labels: readonly string[]): string | null {
  if (!Array.isArray(labels) || !labels.includes(label)) return null;
  const others = [...new Set(labels.filter((each: unknown) => each !== label))];
  if (others.length === 0) return settings.standard;
  const named: unknown = others[0];
  return others.length === 1 && typeof named === "string" && settings.sizes.includes(named) ? named : null;
}

/**
 * This function gives the labels of the runner of a machine: the run label and the size.
 * A runner with these labels takes each job of its run that names its size, or no size.
 *
 * @param label - The run label
 * @param size - The size class of the machine
 * @returns The labels
 */
export function runnerLabels(label: string, size: string): readonly string[] {
  return [label, size];
}

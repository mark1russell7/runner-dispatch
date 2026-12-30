import { foldName, isId, sameName, type RunRecord } from "./records.ts";

/**
 * This type is a trusted account that the rules trust only for some events.
 * An example is a bot that opens pull requests, but that must not start a run in a different way.
 */
export interface LimitedActor {
  /** This field is the name of the account. */
  readonly name: string;
  /** This list has the events that the account can start. Each event is also in the list `events` of the rules. */
  readonly events: readonly string[];
}

/** This type is one entry of the trusted accounts. A name alone is an account that the rules trust for each event of the rules. */
export type TrustedActor = string | LimitedActor;

/**
 * This type has the trust rules of a dispatcher, as data.
 * A run is trusted only when each list permits it. An empty list permits no run.
 */
export interface TrustRules {
  /** This list has the served repositories, each as `owner/name`. */
  readonly repositories: readonly string[];
  /** This list has the events that can start a trusted run, for example `push`. */
  readonly events: readonly string[];
  /** This list has the trusted accounts, each as a name, or as a name with the events that the account can start. */
  readonly actors: readonly TrustedActor[];
}

/** This constant is the format id of a document of trust rules. */
export const TRUST_RULES_FORMAT = "trust-rules/1";

/**
 * This list has the events that the policy refuses, also when the rules list them.
 * A run of these events has the repository as its head repository, but its input comes from outside.
 */
export const OUTSIDE_INPUT_EVENTS: readonly string[] = Object.freeze(["pull_request_target", "workflow_run"]);

/** This type names the rule that refused a run. */
export type RefusalRule =
  | "record"
  | "repository"
  | "event"
  | "outside-input-event"
  | "head-repository"
  | "actor"
  | "triggering-actor";

/** This type is one reason that a run is not trusted. */
export interface Refusal {
  /** This field is the rule that refused the run. */
  readonly rule: RefusalRule;
  /** This field tells the reason in one sentence, for a log. */
  readonly text: string;
}

/** This type is the answer of the policy for one run. */
export interface Decision {
  /** This field is `true` only when no rule refused the run. */
  readonly trusted: boolean;
  /** This list has each rule that refused the run. It is empty for a trusted run. */
  readonly refusals: readonly Refusal[];
}

/** This type is the result of a read of a document of trust rules. */
export type TrustRulesResult =
  | { readonly ok: true; readonly rules: TrustRules }
  | { readonly ok: false; readonly problems: readonly string[] };

const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/;
const EVENT = /^[a-z][a-z_]*$/;
const ACTOR = /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\[bot\])?$/;
const SHOWN_LENGTH = 120;

/** This function tells if a value is an object that is not a list. The other modules of the package use it. */
export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** This function tells if a value is the name of a repository, as `owner/name`. The other modules of the package use it. */
export function isRepositoryName(value: unknown): value is string {
  return typeof value === "string" && REPOSITORY.test(value);
}

function isName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** This function gives the entries of a list of the rules. A value that is not a list gives no entry. */
function entries(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

/** This function gives the name of an entry of the trusted accounts. The other modules of the package use it. */
export function actorName(actor: TrustedActor): string {
  return typeof actor === "string" ? actor : actor.name;
}

/** This function tells if an entry of the trusted accounts names an account. */
function namesActor(entry: unknown, actor: unknown): boolean {
  return sameName(isObject(entry) ? entry["name"] : entry, actor);
}

/** This function tells if an entry of the trusted accounts permits an event. A name alone permits each event. */
function permitsEvent(entry: unknown, event: unknown): boolean {
  return !isObject(entry) || entries(entry["events"]).includes(event);
}

/**
 * This function shows a value of a record in a sentence.
 * It keeps the text short, and it writes each character that is not printable ASCII as an escape.
 * Thus a name from outside cannot change the lines of a log.
 * The other modules of the package use it.
 */
export function show(value: unknown): string {
  if (typeof value === "string") {
    return JSON.stringify(value.slice(0, SHOWN_LENGTH)).replace(
      /[^ -~]/g,
      (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
  }
  if (value === null) return "null";
  return `a value of the type ${typeof value}`;
}

/**
 * This function decides if a run is trusted. A run is trusted only when all of these are true:
 *
 * - The record is complete.
 * - The repository is in the list of the served repositories.
 * - The event is in the list of the events, and it is not an event of `OUTSIDE_INPUT_EVENTS`.
 * - The head repository is the repository. Thus a run from a fork is not trusted.
 * - The actor of the run and the actor of this try are in the list of the trusted accounts.
 * - An account with a list of events starts only a run of these events.
 *
 * The function does not read a label, because a fork can write each label.
 * It does not throw: a record or rules with a bad shape give a run that is not trusted.
 *
 * @param rules - The trust rules
 * @param run - The record that GitHub keeps of the run
 * @returns The decision, with each rule that refused the run
 */
export function decide(rules: TrustRules, run: RunRecord): Decision {
  const refusals: Refusal[] = [];
  const refuse = (rule: RefusalRule, text: string): void => {
    refusals.push({ rule, text });
  };
  const record: Record<string, unknown> = isObject(run) ? run : {};
  const lists: Record<string, unknown> = isObject(rules) ? rules : {};
  const { repository, event, headRepository, actor, triggeringActor } = record;

  if (!isObject(run)) refuse("record", "The record of the run is not an object.");
  for (const field of ["repository", "event", "actor", "triggeringActor"]) {
    if (!isName(record[field])) refuse("record", `The field ${field} of the record is not a text with a character.`);
  }
  for (const field of ["runId", "runAttempt"]) {
    if (!isId(record[field])) refuse("record", `The field ${field} of the record is not a whole number from 1.`);
  }
  if (headRepository !== null && typeof headRepository !== "string") {
    refuse("record", "The field headRepository of the record is not a text and not null.");
  }

  if (!entries(lists["repositories"]).some((entry) => sameName(entry, repository))) {
    refuse("repository", `The repository ${show(repository)} is not in the list of the served repositories.`);
  }
  if (!isName(event) || !entries(lists["events"]).includes(event)) {
    refuse("event", `The event ${show(event)} is not in the list of the events.`);
  }
  if (isName(event) && OUTSIDE_INPUT_EVENTS.includes(event)) {
    refuse("outside-input-event", `The event ${show(event)} brings input from outside the repository.`);
  }
  if (!sameName(headRepository, repository)) {
    refuse("head-repository", `The head repository ${show(headRepository)} is not the repository ${show(repository)}.`);
  }
  const vouch = (rule: RefusalRule, account: unknown, label: string): void => {
    const named = entries(lists["actors"]).filter((entry) => namesActor(entry, account));
    if (named.length === 0) refuse(rule, `${label} is not in the list of the trusted accounts.`);
    else if (!named.some((entry) => permitsEvent(entry, event))) refuse(rule, `${label} is not trusted for the event ${show(event)}.`);
  };
  vouch("actor", actor, `The actor ${show(actor)}`);
  vouch("triggering-actor", triggeringActor, `The actor ${show(triggeringActor)} of this try`);
  return { trusted: refusals.length === 0, refusals };
}

/**
 * This function gives the trust rules that are left for the runs of one event.
 * The result has only this event, and it has each trusted account as a name alone.
 * It permits a run of the event exactly when the rules permit it, and it permits no run of a different event.
 *
 * The dispatcher sends these rules to a machine. Thus a machine trusts no more than its run needs.
 * A check on the machine that does not know the type `LimitedActor` can read them too.
 *
 * @param rules - The trust rules
 * @param event - The event of the run
 * @returns The rules for the event. They permit no run when the rules do not list the event.
 */
export function rulesOfEvent(rules: TrustRules, event: string): TrustRules & { readonly actors: readonly string[] } {
  return {
    repositories: rules.repositories,
    events: rules.events.filter((each) => each === event),
    actors: rules.actors.filter((actor) => permitsEvent(actor, event)).map(actorName),
  };
}

/**
 * This function reads a document of trust rules, for example from a JSON file.
 * It reports each problem of the document, so that a wrong key or a wrong name does not change the rules silently.
 *
 * @param value - The document: an object with `format`, `repositories`, `events` and `actors`
 * @returns The rules, or the list of the problems
 */
export function parseTrustRules(value: unknown): TrustRulesResult {
  if (!isObject(value)) return { ok: false, problems: ["The document is not an object."] };
  const problems: string[] = [];
  if (value["format"] !== TRUST_RULES_FORMAT) {
    problems.push(`The field format is not "${TRUST_RULES_FORMAT}".`);
  }
  const known = ["format", "repositories", "events", "actors"];
  for (const key of Object.keys(value)) {
    if (!known.includes(key)) problems.push(`The document has the unknown field ${show(key)}.`);
  }

  /** This function reads the entries of a list. A list in a different entry has its place in the name `key`. */
  const list = (raw: unknown, key: string, shape: RegExp, fold: boolean): readonly string[] => {
    if (!Array.isArray(raw)) {
      problems.push(`The field ${key} is not a list.`);
      return [];
    }
    const result: string[] = [];
    const seen = new Set<string>();
    raw.forEach((entry: unknown, index) => {
      if (typeof entry !== "string" || !shape.test(entry)) {
        problems.push(`The entry ${index} of ${key} is not valid: ${show(entry)}.`);
        return;
      }
      const id = fold ? foldName(entry) : entry;
      if (seen.has(id)) {
        problems.push(`The entry ${index} of ${key} is in the list two times: ${show(entry)}.`);
        return;
      }
      seen.add(id);
      result.push(entry);
    });
    return result;
  };

  const repositories = list(value["repositories"], "repositories", REPOSITORY, true);
  const events = list(value["events"], "events", EVENT, false);
  const written: readonly unknown[] = entries(value["actors"]);
  const names = list(
    Array.isArray(value["actors"]) ? written.map((entry) => (isObject(entry) ? entry["name"] : entry)) : value["actors"],
    "actors",
    ACTOR,
    true,
  );
  const limits = new Map<string, readonly string[]>();
  written.forEach((entry, index) => {
    if (!isObject(entry)) return;
    const place = `actors[${index}]`;
    for (const key of Object.keys(entry)) {
      if (key !== "name" && key !== "events") problems.push(`The field ${place} has the unknown field ${show(key)}.`);
    }
    const own = list(entry["events"], `${place}.events`, EVENT, false);
    if (Array.isArray(entry["events"]) && entry["events"].length === 0) {
      problems.push(`The field ${place}.events is empty. Thus the account can start no run.`);
    }
    for (const event of own) {
      if (!events.includes(event)) problems.push(`The event "${event}" of ${place} is not in the list of the events.`);
    }
    if (typeof entry["name"] === "string") limits.set(entry["name"], own);
  });
  const actors = names.map((name): TrustedActor => {
    const own = limits.get(name);
    return own === undefined ? name : Object.freeze({ name, events: Object.freeze([...own]) });
  });
  for (const event of events) {
    if (OUTSIDE_INPUT_EVENTS.includes(event)) {
      problems.push(`The event "${event}" is in the list of the events, but the policy refuses it for each run.`);
    }
  }
  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    rules: {
      repositories: Object.freeze([...repositories]),
      events: Object.freeze([...events]),
      actors: Object.freeze([...actors]),
    },
  };
}

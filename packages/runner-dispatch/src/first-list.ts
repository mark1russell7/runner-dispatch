import { isRepositoryName } from "./policy.ts";
import { isId, sameName, type RunRecord } from "./records.ts";

/** This record is one good line of a first list: a repository, and one branch or one run of it. */
export interface FirstEntry {
  /** This field is the number of the line in the text. The first number is 1. */
  readonly line: number;
  /** This field is the repository of the line, as `owner/name`. */
  readonly repository: string;
  /** This field is the head branch that the line names, or `null` for a line that names a run. */
  readonly branch: string | null;
  /** This field is the id of the run that the line names, or `null` for a line that names a branch. */
  readonly runId: number | null;
}

/** This record is a first list: its good lines, and the count of its bad lines. */
export interface FirstList {
  /** This list has each good line, in the order of the text. */
  readonly entries: readonly FirstEntry[];
  /** This field is the count of the lines that the reader skipped because they are not valid. */
  readonly bad: number;
}

const RUN_ID = /^[1-9][0-9]{0,15}$/;
const BRANCH = "branch:";
const RUN = "run:";

/** This function reads one line with no space at its ends. It gives `null` for a bad line. */
function readLine(text: string, line: number): FirstEntry | null {
  const [repository, target, ...more] = text.split(/\s+/);
  if (!isRepositoryName(repository) || target === undefined || more.length > 0) return null;
  if (target.startsWith(BRANCH)) {
    const branch = target.slice(BRANCH.length);
    return branch === "" ? null : { line, repository, branch, runId: null };
  }
  if (!target.startsWith(RUN)) return null;
  const digits = target.slice(RUN.length);
  const runId = Number(digits);
  return RUN_ID.test(digits) && isId(runId) ? { line, repository, branch: null, runId } : null;
}

/**
 * This function reads the text of a first list. The runs that the list names get their machines before the other runs.
 *
 * - A line is `owner/name branch:<name>` or `owner/name run:<id>`. Spaces and tabs separate the two parts.
 * - The reader skips an empty line and a line that starts with `#`.
 * - The reader also skips a bad line, and it counts the line. Thus a bad line does not stop a pass.
 *
 * @param text - The text of the list
 * @returns The good lines, and the count of the bad lines
 */
export function parseFirstList(text: string): FirstList {
  const entries: FirstEntry[] = [];
  let bad = 0;
  text.split("\n").forEach((raw, index) => {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) return;
    const entry = readLine(line, index + 1);
    if (entry === null) bad += 1;
    else entries.push(entry);
  });
  return { entries, bad };
}

/**
 * This function gives the number of the first line that names a run.
 * A name of a repository has no case. A name of a branch has case, as in git.
 *
 * @param entries - The good lines of a first list, in their order
 * @param run - The record of the run
 * @returns The number of the line, or `null` when no line names the run
 */
export function firstLineOf(entries: readonly FirstEntry[], run: Pick<RunRecord, "repository" | "runId" | "headBranch">): number | null {
  const found = entries.find(
    (each) => sameName(each.repository, run.repository) && (each.runId === null ? each.branch === run.headBranch : each.runId === run.runId),
  );
  return found?.line ?? null;
}

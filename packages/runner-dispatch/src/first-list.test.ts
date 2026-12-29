import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { firstLineOf, parseFirstList, type FirstEntry } from "./first-list.ts";

const branch = (line: number, name: string, repository = "octo/app"): FirstEntry => ({ line, repository, branch: name, runId: null });
const run = (line: number, runId: number, repository = "octo/app"): FirstEntry => ({ line, repository, branch: null, runId });

describe("parseFirstList", () => {
  const rows: readonly (readonly [string, string, readonly FirstEntry[], number])[] = [
    ["an empty text", "", [], 0],
    ["empty lines and comments", "\n  \n# octo/app run:1\n  # a note\n", [], 0],
    ["a branch and a run", "octo/app branch:fix/site\nocto/app run:42\n", [branch(1, "fix/site"), run(2, 42)], 0],
    ["the number of a line after a comment and a bad line", "# first\nbad\nocto/app run:42", [run(3, 42)], 1],
    ["line breaks of Windows, tabs and spaces", "  octo/app\tbranch:main \r\nocto/app   run:7\r\n", [branch(1, "main"), run(2, 7)], 0],
    ["a branch with a colon and a hash in its name", "octo/app branch:run:7#x", [branch(1, "run:7#x")], 0],
  ];
  for (const [name, text, entries, bad] of rows) {
    it(`reads ${name}`, () => {
      expect(parseFirstList(text)).toEqual({ entries, bad });
    });
  }

  const bad: readonly string[] = [
    "octo/app",
    "octo branch:main",
    "branch:main",
    "octo/app main",
    "octo/app branch:",
    "octo/app branch: main",
    "octo/app branch:main # a note",
    "octo/app Branch:main",
    "octo/app run:",
    "octo/app run:0",
    "octo/app run:042",
    "octo/app run:1.5",
    "octo/app run:1e3",
    "octo/app run:-1",
    "octo/app run:9999999999999999",
    "../app run:42",
  ];
  for (const line of bad) {
    it(`skips and counts the bad line ${JSON.stringify(line)}, and keeps the lines around it`, () => {
      expect(parseFirstList(`octo/app run:1\n${line}\nocto/app run:2`)).toEqual({ entries: [run(1, 1), run(3, 2)], bad: 1 });
    });
  }

  it("throws for no text, and counts each line one time", async () => {
    const part = fc.oneof(fc.constantFrom("octo/app", "branch:", "run:", "main", "7", " ", "\t", "#", "\r"), fc.string({ maxLength: 8 }));
    const line = fc.array(part, { maxLength: 5 }).map((parts) => parts.join("").replaceAll("\n", ""));
    await fc.assert(
      fc.property(fc.array(line, { maxLength: 8 }), (lines) => {
        const { entries, bad: count } = parseFirstList(lines.join("\n"));
        const used = lines.filter((each) => each.trim() !== "" && !each.trim().startsWith("#"));
        expect(entries.length + count).toBe(used.length);
      }),
      { numRuns: 1000 },
    );
  });
});

describe("firstLineOf", () => {
  const entries = [run(2, 42), branch(3, "main"), branch(5, "fix"), run(6, 7, "octo/lib"), branch(8, "main")];
  const rows: readonly (readonly [string, { repository: string; runId: number; headBranch?: string }, number | null])[] = [
    ["a run by its id", { repository: "octo/app", runId: 42 }, 2],
    ["a run by its branch", { repository: "octo/app", runId: 1, headBranch: "fix" }, 5],
    ["the first of two lines", { repository: "octo/app", runId: 42, headBranch: "fix" }, 2],
    ["the first of two equal lines", { repository: "octo/app", runId: 1, headBranch: "main" }, 3],
    ["a repository with a different case", { repository: "Octo/App", runId: 42 }, 2],
    ["a branch with a different case", { repository: "octo/app", runId: 1, headBranch: "Main" }, null],
    ["an id in a different repository", { repository: "octo/lib", runId: 42 }, null],
    ["a branch in a different repository", { repository: "octo/lib", runId: 1, headBranch: "main" }, null],
    ["a run with no branch", { repository: "octo/app", runId: 1 }, null],
  ];
  for (const [name, record, line] of rows) {
    it(`gives ${String(line)} for ${name}`, () => {
      expect(firstLineOf(entries, record)).toBe(line);
    });
  }
});

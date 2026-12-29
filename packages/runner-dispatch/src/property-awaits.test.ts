import { join } from "node:path";
import { unawaitedProperties } from "@mark1russell7/rigor-testkit/awaits";
import { expect, it } from "vitest";

/** The count of the calls that run a property in the packages. A change that adds a property can raise it, and a change that removes one lowers it. */
const FLOOR = 102;

it("code waits for each property test of the packages", () => {
  const { calls, lost } = unawaitedProperties(join(import.meta.dirname, "../.."));
  expect(lost).toEqual([]);
  expect(calls).toBeGreaterThanOrEqual(FLOOR);
  // One test parses each source file, so the default limit of 5 seconds is too near on a loaded runner
}, 30_000);

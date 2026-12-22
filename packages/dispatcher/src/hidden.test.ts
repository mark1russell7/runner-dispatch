import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { restGitHubApi } from "./cli.ts";
import { hiddenTexts, NEW_TEXTS_MAX, withoutSecret } from "./hidden.ts";

const SECRET = "ghs_0123456789abcdef0123456789abcdef";

describe("hiddenTexts", () => {
  it("keeps the secrets of the environment, and only the newest secrets of the program", () => {
    const hidden = hiddenTexts(["fixed"]);
    for (let index = 0; index <= NEW_TEXTS_MAX; index += 1) hidden.add(`new-${String(index)}`);
    const list = hidden.list();
    expect(list.length).toBe(NEW_TEXTS_MAX + 1);
    expect(list.slice(0, 2)).toEqual(["fixed", "new-1"]);
    expect(list.at(-1)).toBe(`new-${String(NEW_TEXTS_MAX)}`);
  });
});

describe("withoutSecret", () => {
  it("gives the same error when it does not have the secret", () => {
    const error = new DOMException("The operation was aborted.", "AbortError");
    expect(withoutSecret(error, SECRET)).toBe(error);
    expect(withoutSecret(error, "")).toBe(error);
  });

  it.each([
    ["the text", new TypeError(`No answer for ${SECRET}.`), "No answer for [secret]."],
    ["the cause", new TypeError("fetch failed", { cause: new Error(`Bad header Bearer ${SECRET}`) }), "fetch failed"],
    ["a field", Object.assign(new TypeError("fetch failed"), { headers: { authorization: `Bearer ${SECRET}` } }), "fetch failed"],
  ])("removes the secret from %s of an error, and keeps the name", (_where, error, text) => {
    const clean = withoutSecret(error, SECRET) as Error;
    expect([clean.name, clean.message]).toEqual(["TypeError", text]);
    expect(inspect(clean, { depth: 8 })).not.toContain(SECRET);
  });

  it("cleans the errors of the transport for the token of the environment too", async () => {
    const api = restGitHubApi({
      token: SECRET,
      baseUrl: "https://api.github.com",
      transport: (exchange) => Promise.reject(new Error(`No answer for ${exchange.headers["authorization"] ?? ""}.`)),
    });
    const failed = await api.request({ method: "GET", path: "/repos/octo/app", query: {}, body: null }, new AbortController().signal).catch((error: unknown) => error);
    expect((failed as Error).message).toContain("[secret]");
    expect(inspect(failed, { depth: 8 })).not.toContain(SECRET);
  });
});

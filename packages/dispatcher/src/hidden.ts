/**
 * The texts that no output can have. A program with a GitHub App makes new secrets while it operates: each JWT and each token.
 */
import { inspect } from "node:util";
import { redactSecrets } from "@mark1russell7/text/redact";

/** This constant is the most new texts that the list keeps. A text that leaves the list is a token or a JWT after its end. */
export const NEW_TEXTS_MAX = 64;

/** This record is the list of the texts that no output can have. */
export interface HiddenTexts {
  /** This function adds a new secret of the program. The oldest new secret leaves the list when the list is full. */
  add(text: string): void;
  /** This function gives each text of the list. */
  list(): readonly string[];
}

/**
 * This function makes the list of the texts that no output can have.
 *
 * @param fixed - The secrets of the environment. They do not leave the list.
 * @returns The list
 */
export function hiddenTexts(fixed: readonly string[]): HiddenTexts {
  const added: string[] = [];
  return {
    add(text) {
      added.push(text);
      if (added.length > NEW_TEXTS_MAX) added.shift();
    },
    list: () => [...fixed, ...added],
  };
}

/**
 * This function removes a secret from an error. A caller can cut the text of an error, and no list finds a part of a secret.
 * Thus the secret leaves the error at its source.
 *
 * @param error - The error
 * @param secret - The secret
 * @returns The same error when it does not have the secret. Else the result is a new error with the name and the clean text, and with no cause.
 */
export function withoutSecret(error: unknown, secret: string): unknown {
  if (secret === "" || !inspect(error, { depth: 8, maxStringLength: null, maxArrayLength: null }).includes(secret)) return error;
  const clean = new Error(redactSecrets(error instanceof Error ? error.message : String(error), [secret]));
  if (error instanceof Error) clean.name = error.name;
  return clean;
}

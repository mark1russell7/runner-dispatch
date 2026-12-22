import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KEY_FILE_MAX, readKeyFile } from "./key-file.ts";

let folder = "";
beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "runner-dispatch-key-"));
});
afterAll(() => rm(folder, { recursive: true }));

/** This function writes a file with a mode. */
const put = async (name: string, mode: number, text = "SECRET-KEY"): Promise<string> => {
  const path = join(folder, name);
  await writeFile(path, text);
  await chmod(path, mode);
  return path;
};

describe.skipIf(process.platform === "win32")("readKeyFile", () => {
  it.each([0o600, 0o400])("reads a file of its owner with the mode %o", async (mode) => {
    expect(await readKeyFile(await put(`own-${mode}`, mode))).toBe("SECRET-KEY");
  });

  it.each([0o640, 0o604, 0o620, 0o602, 0o610, 0o644, 0o666])("refuses a file with the mode %o, and tells no text of the file", async (mode) => {
    const path = await put(`open-${mode}`, mode);
    const error = await readKeyFile(path).catch((reason: unknown) => reason as Error);
    expect(String(error)).toBe(`KeyFileError: Others than its owner have access to it: its mode is 0${mode.toString(8)}. Set the mode 0600.`);
  });

  it("examines the file of a link, not the link", async () => {
    const link = join(folder, "link");
    await symlink(await put("target", 0o644), link);
    await expect(readKeyFile(link)).rejects.toThrow("its mode is 0644");
  });

  it("reads a credential of systemd with the read access of the group, only from the folder of the credentials", async () => {
    const path = await put("credential", 0o440);
    expect(await readKeyFile(path, folder)).toBe("SECRET-KEY");
    expect(await readKeyFile(path, `${folder}/`)).toBe("SECRET-KEY");
    await expect(readKeyFile(path)).rejects.toThrow("its mode is 0440");
    await expect(readKeyFile(path, "")).rejects.toThrow("its mode is 0440");
    await expect(readKeyFile(path, tmpdir())).rejects.toThrow("its mode is 0440");
    await expect(readKeyFile(await put("open-credential", 0o444), folder)).rejects.toThrow("its mode is 0444");
    await expect(readKeyFile(await put("group-writes", 0o460), folder)).rejects.toThrow("its mode is 0460");
  });

  it("does not examine the mode on Windows", async () => {
    expect(await readKeyFile(await put("windows", 0o666), undefined, "win32")).toBe("SECRET-KEY");
  });

  it("refuses a folder and a large file, and gives the error of a file that is not there", async () => {
    const path = join(folder, "folder");
    await mkdir(path, { mode: 0o700 });
    await expect(readKeyFile(path)).rejects.toThrow("It is not a file.");
    await expect(readKeyFile(await put("large", 0o600, "x".repeat(KEY_FILE_MAX + 1)))).rejects.toThrow("bytes");
    await expect(readKeyFile(join(folder, "missing"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

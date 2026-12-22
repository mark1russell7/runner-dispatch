/**
 * The file of the private key of a GitHub App. Only its owner can have access to the file.
 */
import { open } from "node:fs/promises";
import { dirname, resolve } from "node:path";

/** This constant is the most bytes of a key file. A key of 4,096 bits has approximately 3,300 bytes. */
export const KEY_FILE_MAX = 65_536;

/** This error tells that a key file is not safe or is not a key file. Its text has no text of the file. */
export class KeyFileError extends Error {
  override readonly name = "KeyFileError";
}

/** This constant is the access of the group and of the others in the mode of a file. */
const NOT_THE_OWNER = 0o077;

/** This constant is the read access of the group in the mode of a file. */
const GROUP_READ = 0o040;

/**
 * This function reads the private key of a GitHub App from its file. It refuses a file that others than the owner can use.
 *
 * - The function examines the open file, thus the file cannot change between the check and the read.
 * - A credential of systemd can show the read access of the group. The mode then shows the mask of an ACL for the user of the service.
 *   Thus a file directly in the folder of the credentials can have that access.
 * - On Windows the mode tells nothing about the access. There the function does not examine it.
 *
 * @param path - The path of the file
 * @param credentials - The folder of the credentials of systemd, from the variable `CREDENTIALS_DIRECTORY`
 * @param platform - The platform. The default is the platform of the process.
 * @returns The text of the file
 * @throws KeyFileError when the file is not safe. An error of the file system goes on.
 */
export async function readKeyFile(path: string, credentials?: string, platform: NodeJS.Platform = process.platform): Promise<string> {
  const file = await open(path, "r");
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new KeyFileError("It is not a file.");
    if (info.size > KEY_FILE_MAX) throw new KeyFileError(`It has more than ${String(KEY_FILE_MAX)} bytes.`);
    if (platform !== "win32") {
      const fromSystemd = credentials !== undefined && credentials !== "" && dirname(resolve(path)) === resolve(credentials);
      if ((info.mode & NOT_THE_OWNER & ~(fromSystemd ? GROUP_READ : 0)) !== 0) {
        throw new KeyFileError(`Others than its owner have access to it: its mode is ${(info.mode & 0o777).toString(8).padStart(4, "0")}. Set the mode 0600.`);
      }
    }
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

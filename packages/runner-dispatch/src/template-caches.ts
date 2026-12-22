/**
 * The caches of the template: the packages of the lockfiles, the browsers of Playwright and the Docker images.
 *
 * A job on a clone then downloads only what its lockfile added after the build of the template. The caches are input
 * data, thus this package names no repository. A build with no caches makes the same template as before.
 *
 * A user with no rights gets the packages and the browsers. Thus no program of a package starts as the user of the jobs
 * during the build. The user with no rights is gone at the end of the build.
 */
import { MACHINE_LAYOUT } from "./machine.ts";
import { isObject } from "./policy.ts";
import { REQUEST_ATTRIBUTES, sendInSpan } from "./request-span.ts";
import type { Argv, CommandResult, GuestFile, GuestStep, SmokeCheck, VersionedDownload } from "./template.ts";

/** This constant is the format of a file of the caches. */
export const TEMPLATE_CACHES_FORMAT = "template-caches/1";

/** This type is a browser that Playwright can install. */
export type CacheBrowser = "chromium" | "firefox" | "webkit";

const BROWSERS: readonly CacheBrowser[] = Object.freeze(["chromium", "firefox", "webkit"] as const);

/** This record has the caches of a template, and the two local servers that hold the downloads of the jobs. */
export interface TemplateCaches {
  /** This field has the `https` URL of each `pnpm-lock.yaml`. The store of pnpm gets the packages of each. A URL has no name, no password and no query, because the log shows it. */
  readonly lockfiles: readonly string[];
  /** This field has the browsers that the Playwright of each lockfile installs. The version of the browser comes from the lockfile. */
  readonly browsers: readonly CacheBrowser[];
  /** This field has the Docker images, for example `postgres:18`. A list with an image puts Docker in the template. */
  readonly images: readonly string[];
  /** This optional field is the URL of an npm registry on the local network. The jobs read each package from it, thus it must be on when a job starts. */
  readonly npmProxy?: string;
  /** This optional field is the URL of a mirror of Docker Hub on the local network. It puts Docker in the template. Docker asks Docker Hub when the mirror does not answer. */
  readonly dockerMirror?: string;
}

/** This constant is the time that each command of the caches gets, in seconds. */
const LIMIT = 1800;
/** This constant is the largest size of a lockfile, in bytes. */
const LOCKFILE_BYTES = 20_000_000;

const CACHE_USER = "runner-cache";
const CACHE_HOME = "/var/cache/runner-dispatch";
const PNPM_FOLDER = "/opt/runner-dispatch-pnpm";
const PNPM = `${PNPM_FOLDER}/package/pnpm`;
const NEW_STORE = `${CACHE_HOME}/store`;
const NEW_BROWSERS = `${CACHE_HOME}/ms-playwright`;
const HOME = `/home/${MACHINE_LAYOUT.user}`;
/** This constant is the store of pnpm of the user of the jobs. */
export const PNPM_STORE: string = `${HOME}/.local/share/pnpm/store`;
/** This constant is the folder of the browsers of Playwright of the user of the jobs. It is the default folder of Playwright. */
export const BROWSER_CACHE: string = `${HOME}/.cache/ms-playwright`;

const PNPM_VERSION = "12.29.0";

/** This constant is the pnpm that fills the store. It is gone at the end of the build, and a job brings its own pnpm. The hash is the integrity of the registry. */
export const PNPM_DOWNLOAD: VersionedDownload = Object.freeze({
  version: PNPM_VERSION,
  url: `https://registry.npmjs.org/@pnpm/exe.linux-x64/-/exe.linux-x64-${PNPM_VERSION}.tgz`,
  algorithm: "sha512",
  digest:
    "983aee2829ac194aa37dd3e7f14b84f1ffc0cb33a73388ce39c57e6e23255304d9d899e6649db3d099f46acccdc5a322051ee7a7ca8abd4abe869fb31d86d341",
});

/** This constant has the packages of Debian for Docker. The command `docker` is a package of its own in Debian 13. */
export const DOCKER_PACKAGES: readonly string[] = Object.freeze(["docker.io", "docker-cli", "docker-buildx", "docker-compose"]);

const IMAGE = /^[a-z0-9][A-Za-z0-9._/:@-]{0,254}$/;

/** This pattern is an http or https URL with a host, an optional port and an optional path. It has no name, no password, no query and no fragment. */
const PLAIN_URL = /^(https?):\/\/(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:]+\])(?::\d{1,5})?(\/[^\s?#@\\]*)?$/;

/**
 * This function gives the problems of the caches.
 *
 * @param caches - The caches
 * @returns The problems. The list is empty for valid caches.
 */
export function cacheProblems(caches: TemplateCaches): string[] {
  const problems: string[] = [];
  for (const text of caches.lockfiles) {
    if (PLAIN_URL.exec(text)?.[1] !== "https") problems.push("A lockfile is not an https URL with no name, no password and no query.");
  }
  for (const browser of caches.browsers) {
    if (!BROWSERS.includes(browser)) problems.push(`The browser ${JSON.stringify(browser)} is not one of ${BROWSERS.join(", ")}.`);
  }
  if (caches.browsers.length > 0 && caches.lockfiles.length === 0) problems.push("The browsers need a lockfile, because its Playwright installs them.");
  for (const image of caches.images) if (!IMAGE.test(image)) problems.push(`The image ${JSON.stringify(image)} is not the name of a Docker image.`);
  for (const field of ["npmProxy", "dockerMirror"] as const) {
    const text = caches[field];
    if (text === undefined) continue;
    const url = PLAIN_URL.exec(text);
    if (url === null) problems.push(`The field ${field} is not an http or https URL with no name, no password and no query.`);
    else if (field === "dockerMirror" && (url[2] ?? "/") !== "/") problems.push("The field dockerMirror has a path. Docker accepts a mirror with no path only.");
  }
  for (const field of ["lockfiles", "browsers", "images"] as const) {
    if (new Set<string>(caches[field]).size !== caches[field].length) problems.push(`The list ${field} has an entry two times.`);
  }
  return problems;
}

/** This type is the result of the read of the caches: the caches, or the problems of the document. */
export type CachesReading = { readonly ok: true; readonly caches: TemplateCaches } | { readonly ok: false; readonly problems: readonly string[] };

/**
 * This function reads the document `template-caches/1`. A list that is not there is an empty list. A field that the
 * format does not have is a problem.
 *
 * @param value - The document, from JSON
 * @returns The caches, or the problems
 */
export function parseTemplateCaches(value: unknown): CachesReading {
  if (!isObject(value)) return { ok: false, problems: ["The document is not an object."] };
  const problems: string[] = [];
  if (value["format"] !== TEMPLATE_CACHES_FORMAT) problems.push(`The field format is not "${TEMPLATE_CACHES_FORMAT}".`);
  const known = ["format", "lockfiles", "browsers", "images", "npmProxy", "dockerMirror"];
  for (const field of Object.keys(value)) if (!known.includes(field)) problems.push(`The field ${JSON.stringify(field)} is not a field of the format.`);
  const list = (field: string): readonly string[] => {
    const entries = value[field] ?? [];
    if (Array.isArray(entries) && entries.every((entry): entry is string => typeof entry === "string")) return entries;
    problems.push(`The field ${field} is not a list of texts.`);
    return [];
  };
  const text = (field: "npmProxy" | "dockerMirror"): Partial<Record<typeof field, string>> => {
    const entry = value[field];
    if (entry === undefined) return {};
    if (typeof entry === "string") return { [field]: entry };
    problems.push(`The field ${field} is not a text.`);
    return {};
  };
  // The check of the caches tells a browser that is not in the list.
  const caches: TemplateCaches = { lockfiles: list("lockfiles"), browsers: list("browsers") as readonly CacheBrowser[], images: list("images"), ...text("npmProxy"), ...text("dockerMirror") };
  problems.push(...cacheProblems(caches));
  return problems.length > 0 ? { ok: false, problems } : { ok: true, caches };
}

/** This function tells if the template gets Docker. */
const hasDocker = (caches: TemplateCaches): boolean => caches.images.length > 0 || caches.dockerMirror !== undefined;

/** This function gives the URL with a slash at its end, as npm writes it. */
const withSlash = (url: string): string => (url.endsWith("/") ? url : `${url}/`);

/**
 * This function gives the files of the guest for the caches. The cloud-init file writes them at the build boot.
 *
 * @param caches - The caches
 * @param runner - The folder of the runner program
 * @returns The files
 */
export function cacheFiles(caches: TemplateCaches, runner: string): GuestFile[] {
  return [
    ...(caches.dockerMirror === undefined
      ? []
      : [{ name: "docker-daemon.json", target: "/etc/docker/daemon.json", mode: "0644", content: `${JSON.stringify({ "registry-mirrors": [caches.dockerMirror] }, null, 2)}\n` } as const]),
    ...(caches.npmProxy === undefined ? [] : [{ name: "npmrc", target: `${HOME}/.npmrc`, mode: "0644", content: `registry=${withSlash(caches.npmProxy)}\n` } as const]),
    // The setup actions of pnpm set PNPM_HOME, and pnpm then puts its store there. The runner program gives each line of its file .env to the job.
    ...(caches.lockfiles.length === 0 ? [] : [{ name: "runner.env", target: `${runner}/.env`, mode: "0644", content: `pnpm_config_store_dir=${PNPM_STORE}\n` } as const]),
  ];
}

const step = (name: string, argv: Argv, limit = 120, codes?: readonly number[]): GuestStep => ({ kind: "run", name, argv, limit, ...(codes === undefined ? {} : { codes }) });

/**
 * This function gives the steps before the caches: the files, Docker, pnpm and the user that gets the packages.
 *
 * @param caches - The caches
 * @param files - The files of `cacheFiles`
 * @param staging - The folder of the files at the build boot
 * @returns The steps
 */
export function cacheSetupSteps(caches: TemplateCaches, files: readonly GuestFile[], staging: string): GuestStep[] {
  const archive = "/tmp/pnpm.tgz";
  return [
    ...files.map((file) => step(`the file ${file.target}`, [
        "install", "-D", "-m", file.mode,
        // A job can add a line to a file of its home.
        ...(file.target.startsWith(`${HOME}/`) ? ["-o", MACHINE_LAYOUT.user, "-g", MACHINE_LAYOUT.user] : []),
        `${staging}/${file.name}`, file.target,
      ])),
    ...(hasDocker(caches)
      ? [
          step("Docker", ["env", "DEBIAN_FRONTEND=noninteractive", "apt-get", "install", "-y", "-q", "--no-install-recommends", ...DOCKER_PACKAGES], 900),
          step("the group of Docker", ["usermod", "-a", "-G", "docker", MACHINE_LAYOUT.user]),
        ]
      : []),
    ...(caches.lockfiles.length === 0
      ? []
      : [
          step("the download of pnpm", ["curl", "-fsSL", "--retry", "5", "-o", archive, PNPM_DOWNLOAD.url], 900),
          { kind: "hash", name: "the hash of pnpm", file: archive, download: PNPM_DOWNLOAD } as const,
          step("the folder of pnpm", ["mkdir", "-p", PNPM_FOLDER]),
          step("the extract of pnpm", ["tar", "-xzf", archive, "-C", PNPM_FOLDER, "--no-same-owner"], 300),
          step("the mode of pnpm", ["chmod", "0755", PNPM]),
          step("the remove of the archive of pnpm", ["rm", "-f", archive]),
          step("the user of the caches", ["useradd", "--system", "--create-home", "--home-dir", CACHE_HOME, "--shell", "/usr/sbin/nologin", CACHE_USER]),
          step("the new store and the new browsers", ["runuser", "-u", CACHE_USER, "--", "mkdir", "-p", NEW_STORE, NEW_BROWSERS]),
        ]),
  ];
}

/**
 * This function gives the steps after the caches. The user of the jobs gets the store and the browsers.
 * Then pnpm and the user of the caches go.
 *
 * @param caches - The caches
 * @returns The steps
 */
export function cacheEndSteps(caches: TemplateCaches): GuestStep[] {
  const user = MACHINE_LAYOUT.user;
  const owner = `${user}:${user}`;
  return [
    ...(caches.lockfiles.length === 0
      ? []
      : [
          // A command that passed its time can still run. The code 1 tells that there is no process.
          step("the end of each process of the caches", ["pkill", "-KILL", "-u", CACHE_USER], 60, [0, 1]),
          step("the folders of the caches", ["install", "-d", "-o", user, "-g", user, `${HOME}/.local`, `${HOME}/.local/share`, `${HOME}/.local/share/pnpm`, `${HOME}/.cache`]),
          step("the store of pnpm", ["mv", "-T", NEW_STORE, PNPM_STORE], 300),
          step("the browsers of Playwright", ["mv", "-T", NEW_BROWSERS, BROWSER_CACHE], 300),
          // With -h, a link changes its own owner, and the target of the link stays as it is.
          step("the owner of the caches", ["chown", "-R", "-h", owner, PNPM_STORE, BROWSER_CACHE], 900),
          step("the remove of the user of the caches", ["userdel", CACHE_USER]),
          step("the remove of the folder of the caches", ["rm", "-rf", CACHE_HOME, PNPM_FOLDER], 600),
        ]),
    // The socket starts Docker at its first use, thus the boot of a clone does not wait for it.
    ...(hasDocker(caches) ? [step("Docker at its first use", ["systemctl", "disable", "docker.service"]), step("the socket of Docker", ["systemctl", "enable", "docker.socket"])] : []),
  ];
}

/** This record is the result of one cache of a build. */
export interface CacheResult {
  /** This field is the kind of the cache. */
  readonly kind: "packages" | "browsers" | "image";
  /** This field is the URL of the lockfile, or the name of the image. */
  readonly name: string;
  /** This field is `true` when the template has the cache. */
  readonly filled: boolean;
  /** This field is the time of the cache, in seconds. */
  readonly seconds: number;
  /** This optional field is the reason of a failure. */
  readonly problem?: string;
}

/** This record is the guest of a build, for the caches. */
export interface CacheGuest {
  /** This function starts a command in the guest, with its longest time in seconds. */
  run(argv: Argv, limit: number): Promise<CommandResult>;
  /** This function gives the time, in milliseconds. */
  now(): number;
  /** This function writes a line of progress. */
  log(line: string): void;
}

/** This function gives the last lines of an output, for the reason of a failure. */
const endOf = (result: CommandResult): string => (result.stderr.trim() || result.stdout.trim()).slice(-400) || "no output";

/**
 * This function fills the caches in the guest, one after the other. A cache that fails does not stop the build,
 * because a job can download its files as before. The result tells each failure.
 *
 * @param guest - The guest, after the steps of `cacheSetupSteps`
 * @param caches - The caches
 * @param node - The path of a Node.js in the guest. It starts the program of Playwright.
 * @returns The result of each cache, in the order of the work
 */
export async function fillCaches(guest: CacheGuest, caches: TemplateCaches, node: string): Promise<CacheResult[]> {
  const results: CacheResult[] = [];
  const must = async (argv: Argv): Promise<CommandResult> => {
    const result = await guest.run(argv, LIMIT);
    if (result.code !== 0) throw new Error(`The command failed with the code ${result.code}: ${endOf(result)}`);
    return result;
  };
  const cache = async (kind: CacheResult["kind"], name: string, fill: () => Promise<void>): Promise<boolean> => {
    const start = guest.now();
    let problem: string | undefined;
    try {
      await sendInSpan("cache", { [REQUEST_ATTRIBUTES.cacheKind]: kind, [REQUEST_ATTRIBUTES.cacheName]: name }, fill);
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
    }
    const seconds = (guest.now() - start) / 1000;
    results.push({ kind, name, filled: problem === undefined, seconds, ...(problem === undefined ? {} : { problem }) });
    guest.log(`the cache ${kind} of ${name}: ${problem === undefined ? `filled in ${Math.round(seconds)} s` : `not filled. ${problem}`}`);
    return problem === undefined;
  };
  // The user of the caches starts each program. Its home has the caches of the programs, and PLAYWRIGHT_SKIP_BROWSER_GC keeps the browsers of the other lockfiles.
  const asCache = (folder: string, argv: Argv): Argv => [
    "runuser", "-u", CACHE_USER, "--", "env", "-C", folder, `HOME=${CACHE_HOME}`, "CI=true", `PLAYWRIGHT_BROWSERS_PATH=${NEW_BROWSERS}`, "PLAYWRIGHT_SKIP_BROWSER_GC=1", ...argv,
  ];
  for (const [index, url] of caches.lockfiles.entries()) {
    const folder = `${CACHE_HOME}/lockfile-${index + 1}`;
    const packages = await cache("packages", url, async () => {
      await must(asCache(CACHE_HOME, ["mkdir", folder]));
      await must(asCache(folder, ["curl", "-fsSL", "--proto", "=https", "--proto-redir", "=https", "--retry", "5", "--max-filesize", String(LOCKFILE_BYTES), "-o", "pnpm-lock.yaml", url]));
      // No script of a package starts. pnpm compares each package with the hash in the lockfile. The rule of the age of a package is a rule of the repository, and its job applies it.
      await must(asCache(folder, [
        PNPM, "fetch", "--ignore-scripts", "--reporter=append-only", `--store-dir=${NEW_STORE}`, "--config.pm-on-fail=ignore", "--config.minimum-release-age=0",
        ...(caches.npmProxy === undefined ? [] : [`--config.registry=${withSlash(caches.npmProxy)}`]),
      ]));
    });
    if (!packages || caches.browsers.length === 0) continue;
    await cache("browsers", url, async () => {
      const found = await must(asCache(folder, ["find", `${folder}/node_modules/.pnpm`, "-mindepth", "4", "-maxdepth", "4", "-path", "*/node_modules/playwright-core/cli.js"]));
      const programs = found.stdout.split("\n").map((line) => line.trim()).filter((line) => line !== "");
      if (programs.length === 0) throw new Error("The lockfile has no Playwright.");
      for (const program of programs) await must(asCache(folder, [node, program, "install", ...caches.browsers]));
    });
  }
  for (const image of caches.images) {
    await cache("image", image, async () => {
      await must(["docker", "pull", "--quiet", image]);
    });
  }
  return results;
}

/**
 * This function gives the caches that the template has. The check of a clone examines them, thus an image that is not
 * there for one night does not refuse the new template.
 *
 * @param caches - The caches of the build
 * @param results - The results of `fillCaches`
 * @returns The caches with no entry that failed
 */
export function filledCaches(caches: TemplateCaches, results: readonly CacheResult[]): TemplateCaches {
  const has = (kind: CacheResult["kind"], name: string): boolean => results.some((result) => result.kind === kind && result.name === name && result.filled);
  return {
    ...caches,
    lockfiles: caches.lockfiles.filter((url) => has("packages", url)),
    browsers: caches.lockfiles.some((url) => has("browsers", url)) ? caches.browsers : [],
    images: caches.images.filter((image) => has("image", image)),
  };
}

/**
 * This function gives the checks of the caches in a clone.
 *
 * @param caches - The caches that the template must have
 * @returns The checks
 */
export function cacheChecks(caches: TemplateCaches): SmokeCheck[] {
  const user = MACHINE_LAYOUT.user;
  const asUser = (...argv: string[]): Argv => ["runuser", "-u", user, "--", "env", `HOME=${HOME}`, ...argv];
  const owned = (name: string, folder: string): SmokeCheck => ({ name, argv: ["stat", "-c", "%U:%G", folder], expect: { stdout: `${user}:${user}` } });
  return [
    ...(caches.lockfiles.length === 0 ? [] : [owned("the store of pnpm is of the user of the jobs", PNPM_STORE)]),
    ...(caches.browsers.length === 0
      ? []
      : [
          owned("the browsers of Playwright are of the user of the jobs", BROWSER_CACHE),
          // Playwright makes this folder at its first install. The name of the folder of a browser has its revision, thus the check does not know it.
          { name: "Playwright installed a browser", argv: asUser("test", "-d", `${BROWSER_CACHE}/.links`), expect: "zero" } as const,
        ]),
    ...(hasDocker(caches) ? [{ name: "the user of the jobs can use Docker", argv: asUser("docker", "info", "--format", "{{.ServerVersion}}"), expect: "zero" } as const] : []),
    ...caches.images.map((image): SmokeCheck => ({ name: `the image ${image} is there`, argv: asUser("docker", "image", "inspect", "--format", "{{.Id}}", image), expect: "zero" })),
    ...(caches.npmProxy === undefined
      ? []
      : [{ name: "the clone reaches the npm registry of the local network", argv: asUser("curl", "-fsS", "-o", "/dev/null", "--max-time", "20", `${withSlash(caches.npmProxy)}-/ping`), expect: "zero" } as const]),
    // A mirror can answer 401 to a request with no name. Each answer of HTTP is a pass.
    ...(caches.dockerMirror === undefined
      ? []
      : [{ name: "the clone reaches the mirror of Docker Hub", argv: asUser("curl", "-sS", "-o", "/dev/null", "--max-time", "20", `${withSlash(caches.dockerMirror)}v2/`), expect: "zero" } as const]),
  ];
}

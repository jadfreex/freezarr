// The configuration of the web comes from the environment only. No message repeats a
// value: any of them may be a secret, or hold one.

import { readFileSync } from "node:fs";

/** Where an app is and the key to talk to it. */
export interface App {
  url: string;
  apiKey: string;
}

export interface Config {
  /** The origin of `PUBLIC_URL`: the only one a form may come from, and the base of the links. */
  publicOrigin: string;
  passwordHash: string;
  sessionSecret: string;
  workerToken: string;
  /** How Sonarr and Radarr see the media folder, without a slash at the end. */
  libraryPrefix: string;
  sonarr: App | null;
  radarr: App | null;
  jellyfin: (App & { prefix: string }) | null;
  qbittorrent: App | null;
  telegram: { botToken: string; chatId: string } | null;
  dataDir: string;
  port: number;
  timeZone: string;
}

export class ConfigError extends Error {}

export type Env = Record<string, string | undefined>;

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function loadConfig(env: Env): Config {
  const sonarr = app(env, "SONARR");
  const radarr = app(env, "RADARR");
  if (sonarr === null && radarr === null) {
    fail(
      "set SONARR_URL and SONARR_API_KEY, or the two of RADARR, or all four",
    );
  }
  const libraryPrefix = folder(
    "LIBRARY_PREFIX",
    required(env, "LIBRARY_PREFIX"),
  );
  const jellyfin = app(env, "JELLYFIN");
  const telegram = pair(
    "TELEGRAM_BOT_TOKEN",
    secret(env, "TELEGRAM_BOT_TOKEN"),
    "TELEGRAM_CHAT_ID",
    value(env, "TELEGRAM_CHAT_ID"),
  );

  return {
    publicOrigin: publicOrigin(required(env, "PUBLIC_URL")),
    passwordHash: passwordHash(requiredSecret(env, "PASSWORD_HASH")),
    sessionSecret: long(env, "SESSION_SECRET"),
    workerToken: long(env, "WORKER_TOKEN"),
    libraryPrefix,
    sonarr,
    radarr,
    jellyfin: jellyfin && {
      ...jellyfin,
      prefix: folder(
        "JELLYFIN_PREFIX",
        value(env, "JELLYFIN_PREFIX") ?? libraryPrefix,
      ),
    },
    qbittorrent: app(env, "QBITTORRENT"),
    telegram: telegram && { botToken: telegram[0], chatId: telegram[1] },
    dataDir: value(env, "DATA_DIR") ?? "/data",
    port: port(value(env, "PORT") ?? "8080"),
    timeZone: timeZone(value(env, "TZ") ?? "UTC"),
  };
}

function fail(problem: string): never {
  throw new ConfigError(problem);
}

/** A variable that is empty is one that is not set: Compose passes those. */
function value(env: Env, name: string): string | null {
  return env[name] || null;
}

/** A secret: in the variable, or in the file that `<name>_FILE` says. */
function secret(env: Env, name: string): string | null {
  const direct = value(env, name);
  const file = value(env, `${name}_FILE`);
  if (file === null) return direct;
  if (direct !== null) fail(`set ${name} or ${name}_FILE, not both`);
  let content: string;
  try {
    content = readFileSync(file, "utf8");
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code ?? "error";
    fail(`${name}_FILE: cannot read the file (${reason})`);
  }
  // Editors and `echo` end a file with a newline.
  return (
    content.replace(/[\r\n]+$/, "") || fail(`${name}_FILE: the file is empty`)
  );
}

function required(env: Env, name: string): string {
  return value(env, name) ?? fail(`${name} is not set`);
}

function requiredSecret(env: Env, name: string): string {
  return secret(env, name) ?? fail(`${name} is not set (or ${name}_FILE)`);
}

/** Two variables that only make sense together. */
function pair(
  firstName: string,
  first: string | null,
  secondName: string,
  second: string | null,
): [string, string] | null {
  if (first !== null && second !== null) return [first, second];
  if (first !== null) fail(`${firstName} is set, but ${secondName} is not`);
  if (second !== null) fail(`${secondName} is set, but ${firstName} is not`);
  return null;
}

function app(env: Env, prefix: string): App | null {
  const found = pair(
    `${prefix}_URL`,
    value(env, `${prefix}_URL`),
    `${prefix}_API_KEY`,
    secret(env, `${prefix}_API_KEY`),
  );
  return found && { url: appUrl(`${prefix}_URL`, found[0]), apiKey: found[1] };
}

function httpUrl(name: string, text: string): URL {
  const url = URL.parse(text);
  if (url === null || (url.protocol !== "http:" && url.protocol !== "https:")) {
    fail(`${name} is not an http or https URL`);
  }
  // They would end up in the logs, and the keys have their own variables.
  if (url.username !== "" || url.password !== "") {
    fail(`${name} must not carry a user or a password`);
  }
  if (url.search !== "" || url.hash !== "") {
    fail(`${name} must not have a query or a fragment`);
  }
  return url;
}

/** The base of an app, without a slash at the end. It may have a path, its URL base. */
function appUrl(name: string, text: string): string {
  return httpUrl(name, text).href.replace(/\/+$/, "");
}

function publicOrigin(text: string): string {
  const url = httpUrl("PUBLIC_URL", text);
  if (url.pathname !== "/") {
    fail("PUBLIC_URL must not have a path: freezarr is served at the root");
  }
  // A browser drops the session cookie, which is `Secure`, on anything else.
  if (url.protocol !== "https:" && !LOOPBACK.has(url.hostname)) {
    fail("PUBLIC_URL must be https: the session cookie is only sent over it");
  }
  return url.origin;
}

function passwordHash(hash: string): string {
  const wrong =
    "PASSWORD_HASH is not an argon2id hash (in a Compose .env file the `$` are " +
    "interpreted: use PASSWORD_HASH_FILE)";
  if (!hash.startsWith("$argon2id$")) fail(wrong);
  try {
    // It only looks at whether the hash can be read. With an empty password Bun says no
    // without reading it.
    Bun.password.verifySync("x", hash);
  } catch {
    fail(wrong);
  }
  return hash;
}

function long(env: Env, name: string): string {
  const found = requiredSecret(env, name);
  if (found.length < 32) fail(`${name} must have at least 32 characters`);
  return found;
}

function folder(name: string, path: string): string {
  const parts = path.split("/");
  if (!path.startsWith("/") || parts.includes("..") || parts.includes(".")) {
    fail(`${name} must be an absolute path, without \`.\` or \`..\``);
  }
  return path.replace(/\/+$/, "");
}

function port(text: string): number {
  const found = /^[0-9]{1,5}$/.test(text) ? Number(text) : 0;
  if (found < 1 || found > 65535) fail("PORT must be between 1 and 65535");
  return found;
}

function timeZone(name: string): string {
  try {
    new Intl.DateTimeFormat("en", { timeZone: name });
  } catch {
    fail("TZ is not a time zone, like Europe/Madrid");
  }
  return name;
}

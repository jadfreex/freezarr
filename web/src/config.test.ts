import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ConfigError, type Env, loadConfig } from "./config";

// Made by the first test that needs it: with `-t`, Bun does not reach `afterAll` if it runs none.
let dir = "";
afterAll(() => {
  if (dir !== "") rmSync(dir, { recursive: true });
});

const hash = await Bun.password.hash("a password", {
  algorithm: "argon2id",
  memoryCost: 8,
  timeCost: 1,
});

const base: Env = {
  PUBLIC_URL: "https://freezarr.example.com",
  PASSWORD_HASH: hash,
  SESSION_SECRET: "s".repeat(32),
  WORKER_TOKEN: "w".repeat(32),
  LIBRARY_PREFIX: "/data/media",
  SONARR_URL: "http://sonarr:8989",
  SONARR_API_KEY: "sonarr-key",
};

/** A file with `content`, for a `_FILE` variable. */
function file(name: string, content: string): string {
  dir ||= mkdtempSync(join(tmpdir(), "freezarr-config."));
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
}

test("the smallest configuration, with its defaults", () => {
  expect(loadConfig(base)).toEqual({
    publicOrigin: "https://freezarr.example.com",
    passwordHash: hash,
    sessionSecret: "s".repeat(32),
    workerToken: "w".repeat(32),
    libraryPrefix: "/data/media",
    sonarr: { url: "http://sonarr:8989", apiKey: "sonarr-key" },
    radarr: null,
    jellyfin: null,
    qbittorrent: null,
    telegram: null,
    dataDir: "/data",
    port: 8080,
    timeZone: "UTC",
  });
});

test("everything set, and what is made uniform", () => {
  const config = loadConfig({
    ...base,
    PUBLIC_URL: "https://Freezarr.example.com:443/",
    LIBRARY_PREFIX: "/data/media/",
    SONARR_URL: "http://host:8989/sonarr/",
    RADARR_URL: "http://radarr:7878",
    RADARR_API_KEY: "radarr-key",
    JELLYFIN_URL: "http://jellyfin:8096",
    JELLYFIN_API_KEY: "jellyfin-key",
    QBITTORRENT_URL: "http://qbittorrent:8080",
    QBITTORRENT_API_KEY: "qbt-key",
    TELEGRAM_BOT_TOKEN: "1:token",
    TELEGRAM_CHAT_ID: "-100",
    DATA_DIR: "/somewhere",
    PORT: "9000",
    TZ: "Europe/Madrid",
  });
  expect(config.publicOrigin).toBe("https://freezarr.example.com");
  expect(config.libraryPrefix).toBe("/data/media");
  expect(config.sonarr?.url).toBe("http://host:8989/sonarr");
  expect(config.radarr).toEqual({
    url: "http://radarr:7878",
    apiKey: "radarr-key",
  });
  // Jellyfin sees the library where the others do, unless it is told otherwise.
  expect(config.jellyfin?.prefix).toBe("/data/media");
  expect(config.qbittorrent?.apiKey).toBe("qbt-key");
  expect(config.telegram).toEqual({ botToken: "1:token", chatId: "-100" });
  expect(config.dataDir).toBe("/somewhere");
  expect(config.port).toBe(9000);
  expect(config.timeZone).toBe("Europe/Madrid");

  const elsewhere = loadConfig({
    ...base,
    JELLYFIN_URL: "http://jellyfin:8096",
    JELLYFIN_API_KEY: "jellyfin-key",
    JELLYFIN_PREFIX: "/media/",
  });
  expect(elsewhere.jellyfin?.prefix).toBe("/media");
});

test("only Radarr is enough, and an empty variable is not set", () => {
  const config = loadConfig({
    ...base,
    SONARR_URL: "",
    SONARR_API_KEY: "",
    RADARR_URL: "http://radarr:7878",
    RADARR_API_KEY: "radarr-key",
    PORT: "",
    TZ: "",
    DATA_DIR: "",
  });
  expect(config.sonarr).toBeNull();
  expect(config.radarr).not.toBeNull();
  expect([config.port, config.timeZone, config.dataDir]).toEqual([
    8080,
    "UTC",
    "/data",
  ]);
});

test("a missing variable is named", () => {
  for (const name of [
    "PUBLIC_URL",
    "PASSWORD_HASH",
    "SESSION_SECRET",
    "WORKER_TOKEN",
    "LIBRARY_PREFIX",
  ]) {
    const env = { ...base, [name]: undefined };
    expect(() => loadConfig(env)).toThrow(`${name} is not set`);
  }
  expect(() =>
    loadConfig({ ...base, SONARR_URL: undefined, SONARR_API_KEY: undefined }),
  ).toThrow("SONARR_URL and SONARR_API_KEY");
});

test("half of a pair is a mistake, and says what is missing", () => {
  const halves = [
    ["SONARR_URL", "SONARR_API_KEY"],
    ["RADARR_URL", "RADARR_API_KEY"],
    ["JELLYFIN_URL", "JELLYFIN_API_KEY"],
    ["QBITTORRENT_URL", "QBITTORRENT_API_KEY"],
    ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"],
  ] as const;
  for (const [first, second] of halves) {
    const bare = { ...base, [first]: undefined, [second]: undefined };
    const some = "http://app:1";
    expect(() => loadConfig({ ...bare, [first]: some })).toThrow(
      `${first} is set, but ${second} is not`,
    );
    expect(() => loadConfig({ ...bare, [second]: some })).toThrow(
      `${second} is set, but ${first} is not`,
    );
  }
});

test("secrets may come from a file, without the newline at its end", () => {
  const env: Env = { ...base };
  const secrets = {
    PASSWORD_HASH: hash,
    SESSION_SECRET: "a".repeat(40),
    WORKER_TOKEN: "b".repeat(40),
    SONARR_API_KEY: "key in a file",
  };
  for (const [name, secret] of Object.entries(secrets)) {
    env[name] = undefined;
    env[`${name}_FILE`] = file(name, `${secret}\r\n`);
  }
  const config = loadConfig(env);
  expect(config.passwordHash).toBe(hash);
  expect(config.sessionSecret).toBe("a".repeat(40));
  expect(config.workerToken).toBe("b".repeat(40));
  expect(config.sonarr?.apiKey).toBe("key in a file");

  const both = { ...base, WORKER_TOKEN_FILE: file("token", "c".repeat(32)) };
  expect(() => loadConfig(both)).toThrow("WORKER_TOKEN or WORKER_TOKEN_FILE");
  const gone = { ...base, WORKER_TOKEN: "", WORKER_TOKEN_FILE: join(dir, "?") };
  expect(() => loadConfig(gone)).toThrow("WORKER_TOKEN_FILE: cannot read");
  const empty = { ...gone, WORKER_TOKEN_FILE: file("empty", "\n") };
  expect(() => loadConfig(empty)).toThrow(
    "WORKER_TOKEN_FILE: the file is empty",
  );
});

test("what is wrong is refused, without repeating the value", () => {
  const wrong: [string, string, string][] = [
    ["PUBLIC_URL", "freezarr.example.com", "not an http or https URL"],
    ["PUBLIC_URL", "ftp://freezarr.example.com", "not an http or https URL"],
    ["PUBLIC_URL", "https://example.com/freezarr", "must not have a path"],
    ["PUBLIC_URL", "https://example.com/?a=1", "query or a fragment"],
    ["PUBLIC_URL", "http://freezarr.example.com", "must be https"],
    ["SONARR_URL", "http://me:hunter2@sonarr", "user or a password"],
    ["SONARR_URL", "http://sonarr?apikey=1", "query or a fragment"],
    ["SESSION_SECRET", "s".repeat(31), "at least 32 characters"],
    ["WORKER_TOKEN", "short", "at least 32 characters"],
    ["PASSWORD_HASH", "a password", "PASSWORD_HASH_FILE"],
    // What a Compose .env file leaves of a hash.
    ["PASSWORD_HASH", "=19=65536,t=2,p=1", "not an argon2id hash"],
    ["PASSWORD_HASH", hash.slice(0, hash.lastIndexOf("$")), "not an argon2id"],
    ["PASSWORD_HASH", "$2b$10$abcdefghijklmnopqrstuv", "not an argon2id hash"],
    ["LIBRARY_PREFIX", "data/media", "absolute path"],
    ["LIBRARY_PREFIX", "/data/../media", "absolute path"],
    ["PORT", "0", "between 1 and 65535"],
    ["PORT", "70000", "between 1 and 65535"],
    ["PORT", "80a", "between 1 and 65535"],
    ["TZ", "Nowhere/None", "not a time zone"],
  ];
  for (const [name, value, problem] of wrong) {
    let said = "";
    try {
      loadConfig({ ...base, [name]: value });
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      said = (error as Error).message;
    }
    expect(said).toContain(name);
    expect(said).toContain(problem);
    expect(said).not.toContain(value === "0" ? "hunter2" : value);
  }
});

test("plain http is for this machine only", () => {
  for (const url of [
    "http://localhost:8080",
    "http://127.0.0.1:8080",
    "http://[::1]:8080",
  ]) {
    expect(loadConfig({ ...base, PUBLIC_URL: url }).publicOrigin).toBe(url);
  }
});

test("hash-password prints a hash that the configuration takes", async () => {
  const run = async (input: string) => {
    const child = Bun.spawn(
      ["bun", join(import.meta.dir, "hash-password.ts")],
      {
        stdin: new Blob([input]),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const printed = await new Response(child.stdout).text();
    return [await child.exited, printed.trim()] as const;
  };
  const [code, printed] = await run("correct horse\n");
  expect(code).toBe(0);
  expect(loadConfig({ ...base, PASSWORD_HASH: printed }).passwordHash).toBe(
    printed,
  );
  expect(await Bun.password.verify("correct horse", printed)).toBe(true);
  expect(await run("\n")).toEqual([1, ""]);
});

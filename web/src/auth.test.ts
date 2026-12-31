import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import type { Database } from "bun:sqlite";

import {
  createSession,
  csrfMatches,
  csrfToken,
  endSession,
  findSession,
  fromWorker,
  LoginThrottle,
} from "./auth";
import { openDatabase } from "./db";

const DAY = 24 * 3600_000;
const secret = "s".repeat(32);
/** Stands for `PASSWORD_HASH`: sessions only take it as a key. */
const password = "the hash of a password";

let db: Database;
beforeEach(() => {
  db = openDatabase(":memory:");
});
afterEach(() => db.close());

const request = (headers: Record<string, string>) =>
  new Request("https://freezarr.example.com/", { headers });

/** The request of the browser that was given `setCookie`. */
const after = (setCookie: string) =>
  request({ cookie: setCookie.split(";")[0] ?? "" });

test("the cookie is for this origin only, out of reach of scripts, for 30 days", () => {
  const set = createSession(db, password, 0);
  const [first, ...attributes] = set.split("; ");
  expect(first).toMatch(/^__Host-freezarr=[A-Za-z0-9_-]{43}$/);
  expect(attributes.sort()).toEqual([
    "HttpOnly",
    "Max-Age=2592000",
    "Path=/",
    // A link from a notice, followed from another site, finds the session.
    "SameSite=Lax",
    "Secure",
  ]);
  // The database has an HMAC of the identifier, keyed with the hash of the password.
  const id = first?.split("=")[1] ?? "";
  expect(db.query("SELECT * FROM sessions").all()).toEqual([
    {
      hash: createHmac("sha256", password).update(id).digest("hex"),
      expires_at: 30 * DAY,
    },
  ]);
});

test("a session lasts 30 days and ends when it is closed", () => {
  const browser = after(createSession(db, password, 0));
  const other = after(createSession(db, password, 0));
  const find = (request: Request, now: number) =>
    findSession(db, password, request, now);
  expect(find(browser, 30 * DAY - 1)).not.toBeNull();
  expect(find(browser, 30 * DAY)).toBeNull();

  const session = find(browser, 0);
  if (session === null) throw new Error("no session");
  const cleared = endSession(db, session);
  expect(cleared).toStartWith("__Host-freezarr=; Path=/; Max-Age=0; Secure");
  expect(find(browser, 0)).toBeNull();
  expect(find(other, 0)).not.toBeNull();

  // Those that expired go away with the next one.
  createSession(db, password, 31 * DAY);
  expect(db.query("SELECT * FROM sessions").all()).toHaveLength(1);
});

test("changing the password ends every session", () => {
  const browsers = [0, 1].map(() => after(createSession(db, password, 0)));
  for (const browser of browsers) {
    expect(findSession(db, password, browser, 0)).not.toBeNull();
    expect(findSession(db, "another hash", browser, 0)).toBeNull();
    // With the same one it goes on.
    expect(findSession(db, password, browser, 0)).not.toBeNull();
  }
});

test("a cookie that is not a session is none", () => {
  createSession(db, password, 0);
  for (const cookie of [
    "",
    "__Host-freezarr=",
    "__Host-freezarr=nothing",
    "__Host-freezarr=%E0%A4%A",
    "freezarr=nothing",
    ";;;=;",
  ]) {
    expect(findSession(db, password, request({ cookie }), 0)).toBeNull();
  }
  expect(findSession(db, password, request({}), 0)).toBeNull();
});

test("a CSRF token is good for its session and its secret only", () => {
  const [mine, other] = [{ hash: "mine" }, { hash: "other" }];
  const token = csrfToken(secret, mine);
  expect(csrfMatches(secret, mine, token)).toBe(true);
  expect(csrfMatches(secret, other, token)).toBe(false);
  expect(csrfMatches("x".repeat(32), mine, token)).toBe(false);
  for (const wrong of [null, "", "nothing", token.slice(1), `${token}A`]) {
    expect(csrfMatches(secret, mine, wrong)).toBe(false);
  }
});

test("a CSRF token expires", async () => {
  const session = { hash: "mine" };
  const short = csrfToken(secret, session, 20);
  await Bun.sleep(50);
  expect(csrfMatches(secret, session, short)).toBe(false);
});

test("the worker is told apart by its token alone", () => {
  const token = "t".repeat(32);
  const sent = (authorization: string) => request({ authorization });
  expect(fromWorker(sent(`Bearer ${token}`), token)).toBe(true);
  for (const wrong of [
    token,
    `Basic ${token}`,
    `bearer ${token}`,
    `Bearer ${token}x`,
    `Bearer ${token.slice(1)}`,
    "Bearer ",
    "",
  ]) {
    expect(fromWorker(sent(wrong), token)).toBe(false);
  }
  const browser = after(createSession(db, password, 0));
  expect(fromWorker(browser, token)).toBe(false);
});

test("after five failures the wait grows from 1 to 15 minutes", async () => {
  let now = 0;
  let checked = 0;
  const throttle = new LoginThrottle(() => now);
  const attempt = (right: boolean) =>
    throttle.attempt(async () => {
      checked++;
      return right;
    });

  for (let i = 0; i < 5; i++) expect(await attempt(false)).toBe(false);
  expect(checked).toBe(5);

  // Each failure after a wait makes the next one longer, up to 15 minutes.
  for (const minutes of [1, 2, 4, 8, 15, 15]) {
    checked = 0;
    now += minutes * 60_000 - 1;
    // While waiting not even the right password is looked at.
    expect(await attempt(true)).toBe(false);
    expect(checked).toBe(0);
    now += 1;
    expect(await attempt(false)).toBe(false);
    expect(checked).toBe(1);
  }

  now += 15 * 60_000;
  expect(await attempt(true)).toBe(true);
  // A success starts the count again.
  checked = 0;
  for (let i = 0; i < 5; i++) await attempt(false);
  expect(checked).toBe(5);
});

test("many sign-ins at once do not get past the limit", async () => {
  let checked = 0;
  const throttle = new LoginThrottle(() => 0);
  const wrong = () =>
    throttle.attempt(async () => {
      await Bun.sleep(1);
      checked++;
      return false;
    });
  await Promise.all(Array.from({ length: 50 }, wrong));
  expect(checked).toBe(5);
});

test("a check that fails to run does not stop the next ones", async () => {
  const throttle = new LoginThrottle(() => 0);
  const broken = throttle.attempt(async () => {
    throw new Error("out of memory");
  });
  const next = throttle.attempt(async () => true);
  await expect(broken).rejects.toThrow("out of memory");
  expect(await next).toBe(true);
});

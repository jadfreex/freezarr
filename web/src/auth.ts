// Who may do what: the session of the person, its CSRF tokens, the wait after failed
// sign-ins and the token of the worker.

import type { Database } from "bun:sqlite";
import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

const COOKIE = "__Host-freezarr";
const SESSION_SECONDS = 30 * 24 * 3600;
export const CSRF_MS = 3600_000;
/** The field of every form that carries the CSRF token. */
export const CSRF_FIELD = "_csrf";

export interface Session {
  /** All that the database keeps of the identifier, see `keptOf`. */
  hash: string;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest();

/**
 * An HMAC of the identifier, keyed with `PASSWORD_HASH`: with another password no session
 * is found.
 */
const keptOf = (id: string, passwordHash: string) =>
  createHmac("sha256", passwordHash).update(id).digest("hex");

// `Lax`, so that a link of a notice opened from another site finds the session. A `GET` from
// anywhere then carries it: no `GET` may change anything.
const cookie = (value: string, maxAge: number) =>
  new Bun.Cookie(COOKIE, value, {
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "lax",
    maxAge,
  }).serialize();

/** Starts a session and returns the `Set-Cookie` that gives it to the browser. */
export function createSession(
  db: Database,
  passwordHash: string,
  now: number,
): string {
  const id = randomBytes(32).toString("base64url");
  db.query("DELETE FROM sessions WHERE expires_at <= ?").run(now);
  db.query("INSERT INTO sessions (hash, expires_at) VALUES (?, ?)").run(
    keptOf(id, passwordHash),
    now + SESSION_SECONDS * 1000,
  );
  return cookie(id, SESSION_SECONDS);
}

export function findSession(
  db: Database,
  passwordHash: string,
  request: Request,
  now: number,
): Session | null {
  const id = new Bun.CookieMap(request.headers.get("cookie") ?? "").get(COOKIE);
  if (!id) return null;
  const hash = keptOf(id, passwordHash);
  const found = db
    .query("SELECT 1 FROM sessions WHERE hash = ? AND expires_at > ?")
    .get(hash, now);
  return found === null ? null : { hash };
}

/** Ends a session and returns the `Set-Cookie` that takes it from the browser. */
export function endSession(db: Database, session: Session): string {
  db.query("DELETE FROM sessions WHERE hash = ?").run(session.hash);
  return cookie("", 0);
}

/** Each session signs with its own secret: its tokens are worth nothing in another one. */
const csrfSecret = (secret: string, session: Session) =>
  createHmac("sha256", secret)
    .update(`csrf:${session.hash}`)
    .digest("base64url");

export const csrfToken = (
  secret: string,
  session: Session,
  lifetime = CSRF_MS,
): string =>
  Bun.CSRF.generate(csrfSecret(secret, session), { expiresIn: lifetime });

export const csrfMatches = (
  secret: string,
  session: Session,
  token: string | null,
): boolean =>
  // Bun throws on an empty token.
  !!token &&
  Bun.CSRF.verify(token, {
    secret: csrfSecret(secret, session),
    maxAge: CSRF_MS,
  });

/** Whether the request carries the token of the worker. It never looks at cookies. */
export function fromWorker(request: Request, token: string): boolean {
  const header = request.headers.get("authorization") ?? "";
  // Compared as hashes, which have the same length whatever was sent.
  return (
    header.startsWith("Bearer ") &&
    timingSafeEqual(sha256(header.slice("Bearer ".length)), sha256(token))
  );
}

const FREE_FAILURES = 5;
const LONGEST_WAIT_MINUTES = 15;

/**
 * After five failed sign-ins in a row, a wait that grows from 1 to 15 minutes, for everyone.
 * The checks run one at a time: many sent at once must not all get in before the first fails,
 * and each argon2id takes 64 MB.
 */
export class LoginThrottle {
  #failures = 0;
  #waitUntil = 0;
  #last: Promise<unknown> = Promise.resolve();

  constructor(private readonly now: () => number) {}

  /** `check` says whether the password is right. It is not even called while waiting. */
  attempt(check: () => Promise<boolean>): Promise<boolean> {
    const run = this.#last.then(async () => {
      if (this.now() < this.#waitUntil) return false;
      const right = await check();
      if (right) {
        this.#failures = 0;
        return true;
      }
      this.#failures += 1;
      const past = this.#failures - FREE_FAILURES;
      if (past >= 0) {
        const minutes = Math.min(2 ** past, LONGEST_WAIT_MINUTES);
        this.#waitUntil = this.now() + minutes * 60_000;
      }
      return false;
    });
    this.#last = run.catch(() => {});
    return run;
  }
}

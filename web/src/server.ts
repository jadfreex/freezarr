// The web server: its routes, what each one asks for and the headers of every answer.

import type { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import {
  createSession,
  CSRF_FIELD,
  csrfMatches,
  csrfToken,
  endSession,
  findSession,
  fromWorker,
  LoginThrottle,
  type Session,
} from "./auth";
import { type Config, ConfigError, loadConfig } from "./config";
import { backup, openDatabase } from "./db";
import type { Html } from "./html";
import { problemPage } from "./pages/layout";
import { libraryPage } from "./pages/library";
import { loginPage } from "./pages/login";
import { texts } from "./texts";

export interface Deps {
  config: Config;
  db: Database;
  /** The three are for the tests. */
  now?: () => number;
  csrfLifetime?: number;
  log?: (line: string) => void;
}

/** A form is the only body that a browser sends here. */
const FORM_LIMIT = 16 * 1024;
const WORKER_PREFIX = "/api/worker/";

const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; " +
    "img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
};

/**
 * What a route asks for. Every `POST` of a browser must come from our origin, and one of a
 * session must also carry its CSRF token: the handlers get only what passed.
 */
export type Route =
  | {
      access: "public";
      handle(
        request: Request,
        form: URLSearchParams,
      ): Response | Promise<Response>;
    }
  | {
      access: "session";
      handle(
        session: Session,
        form: URLSearchParams,
        request: Request,
      ): Response | Promise<Response>;
    };

export type Routes = Record<string, Partial<Record<"GET" | "POST", Route>>>;

const reply = (
  status: number,
  body: string | null,
  headers: Record<string, string>,
) =>
  new Response(body, {
    status,
    headers: { "Cache-Control": "no-store", ...headers },
  });

export const page = (content: Html, status = 200) =>
  reply(status, content.value, { "Content-Type": "text/html; charset=utf-8" });

const plain = (status: number, body: string, headers = {}) =>
  reply(status, body, {
    "Content-Type": "text/plain; charset=utf-8",
    ...headers,
  });

const redirect = (to: string, cookie?: string) =>
  reply(303, null, {
    Location: to,
    ...(cookie !== undefined && { "Set-Cookie": cookie }),
  });

const forbidden = () =>
  page(problemPage(texts.forbidden, texts.forbiddenWhy), 403);

export function routes(deps: Deps): Routes {
  const { config, db, now = Date.now, log = console.log } = deps;
  const throttle = new LoginThrottle(now);
  const stylesheet = Bun.file(join(import.meta.dir, "../public/app.css"));

  return {
    "/": {
      GET: {
        access: "session",
        handle: (session) =>
          page(
            libraryPage(
              csrfToken(config.sessionSecret, session, deps.csrfLifetime),
            ),
          ),
      },
    },
    "/login": {
      GET: {
        access: "public",
        handle: (request) =>
          findSession(db, request, now())
            ? redirect("/")
            : page(loginPage(false)),
      },
      POST: {
        access: "public",
        async handle(request, form) {
          const password = form.get("password") ?? "";
          const right = await throttle.attempt(() =>
            Bun.password.verify(password, config.passwordHash),
          );
          if (!right) {
            log("freezarr: sign-in refused");
            return page(loginPage(true), 401);
          }
          // The session that the browser had, if any, ends here.
          const old = findSession(db, request, now());
          if (old) endSession(db, old);
          return redirect("/", createSession(db, now()));
        },
      },
    },
    "/logout": {
      POST: {
        access: "session",
        handle: (session) => redirect("/login", endSession(db, session)),
      },
    },
    "/healthz": {
      GET: {
        access: "public",
        handle() {
          try {
            db.query("SELECT count(*) FROM sqlite_schema").get();
            return plain(200, "ok");
          } catch {
            return plain(503, "the database does not open");
          }
        },
      },
    },
    "/app.css": {
      GET: {
        access: "public",
        handle: () =>
          new Response(stylesheet, {
            headers: {
              "Content-Type": "text/css; charset=utf-8",
              "Cache-Control": "no-cache",
            },
          }),
      },
    },
  };
}

/** The fields of a form; none if the body is of another kind, and `null` if it is too long. */
async function readForm(request: Request): Promise<URLSearchParams | null> {
  const type = request.headers.get("content-type")?.split(";")[0]?.trim();
  if (type !== "application/x-www-form-urlencoded" || request.body === null) {
    return new URLSearchParams();
  }
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of request.body) {
    length += chunk.length;
    if (length > FORM_LIMIT) return null;
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

/** Everything that is checked before a handler runs, also for what has no route. */
async function answer(
  deps: Deps,
  route: Route | undefined,
  request: Request,
): Promise<Response> {
  const { config, db, now = Date.now } = deps;

  // The worker shows its token and nothing else: no cookie, origin or form. It has no
  // routes yet.
  if (new URL(request.url).pathname.startsWith(WORKER_PREFIX)) {
    return fromWorker(request, config.workerToken)
      ? plain(404, "not found")
      : plain(401, "unauthorized", { "WWW-Authenticate": "Bearer" });
  }

  const method = request.method === "HEAD" ? "GET" : request.method;
  if (method !== "GET" && method !== "POST") {
    return plain(405, "method not allowed", { Allow: "GET, HEAD, POST" });
  }
  if (
    method === "POST" &&
    request.headers.get("origin") !== config.publicOrigin
  ) {
    return forbidden();
  }

  const tooLarge = () => page(problemPage(texts.tooLarge), 413);
  if (route?.access === "public") {
    const form = await readForm(request);
    return form === null ? tooLarge() : route.handle(request, form);
  }
  // All that is left is for a session, what has no route too.
  const session = findSession(db, request, now());
  if (session === null) return redirect("/login");
  if (route === undefined) return page(problemPage(texts.notFound), 404);
  const form = await readForm(request);
  if (form === null) return tooLarge();
  if (
    method === "POST" &&
    !csrfMatches(config.sessionSecret, session, form.get(CSRF_FIELD))
  ) {
    return forbidden();
  }
  return route.handle(session, form, request);
}

/** Listens. Without a `hostname`, on every address: in its container, behind the proxy. */
export function serve(
  deps: Deps,
  listen: { port: number; hostname?: string },
  table: Routes = routes(deps),
) {
  const { log = console.error } = deps;

  const gate = (route?: Route) => async (request: Request) => {
    let response: Response;
    try {
      response = await answer(deps, route, request);
    } catch (error) {
      const { name, message } = error as Error;
      const { pathname } = new URL(request.url);
      log(`freezarr: ${request.method} ${pathname}: ${name}: ${message}`);
      response = page(problemPage(texts.broken), 500);
    }
    for (const [header, value] of Object.entries(SECURITY_HEADERS)) {
      response.headers.set(header, value);
    }
    return response;
  };

  return Bun.serve({
    ...listen,
    // Otherwise an error page shows the code.
    development: false,
    routes: Object.fromEntries(
      Object.entries(table).map(([path, methods]) => [
        path,
        Object.fromEntries(
          Object.entries(methods).map(([method, route]) => [
            method,
            gate(route),
          ]),
        ),
      ]),
    ),
    fetch: gate(),
  });
}

function main(): void {
  const stop = (problem: string): never => {
    console.error(`freezarr: ${problem}`);
    process.exit(1);
  };

  let config: Config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return stop(error.message);
  }
  let db: Database;
  try {
    mkdirSync(config.dataDir, { recursive: true });
    db = openDatabase(join(config.dataDir, "freezarr.sqlite"));
  } catch (error) {
    return stop(
      `cannot open the database in DATA_DIR: ${(error as Error).message}`,
    );
  }

  const daily = () => {
    try {
      const dir = join(config.dataDir, "backups");
      backup(db, dir, Date.now(), config.timeZone);
    } catch (error) {
      console.error(`freezarr: backup failed: ${(error as Error).message}`);
    }
  };
  daily();
  const timer = setInterval(daily, 3600_000);
  const server = serve({ config, db }, { port: config.port });
  console.log(`freezarr: listening on port ${server.port}`);

  const close = () => {
    clearInterval(timer);
    server.stop(true);
    db.close();
    process.exit(0);
  };
  // As the first process of a container, a signal without a handler is ignored.
  process.on("SIGTERM", close);
  process.on("SIGINT", close);
}

if (import.meta.main) main();

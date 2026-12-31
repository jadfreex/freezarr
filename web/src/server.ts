// The web server: its routes, what each one asks for and the headers of every answer.

import type { BunRequest } from "bun";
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
import { realClock } from "./clock";
import { type Config, ConfigError, loadConfig } from "./config";
import { backup, openDatabase } from "./db";
import { type Html, html } from "./html";
import {
  bringBack,
  cancelJob,
  confirmJob,
  createArchive,
  createDiscard,
  createRestore,
  type Outcome,
  readDisk,
  retryJob,
} from "./jobs/actions";
import { connectApps, type Context } from "./jobs/context";
import { idOf, newJobForm } from "./jobs/forms";
import { jobById } from "./jobs/store";
import { Runner } from "./jobs/runner";
import { poll, progress, result } from "./jobs/worker-api";
import {
  acceptedLanguage,
  isLanguage,
  type Language,
  savedLanguage,
  saveLanguage,
} from "./language";
import { archivedPage, monitoredAgain } from "./pages/archived";
import { headerOf } from "./pages/header";
import { confirmationPage, jobPage, jobsPage } from "./pages/jobs";
import { detailUnder, problemPage, type View, viewIn } from "./pages/layout";
import { libraryCache, libraryPage } from "./pages/library";
import { loginPage } from "./pages/login";
import { statusBlock } from "./pages/status";
import { phrase } from "./texts";

export interface Deps {
  config: Config;
  db: Database;
  /** What the jobs work with: the same for the routes and for their cycle. */
  jobs?: Context;
  /** The three are for the tests. */
  now?: () => number;
  csrfLifetime?: number;
  log?: (line: string) => void;
}

export const jobsContext = (config: Config, db: Database): Context => ({
  config,
  db,
  apps: connectApps(config),
  clock: realClock,
  log: console.error,
});

/** A form is the only body that a browser sends here. */
const FORM_LIMIT = 16 * 1024;
const WORKER_PREFIX = "/api/worker/";
/** The longest body is the worker's, with every manifest of the disk. */
const BODY_LIMIT = 16 * 1024 * 1024;
/** How often the jobs are moved. */
const CYCLE_MS = 5000;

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
        request: BunRequest,
        form: URLSearchParams,
      ): Response | Promise<Response>;
    }
  | {
      access: "session";
      handle(
        session: Session,
        form: URLSearchParams,
        request: BunRequest,
      ): Response | Promise<Response>;
    }
  | {
      access: "worker";
      handle(request: BunRequest): Response | Promise<Response>;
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

/** The chosen language, or else the one that the browser asks for, or else English. */
function viewOf(deps: Deps, request: Request, session?: Session): View {
  const { config, db, csrfLifetime, now = Date.now } = deps;
  let saved: Language | null = null;
  try {
    saved = savedLanguage(db);
  } catch {
    // The page that says that something is broken is shown all the same.
  }
  return viewIn(
    saved ?? acceptedLanguage(request.headers.get("accept-language")) ?? "en",
    config.timeZone,
    session && csrfToken(config.sessionSecret, session, csrfLifetime),
    // The time of the jobs, which is the one the worker is seen with.
    session && headerOf(db, deps.jobs?.clock.now() ?? now()),
  );
}

const forbidden = (view: View) =>
  page(problemPage(view, view.texts.forbidden, view.texts.forbiddenWhy), 403);

const badRequest = (view: View) =>
  page(problemPage(view, view.texts.badRequest), 400);

const notFound = (view: View) =>
  page(problemPage(view, view.texts.notFound), 404);

/** What became of something that was asked about a job. */
function outcomePage(view: View, outcome: Outcome): Response {
  if ("job" in outcome) return redirect(`/jobs/${outcome.job}`);
  if ("unknown" in outcome) return notFound(view);
  const why = html`${phrase(view.language, view.format, outcome.refused)}
  ${detailUnder(outcome.refused)}`;
  return page(problemPage(view, view.texts.refused, why), outcome.status);
}

export function routes(deps: Deps): Routes {
  const { config, db, now = Date.now, log = console.log } = deps;
  const jobs = deps.jobs ?? jobsContext(config, db);
  const throttle = new LoginThrottle(now);
  const stylesheet = Bun.file(join(import.meta.dir, "../public/app.css"));
  const script = Bun.file(join(import.meta.dir, "../public/app.js"));
  const library = libraryCache(jobs);

  /** A public file, always revalidated. */
  const file = (body: Bun.BunFile, type: string): { GET: Route } => ({
    GET: {
      access: "public",
      handle: () =>
        new Response(body, {
          headers: {
            "Content-Type": `${type}; charset=utf-8`,
            "Cache-Control": "no-cache",
          },
        }),
    },
  });

  /** The page of a job, or of a part of it; `null` if there is no such thing. */
  const ofJob = (
    render: (view: View, id: number) => Response | null,
  ): Route => ({
    access: "session",
    handle(session, _form, request) {
      const view = viewOf(deps, request, session);
      const id = idOf(request.params["id"]);
      return (id === null ? null : render(view, id)) ?? notFound(view);
    },
  });

  /** A form about the job of the path. */
  const aboutJob = (
    act: (id: number, form: URLSearchParams) => Outcome | Promise<Outcome>,
  ): { POST: Route } => ({
    POST: {
      access: "session",
      async handle(session, form, request) {
        const id = idOf(request.params["id"]);
        const outcome =
          id === null ? { unknown: true as const } : await act(id, form);
        return outcomePage(viewOf(deps, request, session), outcome);
      },
    },
  });

  /** A message of the worker about one of its tasks. */
  const aboutTask = (
    take: typeof progress | typeof result,
  ): { POST: Route } => ({
    POST: {
      access: "worker",
      handle(request) {
        const id = idOf(request.params["id"]);
        return id === null ? plain(404, "not found") : take(jobs, request, id);
      },
    },
  });

  return {
    "/": {
      GET: {
        access: "session",
        async handle(session, _form, request) {
          const query = new URL(request.url, "http://localhost").searchParams;
          const found = await library();
          const view = viewOf(deps, request, session);
          return page(
            libraryPage(view, db, found, {
              search: query.get("q") ?? "",
              sort: query.get("sort") === "name" ? "name" : "size",
            }),
          );
        },
      },
    },
    "/login": {
      GET: {
        access: "public",
        handle: (request) =>
          findSession(db, config.passwordHash, request, now())
            ? redirect("/")
            : page(loginPage(viewOf(deps, request), false)),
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
            return page(loginPage(viewOf(deps, request), true), 401);
          }
          // The session that the browser had, if any, ends here.
          const old = findSession(db, config.passwordHash, request, now());
          if (old) endSession(db, old);
          return redirect("/", createSession(db, config.passwordHash, now()));
        },
      },
    },
    "/logout": {
      POST: {
        access: "session",
        handle: (session) => redirect("/login", endSession(db, session)),
      },
    },
    "/language": {
      POST: {
        access: "session",
        handle(_session, form, request) {
          const language = form.get("language");
          if (!isLanguage(language)) {
            return badRequest(viewOf(deps, request));
          }
          saveLanguage(db, language);
          return redirect("/");
        },
      },
    },
    "/jobs": {
      GET: {
        access: "session",
        handle: (session, _form, request) =>
          page(jobsPage(viewOf(deps, request, session), db, jobs.clock.now())),
      },
      POST: {
        access: "session",
        async handle(session, form, request) {
          const view = viewOf(deps, request, session);
          const asked = newJobForm(form);
          if (asked === null) {
            // A series without a season ticked, which a browser sends like that.
            const none = form.get("media") === "series" && !form.has("season");
            return none
              ? page(
                  problemPage(
                    view,
                    view.texts.badRequest,
                    view.texts.chooseSeason,
                  ),
                  400,
                )
              : badRequest(view);
          }
          if (asked.kind === "archive") {
            const { media, appId, seasons } = asked;
            const made = await createArchive(jobs, media, appId, seasons);
            return outcomePage(view, made);
          }
          const create =
            asked.kind === "restore" ? createRestore : createDiscard;
          return outcomePage(view, await create(jobs, asked.units));
        },
      },
    },
    "/jobs/:id": {
      GET: ofJob((view, id) => {
        const found = jobPage(view, db, id, jobs.clock.now());
        return found && page(found);
      }),
    },
    "/jobs/:id/fragment": {
      GET: ofJob((view, id) => {
        const job = jobById(db, id);
        return job && page(statusBlock(view, db, job, jobs.clock.now()));
      }),
    },
    "/jobs/:id/confirm": {
      GET: ofJob((view, id) => {
        const found = confirmationPage(view, db, id);
        if (found !== null) return page(found);
        return jobById(db, id) && redirect(`/jobs/${id}`);
      }),
      ...aboutJob((id, form) =>
        confirmJob(jobs, id, form.get("selection_hash") ?? ""),
      ),
    },
    "/jobs/:id/cancel": aboutJob((id) => cancelJob(jobs, id)),
    "/jobs/:id/retry": aboutJob((id) => retryJob(jobs, id)),
    "/jobs/:id/bring-back": aboutJob((id) => bringBack(jobs, id)),
    "/archived": {
      GET: {
        access: "session",
        async handle(session, _form, request) {
          const monitored = await monitoredAgain(jobs);
          const view = viewOf(deps, request, session);
          return page(archivedPage(view, db, monitored));
        },
      },
    },
    "/archived/read": {
      POST: {
        access: "session",
        handle() {
          readDisk(jobs);
          return redirect("/archived");
        },
      },
    },
    "/api/worker/poll": {
      POST: { access: "worker", handle: (request) => poll(jobs, request) },
    },
    "/api/worker/tasks/:id/progress": aboutTask(progress),
    "/api/worker/tasks/:id/result": aboutTask(result),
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
    "/app.css": file(stylesheet, "text/css"),
    "/app.js": file(script, "text/javascript"),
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

/** Without a usable `Host` header, `request.url` is the path alone. */
const pathOf = ({ url }: Request): string =>
  new URL(url.startsWith("/") ? `http://localhost${url}` : url).pathname;

/** Everything that is checked before a handler runs, also for what has no route. */
async function answer(
  deps: Deps,
  route: Route | undefined,
  request: BunRequest,
): Promise<Response> {
  const { config, db, now = Date.now } = deps;

  // The worker shows its token and nothing else: no cookie, origin or form. What a route is
  // declared to be counts, and so does the path, also without a route.
  if (route?.access === "worker" || pathOf(request).startsWith(WORKER_PREFIX)) {
    if (!fromWorker(request, config.workerToken)) {
      return plain(401, "unauthorized", { "WWW-Authenticate": "Bearer" });
    }
    return route?.access === "worker"
      ? route.handle(request)
      : plain(404, "not found");
  }

  const method = request.method === "HEAD" ? "GET" : request.method;
  if (method !== "GET" && method !== "POST") {
    return plain(405, "method not allowed", { Allow: "GET, HEAD, POST" });
  }
  if (
    method === "POST" &&
    request.headers.get("origin") !== config.publicOrigin
  ) {
    return forbidden(viewOf(deps, request));
  }

  const tooLarge = () => {
    const view = viewOf(deps, request);
    return page(problemPage(view, view.texts.tooLarge), 413);
  };
  if (route?.access === "public") {
    const form = await readForm(request);
    return form === null ? tooLarge() : route.handle(request, form);
  }
  // All that is left is for a session, what has no route too.
  const session = findSession(db, config.passwordHash, request, now());
  if (session === null) return redirect("/login");
  if (route === undefined) return notFound(viewOf(deps, request));
  const form = await readForm(request);
  if (form === null) return tooLarge();
  if (
    method === "POST" &&
    !csrfMatches(config.sessionSecret, session, form.get(CSRF_FIELD))
  ) {
    return forbidden(viewOf(deps, request));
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
      // A handler only runs from a route, where the request has its parameters.
      response = await answer(deps, route, request as BunRequest);
    } catch (error) {
      const { name, message } = error as Error;
      const path = pathOf(request);
      log(`freezarr: ${request.method} ${path}: ${name}: ${message}`);
      const view = viewOf(deps, request);
      response = page(problemPage(view, view.texts.broken), 500);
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
    maxRequestBodySize: BODY_LIMIT,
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
  const jobs = jobsContext(config, db);
  const server = serve({ config, db, jobs }, { port: config.port });
  console.log(`freezarr: listening on port ${server.port}`);

  const runner = new Runner(jobs);
  const cycle = setInterval(() => {
    runner.cycle().catch((error: Error) => {
      console.error(`freezarr: cycle failed: ${error.message}`);
    });
  }, CYCLE_MS);

  const close = () => {
    clearInterval(timer);
    clearInterval(cycle);
    server.stop(true);
    db.close();
    process.exit(0);
  };
  // As the first process of a container, a signal without a handler is ignored.
  process.on("SIGTERM", close);
  process.on("SIGINT", close);
}

if (import.meta.main) main();

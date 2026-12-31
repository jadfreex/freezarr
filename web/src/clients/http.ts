// What every client of an app does: wait 15 s at most, read only the fields that are used, and
// turn whatever goes wrong into a short code with its data. Nothing that comes out of here holds
// the key.

import { type AppName, type Coded, coded, detailOf } from "../codes";
import { formatter } from "../format";
import { phrase } from "../texts";

export const TIMEOUT_MS = 15_000;
const DETAIL_LIMIT = 200;

export interface Options {
  /** For the tests. */
  timeout?: number;
}

export class AppError extends Error {
  constructor(readonly problem: Coded) {
    // In English, as the logs are.
    const said = phrase("en", formatter("en", "UTC"), problem);
    const detail = detailOf(problem);
    super(detail === null ? said : `${said} ${detail}`);
    this.name = "AppError";
  }
}

/** The words of an error answer that are worth showing: Sonarr adds a whole trace. */
function errorWords(body: string): unknown {
  try {
    const parsed = JSON.parse(body) as Record<string, unknown> | null;
    return (
      parsed?.["message"] ??
      parsed?.["description"] ??
      parsed?.["detail"] ??
      parsed?.["title"]
    );
  } catch {
    // A page of a proxy says nothing that helps.
    return body.trimStart().startsWith("<") ? null : body.split("\n")[0];
  }
}

export function connect(
  app: AppName,
  base: string,
  headers: Record<string, string>,
  secret: string,
  { timeout = TIMEOUT_MS }: Options = {},
) {
  /** One short line, without the key if the app repeats it. */
  const shorten = (value: unknown): string | null => {
    if (typeof value !== "string") return null;
    const line = value.replaceAll(secret, "***").replace(/\s+/g, " ").trim();
    return line === "" ? null : line.slice(0, DETAIL_LIMIT);
  };
  const bad = (detail: string | null): AppError =>
    new AppError(coded("app_bad_answer", { app, detail }));

  async function send(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<string> {
    const signal = AbortSignal.timeout(timeout);
    let status: number;
    let text: string;
    try {
      const response = await fetch(base + path, {
        method,
        headers:
          body === undefined
            ? headers
            : { ...headers, "Content-Type": "application/json" },
        // A redirect would take the key wherever it points.
        redirect: "manual",
        signal,
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      status = response.status;
      text = await response.text();
    } catch {
      // What `fetch` throws may carry the URL, and the one of Telegram holds the token.
      const code = signal.aborted ? "app_timeout" : "app_unreachable";
      throw new AppError(coded(code, { app }));
    }
    if (status >= 200 && status < 300) return text;
    if (status === 401 || status === 403) {
      throw new AppError(coded("app_unauthorized", { app, status }));
    }
    const detail = shorten(errorWords(text));
    throw new AppError(
      status === 404
        ? coded("app_not_found", { app, detail })
        : coded("app_failed", { app, status, detail }),
    );
  }

  async function json(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const text = await send(method, path, body);
    try {
      return JSON.parse(text);
    } catch {
      throw bad("not JSON");
    }
  }

  // Only the fields that are used are looked at: an app adds others as it likes.
  const wrong = (at: string): never => {
    throw bad(at);
  };
  const object = (value: unknown, at: string): Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : wrong(at);
  const list = (value: unknown, at: string): unknown[] =>
    Array.isArray(value) ? value : wrong(at);
  const text = (value: unknown, at: string): string =>
    typeof value === "string" ? value : wrong(at);
  const count = (value: unknown, at: string): number =>
    Number.isSafeInteger(value) && (value as number) >= 0
      ? (value as number)
      : wrong(at);
  const flag = (value: unknown, at: string): boolean =>
    typeof value === "boolean" ? value : wrong(at);
  // Sonarr and Radarr leave out what is null, and write 0 or "" for an id that they lack.
  const id = (value: unknown, at: string): number | null =>
    value === undefined || value === null || value === 0
      ? null
      : count(value, at);
  const name = (value: unknown, at: string): string | null =>
    value === undefined || value === null || value === ""
      ? null
      : text(value, at);

  return {
    app,
    send,
    json,
    bad,
    shorten,
    object,
    list,
    text,
    count,
    flag,
    id,
    name,
  };
}

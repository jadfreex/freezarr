// An app that answers what the test says, listening on this machine only.

export interface Answer {
  status?: number;
  /** Sent as JSON. */
  body?: unknown;
  /** Sent as it is, instead of `body`. */
  text?: string;
  headers?: Record<string, string>;
  /** Milliseconds before answering. */
  delay?: number;
  /** Starts the body and never ends it. */
  hang?: boolean;
}

export interface Received {
  method: string;
  path: string;
  query: string;
  headers: Headers;
  body: unknown;
}

/**
 * The keys are `METHOD /path?query`, `METHOD /path` or `*`. A list answers in turn, and its
 * last one from then on.
 */
export function fakeApp(answers: Record<string, Answer | Answer[]> = {}) {
  const received: Received[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      const sent = await request.text();
      received.push({
        method: request.method,
        path: pathname,
        query: search.slice(1),
        headers: request.headers,
        body: sent === "" ? null : JSON.parse(sent),
      });
      const found =
        answers[`${request.method} ${pathname}${search}`] ??
        answers[`${request.method} ${pathname}`] ??
        answers["*"];
      const answer = Array.isArray(found)
        ? found.length > 1
          ? found.shift()
          : found[0]
        : found;
      if (answer === undefined) return new Response("unknown", { status: 404 });
      if (answer.delay !== undefined) await Bun.sleep(answer.delay);
      const init = {
        status: answer.status ?? 200,
        headers: answer.headers ?? {},
      };
      if (answer.hang) {
        const body = new ReadableStream({
          start: (stream) => stream.enqueue(new TextEncoder().encode("[")),
        });
        return new Response(body, init);
      }
      if (answer.text !== undefined) return new Response(answer.text, init);
      return Response.json(answer.body ?? {}, init);
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    received,
    /** Each request as `METHOD /path?query`. */
    calls: () =>
      received.map(
        ({ method, path, query }) =>
          `${method} ${path}${query === "" ? "" : `?${query}`}`,
      ),
    stop: () => void server.stop(true),
  };
}

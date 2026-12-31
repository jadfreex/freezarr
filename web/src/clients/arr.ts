// What Sonarr and Radarr share: version 3 of their API, the queue, the history of the
// imports and the commands.

import { type Clock, realClock } from "../clock";
import { coded } from "../codes";
import type { App } from "../config";
import { AppError, connect, type Options } from "./http";

export interface ArrOptions extends Options {
  clock?: Clock;
}

/** Something in the queue of downloads, also one that waits to be grabbed. */
export interface QueueItem {
  /** `null` if the app does not say, as for a movie. */
  season: number | null;
}

/** A file that the app brought from a download. */
export interface Import {
  /** Where it put it, as the app sees it. */
  path: string;
  /** For a torrent, its hash in capitals. */
  downloadId: string | null;
  /** Milliseconds since 1970. */
  at: number;
}

const COMMAND_LIMIT_MS = 5 * 60_000;
const COMMAND_POLL_MS = 2000;
const ENDED_BADLY = new Set(["failed", "aborted", "cancelled", "orphaned"]);

export function arr(
  app: "sonarr" | "radarr",
  { url, apiKey }: App,
  options: ArrOptions = {},
) {
  const key = { "X-Api-Key": apiKey };
  const http = connect(app, `${url}/api/v3`, key, apiKey, options);
  const clock = options.clock ?? realClock;
  const { object, list, text, count, name } = http;

  return {
    ...http,

    async queue(query: string): Promise<QueueItem[]> {
      const items = list(
        await http.json("GET", `/queue/details?${query}`),
        "queue",
      );
      return items.map((item) => {
        const { seasonNumber } = object(item, "queue[]");
        return {
          season:
            seasonNumber === undefined || seasonNumber === null
              ? null
              : count(seasonNumber, "queue[].seasonNumber"),
        };
      });
    },

    async imports(path: string): Promise<Import[]> {
      const records = list(await http.json("GET", path), "history");
      return records.flatMap((record) => {
        const { eventType, date, downloadId, data } = object(record, "history");
        const type = text(eventType, "history[].eventType");
        if (type !== "downloadFolderImported") return [];
        const { importedPath } = object(data, "history[].data");
        const at = Date.parse(text(date, "history[].date"));
        if (Number.isNaN(at)) throw http.bad("history[].date");
        return [
          {
            path: text(importedPath, "history[].data.importedPath"),
            downloadId: name(downloadId, "history[].downloadId"),
            at,
          },
        ];
      });
    },

    /** Gives a command and follows it until it ends, for 5 minutes at most. */
    async run(
      command: { name: string } & Record<string, string | number>,
    ): Promise<void> {
      const given = object(
        await http.json("POST", "/command", command),
        "command",
      );
      const id = count(given["id"], "command.id");
      const end = clock.now() + COMMAND_LIMIT_MS;
      for (;;) {
        const found = object(
          await http.json("GET", `/command/${id}`),
          "command",
        );
        const status = text(found["status"], "command.status");
        const failed =
          ENDED_BADLY.has(status) ||
          (status === "completed" && found["result"] === "unsuccessful");
        if (failed) {
          const detail = http.shorten(found["message"] ?? found["exception"]);
          const data = { app, command: command.name, detail };
          throw new AppError(coded("command_failed", data));
        }
        if (status === "completed") return;
        if (clock.now() >= end) {
          const data = { app, command: command.name };
          throw new AppError(coded("command_timeout", data));
        }
        await clock.sleep(COMMAND_POLL_MS);
      }
    },
  };
}

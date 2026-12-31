// The one call of qBittorrent that freezarr makes: the state of some torrents.

import type { App } from "../config";
import { connect, type Options } from "./http";

export function qbittorrent({ url, apiKey }: App, options?: Options) {
  const key = { Authorization: `Bearer ${apiKey}` };
  const http = connect("qbittorrent", `${url}/api/v2`, key, apiKey, options);
  return {
    /** The state of each of those hashes that the client has, in small letters. */
    async states(hashes: string[]): Promise<Map<string, string>> {
      const asked = new Set(
        hashes.filter((h) => h !== "").map((h) => h.toLowerCase()),
      );
      // With an empty list qBittorrent answers with every torrent.
      if (asked.size === 0) return new Map();
      const query = new URLSearchParams({ hashes: [...asked].join("|") });
      const found = await http.json("GET", `/torrents/info?${query}`);
      const states = new Map<string, string>();
      for (const torrent of http.list(found, "torrents")) {
        const { hash, state } = http.object(torrent, "torrents[]");
        const own = http.text(hash, "torrents[].hash").toLowerCase();
        // Whatever else it says, only what was asked for counts.
        if (asked.has(own)) {
          states.set(own, http.text(state, "torrents[].state"));
        }
      }
      return states;
    },
  };
}

export type QBittorrent = ReturnType<typeof qbittorrent>;

// The calls of Jellyfin that freezarr makes.

import type { App } from "../config";
import { connect, type Options } from "./http";

const ITEMS =
  "/Items?Recursive=true&IncludeItemTypes=Movie,Episode&Fields=Path" +
  "&EnableUserData=false&EnableImages=false";

export function jellyfin({ url, apiKey }: App, options?: Options) {
  // Jellyfin 12 takes no other header.
  const key = { Authorization: `MediaBrowser Token="${apiKey}"` };
  const http = connect("jellyfin", url, key, apiKey, options);
  return {
    /** Where the files of every movie and episode are, as Jellyfin sees them. */
    async paths(): Promise<string[]> {
      const { Items } = http.object(await http.json("GET", ITEMS), "items");
      return http.list(Items, "items.Items").flatMap((item) => {
        // An episode that has no file has no path.
        const { Path } = http.object(item, "items.Items[]");
        return typeof Path === "string" ? [Path] : [];
      });
    },

    /** Tells Jellyfin that something changed there, without waiting for it to notice. */
    async report(
      paths: string[],
      change: "Created" | "Deleted",
    ): Promise<void> {
      await http.send("POST", "/Library/Media/Updated", {
        Updates: paths.map((Path) => ({ Path, UpdateType: change })),
      });
    },
  };
}

export type Jellyfin = ReturnType<typeof jellyfin>;

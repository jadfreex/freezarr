// What the steps of a job work with: the configuration, the database, the apps and the time.

import type { Database } from "bun:sqlite";

import type { ArrOptions } from "../clients/arr";
import { jellyfin, type Jellyfin } from "../clients/jellyfin";
import { qbittorrent, type QBittorrent } from "../clients/qbittorrent";
import { radarr, type Radarr } from "../clients/radarr";
import { sonarr, type Sonarr } from "../clients/sonarr";
import { telegram, type Telegram } from "../clients/telegram";
import type { Clock } from "../clock";
import type { Coded } from "../codes";
import type { Config } from "../config";

/** Each app that is configured, or `null`. */
export interface Apps {
  sonarr: Sonarr | null;
  radarr: Radarr | null;
  jellyfin: Jellyfin | null;
  qbittorrent: QBittorrent | null;
  telegram: Telegram | null;
}

export interface Context {
  config: Config;
  db: Database;
  apps: Apps;
  /** The time of the jobs, and the waits for what takes long. The tests give their own. */
  clock: Clock;
  log(line: string): void;
}

/** The options are for the tests. */
export function connectApps(
  config: Config,
  options: ArrOptions & { telegramApi?: string } = {},
): Apps {
  const { telegramApi, ...rest } = options;
  return {
    sonarr: config.sonarr && sonarr(config.sonarr, rest),
    radarr: config.radarr && radarr(config.radarr, rest),
    jellyfin: config.jellyfin && jellyfin(config.jellyfin, rest),
    qbittorrent: config.qbittorrent && qbittorrent(config.qbittorrent, rest),
    telegram:
      config.telegram &&
      telegram(config.telegram, {
        ...rest,
        ...(telegramApi !== undefined && { api: telegramApi }),
      }),
  };
}

/**
 * An app that failed this way is only waited for: it did not answer, or answered that it
 * is in trouble. Anything else needs someone to look at it.
 */
export const passing = (problem: Coded): boolean =>
  problem.code === "app_unreachable" ||
  problem.code === "app_timeout" ||
  (problem.code === "app_failed" && problem.data.status >= 500);

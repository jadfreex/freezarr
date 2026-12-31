// What is on the disk: the archived titles, the copies that were not finished and the manifests
// that cannot be read.

import type { Database } from "bun:sqlite";

import { AppError } from "../clients/http";
import type { Coded } from "../codes";
import type { Manifest } from "../generated/Manifest";
import { type Html, html } from "../html";
import type { Context } from "../jobs/context";
import { libraryPath } from "../jobs/units";
import { listingOf, openTasks } from "../jobs/store";
import { phrase } from "../texts";
import { csrfInput, detailUnder, layout, type View } from "./layout";

/** How the last reading that the web asked for, of no job, is going. */
export interface Reading {
  waiting: boolean;
  /** What the worker said of the last one, if it failed. */
  failure: { code: string; message: string } | null;
}

export function readingOf(db: Database): Reading {
  const waiting = openTasks(db).some(
    (t) => t.payload.kind === "list_archives" && t.jobId === null,
  );
  const last = db
    .query(
      `SELECT result FROM tasks
       WHERE kind = 'list_archives' AND job_id IS NULL AND result IS NOT NULL
       ORDER BY id DESC LIMIT 1`,
    )
    .get() as { result: string } | null;
  const result =
    last === null
      ? null
      : (JSON.parse(last.result) as {
          status: string;
          code: string;
          message: string;
        });
  return {
    waiting,
    failure:
      result?.status === "failed"
        ? { code: result.code, message: result.message }
        : null,
  };
}

const openJob = (db: Database, unit: string): number | null =>
  (
    db
      .query("SELECT job_id AS id FROM job_units WHERE unit = ? AND active = 1")
      .get(unit) as { id: number } | null
  )?.id ?? null;

const archived = (db: Database): Manifest[] =>
  (
    db
      .query("SELECT manifest FROM archives ORDER BY title, season, unit")
      .all() as { manifest: string }[]
  ).map(({ manifest }) => JSON.parse(manifest) as Manifest);

/** Those that are only `verified`, of no open job, as the disk was last read. */
function unfinished(db: Database): Manifest[] {
  const known = new Set(archived(db).map((m) => m.unit));
  return (listingOf(db)?.manifests ?? []).filter(
    (m) =>
      m.status === "verified" &&
      !known.has(m.unit) &&
      openJob(db, m.unit) === null,
  );
}

export interface Monitored {
  /** The units that Sonarr or Radarr monitor again. */
  units: Set<string>;
  failed: Coded[];
}

/** Asked every time, as one that was just asked for again has to show. */
export async function monitoredAgain(ctx: Context): Promise<Monitored> {
  const { apps, config, db } = ctx;
  const units = new Set<string>();
  const failed: Coded[] = [];
  const copies = archived(db).filter((m) => openJob(db, m.unit) === null);
  const folder = (path: string) => libraryPath(config.libraryPrefix, path);
  const bare = ({ ids }: Manifest) =>
    ids.tvdb === null && ids.tmdb === null && ids.imdb === null;
  const same = (mine: number | string | null, theirs: unknown) =>
    mine !== null && mine === theirs;
  const look = async (
    kind: Manifest["kind"],
    check: (own: Manifest[]) => Promise<void>,
  ) => {
    const own = copies.filter((m) => m.kind === kind);
    if (own.length === 0) return;
    try {
      await check(own);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      failed.push(error.problem);
    }
  };
  await look("movie", async (own) => {
    if (apps.radarr === null) return;
    const movies = await apps.radarr.movies();
    for (const copy of own) {
      const again = movies.some(
        (m) =>
          m.monitored &&
          (bare(copy)
            ? folder(m.path) === copy.unit
            : same(copy.ids.tmdb, m.tmdbId) || same(copy.ids.imdb, m.imdbId)),
      );
      if (again) units.add(copy.unit);
    }
  });
  await look("season", async (own) => {
    if (apps.sonarr === null) return;
    const series = await apps.sonarr.series();
    for (const copy of own) {
      const found = series.find((s) =>
        bare(copy)
          ? copy.unit.startsWith(`${folder(s.path)}/`)
          : same(copy.ids.tvdb, s.tvdbId) ||
            same(copy.ids.tmdb, s.tmdbId) ||
            same(copy.ids.imdb, s.imdbId),
      );
      if (found?.seasons.some((s) => s.number === copy.season && s.monitored)) {
        units.add(copy.unit);
      }
    }
  });
  return { units, failed };
}

const bytesOf = (manifest: Manifest) =>
  manifest.files.reduce((sum, file) => sum + file.size, 0);

function item(
  view: View,
  db: Database,
  manifest: Manifest,
  kind: "restore" | "discard",
  notes: Html[],
): Html {
  const { texts, format } = view;
  const title = manifest.title || manifest.unit;
  const name = manifest.year === null ? title : `${title} (${manifest.year})`;
  const season =
    manifest.season === null ? null : texts.season(manifest.season, format);
  const at = Date.parse(manifest.archived_at);
  const job = openJob(db, manifest.unit);
  return html`<li>
    <h3>${name}${season !== null && ` · ${season}`}</h3>
    <p>
      ${format.size(bytesOf(manifest))}
      ${
        !Number.isNaN(at) &&
        html` ·
          <time datetime="${manifest.archived_at}">${format.date(at)}</time>`
      }
    </p>
    ${notes}
    ${
      job !== null
        ? html`<a class="why" href="/jobs/${job}">${texts.openJob}</a>`
        : html`<form method="post" action="/jobs">
            ${csrfInput(view.csrf as string)}
            <input type="hidden" name="kind" value="${kind}" />
            <input type="hidden" name="unit" value="${manifest.unit}" />
            <button
              aria-label="${texts[kind]}: ${name}${season !== null && `, ${season}`}"
            >
              ${texts[kind]}
            </button>
          </form>`
    }
  </li>`;
}

export function archivedPage(
  view: View,
  db: Database,
  monitored: Monitored,
): Html {
  const { texts, language, format } = view;
  const released = archived(db);
  const verified = unfinished(db);
  const unreadable = listingOf(db)?.unreadable ?? [];
  const { waiting, failure } = readingOf(db);
  return layout(
    view,
    texts.archived,
    html`<form method="post" action="/archived/read">
        ${csrfInput(view.csrf as string)}<button>${texts.readDisk}</button>
      </form>
      ${waiting && html`<p role="status">${texts.reading}</p>`}
      ${
        failure !== null &&
        html`<p class="error" role="alert">
          ${texts.readFailed}
          ${
            Object.hasOwn(texts.errors, failure.code) &&
            texts.errors[failure.code as keyof typeof texts.errors]
          }
          <span class="detail" lang="en">${failure.message}</span>
        </p>`
      }
      ${monitored.failed.map(
        (why) =>
          html`<p class="error">
            ${phrase(language, format, why)} ${detailUnder(why)}
          </p>`,
      )}
      ${
        released.length === 0
          ? html`<p>${texts.noArchived}</p>`
          : html`<ul class="cards">
              ${released.map((manifest) =>
                item(
                  view,
                  db,
                  manifest,
                  "restore",
                  monitored.units.has(manifest.unit)
                    ? [html`<p class="warning">${texts.askedAgain}</p>`]
                    : [],
                ),
              )}
            </ul>`
      }
      ${
        verified.length > 0 &&
        html`<ul class="cards">
          ${verified.map((manifest) =>
            item(view, db, manifest, "discard", [
              html`<p class="warning">
                ${
                  manifest.release_started
                    ? texts.unfinishedStarted
                    : texts.unfinished
                }
              </p>`,
            ]),
          )}
        </ul>`
      }
      ${
        unreadable.length > 0 &&
        html`<h2>${texts.unreadable}</h2>
          <ul>
            ${unreadable.map(
              ({ unit, reason }) =>
                html`<li>
                  <span class="path">${unit}</span>
                  <span class="detail" lang="en">${reason}</span>
                </li>`,
            )}
          </ul>`
      }`,
  );
}

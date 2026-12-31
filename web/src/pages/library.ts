// The titles of Sonarr and Radarr, with what each one takes and why some cannot be archived.

import type { Database } from "bun:sqlite";

import { airing, type EpisodeFile, type Series } from "../clients/sonarr";
import { AppError } from "../clients/http";
import { type Coded, coded } from "../codes";
import { type Html, html } from "../html";
import type { Context } from "../jobs/context";
import type { Media } from "../jobs/store";
import { movieUnit, seasonUnit } from "../jobs/units";
import { phrase } from "../texts";
import { csrfInput, detailUnder, layout, type View } from "./layout";

export interface SeasonEntry {
  number: number;
  episodes: number;
  bytes: number;
  airing: boolean;
  /** `null` if it cannot be archived. */
  unit: string | null;
  refused: Coded | null;
}

export interface Entry {
  media: Media;
  appId: number;
  title: string;
  year: number | null;
  bytes: number;
  unit: string | null;
  refused: Coded | null;
  /** Those with files, of a series. */
  seasons: SeasonEntry[];
}

export interface Library {
  movies: Entry[];
  series: Entry[];
  /** The apps that did not answer. */
  failed: Coded[];
}

/** How many series are asked for their files at once. */
const AT_ONCE = 8;

async function movies({ apps, config }: Context): Promise<Entry[]> {
  if (apps.radarr === null) return [];
  const all = await apps.radarr.movies();
  return all.map((movie) => {
    const found = movieUnit(config.libraryPrefix, movie, all);
    return {
      media: "movie",
      appId: movie.id,
      title: movie.title,
      year: movie.year,
      bytes: movie.bytes,
      unit: "unit" in found ? found.unit : null,
      refused: "refused" in found ? found.refused : null,
      seasons: [],
    };
  });
}

function seasonEntries(
  prefix: string,
  series: Series,
  all: Series[],
  files: EpisodeFile[],
): SeasonEntry[] {
  return series.seasons
    .filter((season) => season.files > 0)
    .sort((a, b) => a.number - b.number)
    .map(({ number, files: episodes, bytes }) => {
      const found = seasonUnit(prefix, series, all, files, number);
      return {
        number,
        episodes,
        bytes,
        airing: airing(series, number),
        unit: "unit" in found ? found.unit : null,
        refused: "refused" in found ? found.refused : null,
      };
    });
}

async function shows({ apps, config }: Context): Promise<Entry[]> {
  const sonarr = apps.sonarr;
  if (sonarr === null) return [];
  const all = await sonarr.series();
  const entries: Entry[] = [];
  for (let from = 0; from < all.length; from += AT_ONCE) {
    const some = all.slice(from, from + AT_ONCE).map(async (series) => {
      const has = series.seasons.some((season) => season.files > 0);
      const files = has ? await sonarr.episodeFiles(series.id) : [];
      const seasons = seasonEntries(config.libraryPrefix, series, all, files);
      return {
        media: "series" as const,
        appId: series.id,
        title: series.title,
        year: series.year,
        bytes: series.seasons.reduce((sum, season) => sum + season.bytes, 0),
        unit: null,
        refused: seasons.length === 0 ? coded("no_files", {}) : null,
        seasons,
      };
    });
    entries.push(...(await Promise.all(some)));
  }
  return entries;
}

export async function readLibrary(ctx: Context): Promise<Library> {
  const failed: Coded[] = [];
  const or = async (list: Promise<Entry[]>): Promise<Entry[]> => {
    try {
      return await list;
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      failed.push(error.problem);
      return [];
    }
  };
  const [films, series] = await Promise.all([or(movies(ctx)), or(shows(ctx))]);
  return { movies: films, series, failed };
}

/** How long the list is kept in memory, not to load the apps. */
const KEPT_MS = 60_000;

/** A list with an app that did not answer is not kept. */
export function libraryCache(ctx: Context): () => Promise<Library> {
  let kept: { at: number; library: Library } | null = null;
  return async () => {
    const now = ctx.clock.now();
    if (kept !== null && now - kept.at < KEPT_MS) return kept.library;
    const library = await readLibrary(ctx);
    kept = library.failed.length === 0 ? { at: now, library } : null;
    return library;
  };
}

export type Sort = "size" | "name";

export interface Asked {
  search: string;
  sort: Sort;
}

/** Where a unit stands for the web. */
function standing(db: Database, unit: string) {
  const job = db
    .query("SELECT job_id AS id FROM job_units WHERE unit = ? AND active = 1")
    .get(unit) as { id: number } | null;
  if (job !== null) return { job: job.id, archived: false };
  const archived = db.query("SELECT 1 FROM archives WHERE unit = ?").get(unit);
  return { job: null, archived: archived !== null };
}

/** Why it cannot be archived now, or `null`. */
function reason(
  view: View,
  db: Database,
  unit: string | null,
  refused: Coded | null,
): Html | null {
  const { language, format, texts } = view;
  const said = (why: Coded) =>
    html`<span class="why">${phrase(language, format, why)}</span>
      ${detailUnder(why)}`;
  if (refused !== null) return said(refused);
  if (unit === null) return null;
  const { job, archived } = standing(db, unit);
  if (job !== null) {
    return html`<a class="why" href="/jobs/${job}">${texts.openJob}</a>`;
  }
  return archived ? said(coded("already_archived", { unit })) : null;
}

const name = (entry: Entry): string =>
  entry.year === null ? entry.title : `${entry.title} (${entry.year})`;

const archiveForm = (view: View, entry: Entry, body: Html | null): Html =>
  html`<form method="post" action="/jobs">
    ${csrfInput(view.csrf as string)}
    <input type="hidden" name="kind" value="archive" />
    <input type="hidden" name="media" value="${entry.media}" />
    <input type="hidden" name="app_id" value="${entry.appId}" />
    ${body}
    <button aria-label="${view.texts.archive}: ${name(entry)}">
      ${view.texts.archive}
    </button>
  </form>`;

function movieItem(view: View, db: Database, entry: Entry): Html {
  const why = reason(view, db, entry.unit, entry.refused);
  return html`<li>
    <h3>${name(entry)}</h3>
    <p>${view.format.size(entry.bytes)}</p>
    ${why ?? archiveForm(view, entry, null)}
  </li>`;
}

function seasonItem(view: View, db: Database, season: SeasonEntry): Html {
  const { texts, format } = view;
  const why = reason(view, db, season.unit, season.refused);
  return html`<li>
    <label class="check">
      <input
        type="checkbox"
        name="season"
        value="${season.number}"
        ${why !== null && html`disabled`}
      />
      <span
        >${texts.season(season.number, format)} ·
        ${texts.episodes(season.episodes, format)} ·
        ${format.size(season.bytes)}
        ${season.airing && html` · <em>${texts.onAir}</em>`}</span
      >
    </label>
    ${why}
  </li>`;
}

function seriesItem(view: View, db: Database, entry: Entry): Html {
  const { texts, format, language } = view;
  const summary = html`<summary>
    <strong>${name(entry)}</strong> · ${format.size(entry.bytes)}
    ${entry.seasons.some((s) => s.airing) && html` · <em>${texts.onAir}</em>`}
  </summary>`;
  if (entry.refused !== null) {
    return html`<li>
      <h3>${name(entry)}</h3>
      <span class="why">${phrase(language, format, entry.refused)}</span>
      ${detailUnder(entry.refused)}
    </li>`;
  }
  const open = entry.seasons.some(
    (s) => reason(view, db, s.unit, s.refused) === null,
  );
  const seasons = html`<ul class="seasons">
    ${entry.seasons.map((season) => seasonItem(view, db, season))}
  </ul>`;
  return html`<li>
    <details>
      ${summary} ${open ? archiveForm(view, entry, seasons) : seasons}
    </details>
  </li>`;
}

/** Without accents or capitals, to search and to sort. */
const bare = (text: string): string =>
  text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

function chosen(view: View, entries: Entry[], { search, sort }: Asked) {
  const wanted = bare(search.trim());
  const collator = new Intl.Collator(view.language, { numeric: true });
  return entries
    .filter((entry) => bare(entry.title).includes(wanted))
    .sort((a, b) =>
      sort === "size"
        ? b.bytes - a.bytes || collator.compare(a.title, b.title)
        : collator.compare(a.title, b.title),
    );
}

export function libraryPage(
  view: View,
  db: Database,
  library: Library,
  asked: Asked,
): Html {
  const { texts, format, language } = view;
  const films = chosen(view, library.movies, asked);
  const series = chosen(view, library.series, asked);
  const none = films.length === 0 && series.length === 0;
  const all = library.movies.length + library.series.length;
  return layout(
    view,
    texts.library,
    html`<form method="get" action="/" role="search" class="search">
        <label for="q">${texts.search}</label>
        <input id="q" name="q" type="search" value="${asked.search}" />
        <label for="sort">${texts.sortBy}</label>
        <select id="sort" name="sort">
          ${(["size", "name"] as const).map(
            (sort) =>
              html`<option
                value="${sort}"
                ${sort === asked.sort && html`selected`}
              >
                ${texts.sorts[sort]}
              </option>`,
          )}
        </select>
        <button>${texts.apply}</button>
      </form>
      ${library.failed.map(
        (why) =>
          html`<p class="error" role="alert">
            ${texts.appDown(phrase(language, format, why))} ${detailUnder(why)}
          </p>`,
      )}
      ${
        none &&
        library.failed.length === 0 &&
        html`<p>${all === 0 ? texts.libraryEmpty : texts.noMatch}</p>`
      }
      ${
        films.length > 0 &&
        html`<h2>${texts.movies}</h2>
          <ul class="cards">
            ${films.map((entry) => movieItem(view, db, entry))}
          </ul>`
      }
      ${
        series.length > 0 &&
        html`<h2>${texts.series}</h2>
          <ul class="cards">
            ${series.map((entry) => seriesItem(view, db, entry))}
          </ul>`
      }`,
  );
}

// The list of jobs, the page of one and the page of its confirmation.

import type { Database } from "bun:sqlite";

import { eventsOf } from "../events";
import { type Html, html } from "../html";
import { type Confirmation, confirmationOf } from "../jobs/confirmation";
import { next, TransitionError } from "../jobs/machine";
import {
  copyOf,
  filesOf,
  type Job,
  jobById,
  tasksOf,
  unitsOf,
} from "../jobs/store";
import { phrase } from "../texts";
import { csrfInput, layout, type View } from "./layout";
import { isActive, statusBlock } from "./status";

/** The seasons of a job, in order; none for a movie. */
export const seasonsOf = (db: Database, job: number): number[] =>
  unitsOf(db, job).flatMap(({ season }) => season ?? []);

/** `Title (year), seasons 1 and 2`. */
export function titleOf(view: View, db: Database, job: Job): string {
  const name = job.year === null ? job.title : `${job.title} (${job.year})`;
  const seasons = seasonsOf(db, job.id);
  return seasons.length === 0
    ? name
    : `${name}, ${view.texts.seasonList(seasons, view.format)}`;
}

export function jobsPage(view: View, db: Database, now: number): Html {
  const { texts } = view;
  const ids = db
    .query(
      `SELECT id FROM jobs ORDER BY state IN ('done', 'cancelled'),
         CASE WHEN state IN ('done', 'cancelled') THEN -id ELSE id END`,
    )
    .all() as { id: number }[];
  const jobs = ids.map(({ id }) => jobById(db, id) as Job);
  return layout(
    view,
    texts.jobs,
    jobs.length === 0
      ? html`<p>${texts.noJobs}</p>`
      : html`<ul class="cards">
          ${jobs.map(
            (job) =>
              html`<li>
                <h2>
                  <a href="/jobs/${job.id}">${titleOf(view, db, job)}</a>
                </h2>
                <p>${texts.kinds[job.kind]}</p>
                ${statusBlock(view, db, job, now)}
              </li>`,
          )}
        </ul>`,
    { live: true },
  );
}

/** What can be asked of a job as it is. */
export interface Buttons {
  confirm: boolean;
  cancel: boolean;
  retry: boolean;
  bringBack: boolean;
}

export function buttonsOf(db: Database, job: Job): Buttons {
  const cleaning = tasksOf(db, job.id).some(
    (t) => t.payload.kind === "clean_source",
  );
  let cancel = true;
  try {
    const releaseStarted = job.releaseStartedAt !== null;
    next({ ...job, releaseStarted, cleaning }, "cancel");
  } catch (error) {
    if (!(error instanceof TransitionError)) throw error;
    cancel = false;
  }
  return {
    confirm: job.state === "awaiting_confirmation",
    cancel,
    retry: job.state === "failed",
    bringBack: bringsBack(db, job),
  };
}

/**
 * A discard or a restore that found the library without what only the copy may have, and
 * no job of those units has a deletion of the originals to finish first.
 */
function bringsBack(db: Database, job: Job): boolean {
  if (job.state !== "failed" || job.error?.code !== "only_copy") return false;
  return unitsOf(db, job.id).every(({ unit }) => {
    const pending = db
      .query(
        `SELECT 1 FROM jobs j JOIN job_units u ON u.job_id = j.id
         WHERE u.unit = ? AND j.release_started_at IS NOT NULL
           AND j.state NOT IN ('done', 'cancelled')`,
      )
      .get(unit);
    return pending === null && copyOf(db, unit)?.release_started === true;
  });
}

const action = (view: View, job: Job, path: string, label: string): Html =>
  html`<form method="post" action="/jobs/${job.id}/${path}">
    ${csrfInput(view.csrf as string)}<button>${label}</button>
  </form>`;

export function jobPage(
  view: View,
  db: Database,
  id: number,
  now: number,
): Html | null {
  const job = jobById(db, id);
  if (job === null) return null;
  const { texts, format, language } = view;
  const title = titleOf(view, db, job);
  const buttons = buttonsOf(db, job);
  const files = filesOf(db, id);
  const events = eventsOf(db, id);
  return layout(
    view,
    title,
    html`<p>${texts.kinds[job.kind]}</p>
      ${statusBlock(view, db, job, now)}
      <div class="buttons">
        ${
          buttons.confirm &&
          html`<p>
            <a class="button" href="/jobs/${id}/confirm">${texts.review}</a>
          </p>`
        }
        ${buttons.bringBack && action(view, job, "bring-back", texts.bringBack)}
        ${buttons.retry && action(view, job, "retry", texts.retry)}
        ${buttons.cancel && action(view, job, "cancel", texts.cancel)}
      </div>
      <h2>${texts.files}</h2>
      ${
        files.length === 0
          ? html`<p>${texts.noFiles}</p>`
          : html`<ul class="files">
              ${files.map(
                (f) =>
                  html`<li>
                    <span class="path">${f.unit}/${f.path}</span>
                    <span>${format.fileSize(f.size)}</span>
                  </li>`,
              )}
            </ul>`
      }
      <h2>${texts.history}</h2>
      <ol class="history">
        ${events.map(
          ({ at, event }) =>
            html`<li>
              <time datetime="${new Date(at).toISOString()}"
                >${format.date(at)}</time
              >
              ${phrase(language, format, event)}
              ${
                "detail" in event.data &&
                event.data.detail !== null &&
                html`<span class="detail" lang="en">${event.data.detail}</span>`
              }
            </li>`,
        )}
      </ol>`,
    { live: isActive(job) },
  );
}

const list = (view: View, files: { path: string; size?: number }[]): Html =>
  html`<ul class="files">
    ${files.map(
      ({ path, size }) =>
        html`<li>
          <span class="path">${path}</span>
          ${size !== undefined && html`<span>${view.format.fileSize(size)}</span>`}
        </li>`,
    )}
  </ul>`;

const section = (title: string, body: Html): Html =>
  html`<section>
    <h2>${title}</h2>
    ${body}
  </section>`;

/** How many episodes are in what is asked; `null` for a movie. */
function episodesOf(
  db: Database,
  job: Job,
  confirmation: Confirmation,
): number | null {
  if (job.media !== "series") return null;
  const asked = eventsOf(db, job.id)
    .map(({ event }) => event)
    .findLast((event) => event.code === "asked");
  if (asked?.code === "asked" && asked.data.episodes !== undefined) {
    return asked.data.episodes;
  }
  return confirmation.files.filter(({ path }) =>
    /\.(mkv|mp4|avi|m4v|ts)$/i.test(path),
  ).length;
}

/** What is deleted, from where, what stays and what to be warned of. */
export function confirmationPage(
  view: View,
  db: Database,
  id: number,
): Html | null {
  const job = jobById(db, id);
  const confirmation = confirmationOf(db, id);
  if (job === null || confirmation === null) return null;
  const { texts, format, language } = view;
  const { files, bytes, warnings, differ, missing, replaced, instead } =
    confirmation;
  const title = titleOf(view, db, job);
  const episodes = episodesOf(db, job, confirmation);
  const seasons = seasonsOf(db, id);
  const what = texts.confirm[job.kind];
  const others =
    job.kind === "archive"
      ? filesOf(db, id).filter((f) => !f.tracked).length
      : 0;
  return layout(
    view,
    title,
    html`<dl>
        ${
          seasons.length > 0 &&
          html`<dt>${texts.seasonsLabel(seasons.length)}</dt>
            <dd>${format.list(seasons.map((n) => format.number(n)))}</dd>`
        }
        ${
          episodes !== null &&
          html`<dt>${texts.episodesLabel}</dt>
            <dd>${format.number(episodes)}</dd>`
        }
        <dt>${texts.sizeLabel}</dt>
        <dd>${format.size(bytes)}</dd>
      </dl>
      <p><strong>${what.deletes}</strong> ${what.stays}</p>
      ${
        (warnings.length > 0 || others > 0) &&
        html`<ul class="warnings">
          ${warnings.map(
            (warning) => html`<li>${phrase(language, format, warning)}</li>`,
          )}
          ${others > 0 && html`<li>${texts.otherFiles(others, format)}</li>`}
        </ul>`
      }
      ${section(what.list, list(view, files))}
      ${
        replaced.length > 0 &&
        html`${section(texts.replaced, list(view, replaced))}
        ${section(texts.instead, list(view, instead))}`
      }
      ${
        differ.length > 0 &&
        section(
          texts.differ,
          list(
            view,
            differ.map((path) => ({ path })),
          ),
        )
      }
      ${
        missing.length > 0 &&
        section(
          texts.missing,
          list(
            view,
            missing.map((path) => ({ path })),
          ),
        )
      }
      <form method="post" action="/jobs/${id}/confirm">
        ${csrfInput(view.csrf as string)}
        <input
          type="hidden"
          name="selection_hash"
          value="${confirmation.selectionHash}"
        />
        <button class="danger">${what.button(job.title)}</button>
      </form>
      <p><a href="/jobs/${id}">${texts.notNow}</a></p>`,
  );
}

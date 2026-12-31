// How a job stands: its state, what it waits for and how far its task is. The job's page, the
// list of jobs and the fragment that refreshes them show the same.

import type { Database } from "bun:sqlite";

import { type Html, html } from "../html";
import { type KeptProgress, progressOf } from "../jobs/progress";
import type { Job } from "../jobs/store";

import { phrase } from "../texts";
import { outdated } from "./header";
import { detailUnder, type View } from "./layout";

/** A report older than this says nothing of the speed there is now. */
const FRESH_MS = 30_000;

/** While it may move by itself: it is worth asking again. */
export const isActive = (job: Job): boolean =>
  !["done", "failed", "cancelled", "awaiting_confirmation"].includes(job.state);

function waiting(view: View, job: Job): Html | false {
  const { texts, language, format } = view;
  if (job.waitReason === null) return false;
  const behind =
    job.waitReason === "worker_offline" ? outdated(view.header) : null;
  const why =
    behind !== null
      ? texts.header.outdated[behind]
      : texts.waits[job.waitReason];
  const data = behind === null ? job.waitData : null;
  // A failure of the worker is what is being waited for: its sentence is said already.
  const more =
    data !== null && data.code !== "worker_failed"
      ? phrase(language, format, data)
      : null;
  return html`<p class="wait">
      <strong>${texts.waiting}</strong> ${why}. ${more}
    </p>
    ${data !== null && detailUnder(data)}`;
}

function paused(view: View, why: string): Html {
  return html`<p class="wait">
    <strong>${view.texts.paused}</strong>
    <span class="detail" lang="en">${why}</span>
  </p>`;
}

function moving(
  view: View,
  job: Job,
  progress: KeptProgress,
  now: number,
): Html {
  const { texts, format } = view;
  const { phase, bytes_done: done, bytes_total: total, file } = progress;
  // "Copying" is the state too, and once is enough.
  const what =
    texts.phases[phase] === texts.states[job.state]
      ? null
      : texts.phases[phase];
  const speed =
    progress.busy === null && now - progress.at <= FRESH_MS
      ? progress.rate
      : null;
  return html`<p>
      ${what} ${file !== null && html`<span class="path">${file}</span>`}
    </p>
    ${progress.busy !== null && paused(view, progress.busy)}
    ${
      total > 0 &&
      html`<p class="figures">
        <progress
          max="${total}"
          value="${done}"
          aria-label="${texts.progress}"
        ></progress>
        ${texts.done(format.fileSize(done), format.fileSize(total))}
        ${
          speed !== null &&
          html`<span class="speed">${format.rate(speed)}</span>
            <span class="eta"
              >${texts.left(format.duration((total - done) / speed))}</span
            >`
        }
      </p>`
    }`;
}

export function statusBlock(
  view: View,
  db: Database,
  job: Job,
  now: number,
): Html {
  const { texts, language, format } = view;
  const progress = isActive(job) ? progressOf(db, job.id) : null;
  return html`<div
    class="job-status"
    data-fragment="/jobs/${job.id}/fragment"
    data-state="${job.state}"
    ${isActive(job) && html`data-live`}
  >
    <p class="state state-${job.state}">${texts.states[job.state]}</p>
    ${waiting(view, job)}
    ${
      job.error !== null &&
      html`<p class="error">${phrase(language, format, job.error)}</p>
        ${detailUnder(job.error)}`
    }
    ${progress !== null && job.waitReason !== "worker_offline" && moving(view, job, progress, now)}
  </div>`;
}

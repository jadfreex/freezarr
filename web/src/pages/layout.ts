// The frame of every page.

import { CSRF_FIELD } from "../auth";
import { type Coded, detailOf } from "../codes";
import { type Format, formatter } from "../format";
import { type Html, html } from "../html";
import { type Language, LANGUAGES } from "../language";
import { languageNames, type Texts, texts } from "../texts";
import { type Header, outdated } from "./header";

/** What a page needs to speak a language. */
export interface View {
  language: Language;
  texts: Texts;
  format: Format;
  /** With it, the page is one of a session, which can be closed and change its language. */
  csrf?: string;
  /** Only on the pages of a session. */
  header?: Header;
}

export const viewIn = (
  language: Language,
  timeZone: string,
  csrf?: string,
  header?: Header,
): View => ({
  language,
  texts: texts[language],
  format: formatter(language, timeZone),
  ...(csrf !== undefined && { csrf }),
  ...(header !== undefined && { header }),
});

/** The hidden field that every form of a session carries. */
export const csrfInput = (token: string): Html =>
  html`<input type="hidden" name="${CSRF_FIELD}" value="${token}" />`;

/** Without JavaScript: each language is a button that sends its own value. */
const selector = (view: View, csrf: string): Html =>
  html`<form
    method="post"
    action="/language"
    aria-label="${view.texts.language}"
  >
    ${csrfInput(csrf)}${LANGUAGES.map(
      (language) =>
        html`<button
          name="language"
          value="${language}"
          lang="${language}"
          aria-pressed="${String(language === view.language)}"
        >
          ${languageNames[language]}
        </button>`,
    )}
  </form>`;

/** The worker, the disk and what waits for a confirmation. */
function status(view: View, header: Header): Html {
  const { texts, format } = view;
  const { worker, awaiting, now } = header;
  const behind = outdated(header);
  const disk = worker?.disk;
  return html`<ul class="status">
    ${
      behind !== null
        ? html`<li class="error">${texts.header.outdated[behind]}</li>`
        : html`<li>
              ${
                worker === null
                  ? texts.header.never
                  : texts.header.seen(
                      format.ago(Math.max(0, now - worker.seenAt) / 1000),
                    )
              }
            </li>
            <li>
              ${
                disk?.state === "ready"
                  ? texts.header.free(format.size(disk.free_bytes))
                  : disk?.state === "missing"
                    ? texts.header.noDisk
                    : texts.header.diskUnknown
              }
            </li>`
    }
    ${
      awaiting.length > 0 &&
      html`<li>
        <a
          href="${awaiting.length === 1 ? `/jobs/${awaiting[0]}/confirm` : "/jobs"}"
          >${texts.header.awaiting(awaiting.length, format)}</a
        >
      </li>`
    }
  </ul>`;
}

export interface Frame {
  /** The script that refreshes the progress. */
  live?: boolean;
}

export function layout(
  view: View,
  title: string,
  body: Html,
  { live = false }: Frame = {},
): Html {
  const { language, texts, csrf, header } = view;
  const actions =
    csrf !== undefined &&
    html`<nav>
        <a href="/">${texts.library}</a>
        <a href="/jobs">${texts.jobs}</a>
        <a href="/archived">${texts.archived}</a>
      </nav>
      <div class="actions">
        ${selector(view, csrf)}
        <form method="post" action="/logout">
          ${csrfInput(csrf)}<button>${texts.signOut}</button>
        </form>
      </div>`;
  return html`<!doctype html>
    <html lang="${language}">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${title} · ${texts.appName}</title>
        <link rel="stylesheet" href="/app.css" />
        ${live && html`<script src="/app.js" defer></script>`}
      </head>
      <body>
        <header>
          <p class="brand">${texts.appName}</p>
          ${actions} ${header !== undefined && status(view, header)}
        </header>
        <main>
          <h1>${title}</h1>
          ${body}
        </main>
      </body>
    </html>`;
}

/** The technical words of a code, in their own language, under the translated ones. */
export function detailUnder(why: Coded): Html | false {
  const detail = detailOf(why);
  return (
    detail !== null && html`<span class="detail" lang="en">${detail}</span>`
  );
}

/** A page that only says what went wrong, with the way back. */
export const problemPage = (
  view: View,
  title: string,
  why?: string | Html,
): Html =>
  layout(
    view,
    title,
    html`${why !== undefined && html`<p>${why}</p>`}
      <p><a href="/">${view.texts.toStart}</a></p>`,
  );

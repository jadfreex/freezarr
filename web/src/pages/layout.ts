// The frame of every page.

import { CSRF_FIELD } from "../auth";
import { type Format, formatter } from "../format";
import { type Html, html } from "../html";
import { type Language, LANGUAGES } from "../language";
import { languageNames, type Texts, texts } from "../texts";

/** What a page needs to speak a language. */
export interface View {
  language: Language;
  texts: Texts;
  format: Format;
  /** With it, the page is one of a session, which can be closed and change its language. */
  csrf?: string;
}

export const viewIn = (
  language: Language,
  timeZone: string,
  csrf?: string,
): View => ({
  language,
  texts: texts[language],
  format: formatter(language, timeZone),
  ...(csrf !== undefined && { csrf }),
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

export function layout(view: View, title: string, body: Html): Html {
  const { language, texts, csrf } = view;
  const actions =
    csrf !== undefined &&
    html`<div class="actions">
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
      </head>
      <body>
        <header>
          <a href="/">${texts.appName}</a>
          ${actions}
        </header>
        <main>
          <h1>${title}</h1>
          ${body}
        </main>
      </body>
    </html>`;
}

/** A page that only says what went wrong, with the way back. */
export const problemPage = (view: View, title: string, why?: string): Html =>
  layout(
    view,
    title,
    html`${why !== undefined && html`<p>${why}</p>`}
      <p><a href="/">${view.texts.toStart}</a></p>`,
  );

// The frame of every page.

import { CSRF_FIELD } from "../auth";
import { type Html, html } from "../html";
import { texts } from "../texts";

/** The hidden field that every form of a session carries. */
export const csrfInput = (token: string): Html =>
  html`<input type="hidden" name="${CSRF_FIELD}" value="${token}" />`;

/** With a CSRF token the page is one of a session, which can be closed from it. */
export function layout(title: string, body: Html, csrf?: string): Html {
  const signOut =
    csrf !== undefined &&
    html`<form method="post" action="/logout">
      ${csrfInput(csrf)}<button>${texts.signOut}</button>
    </form>`;
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${title} · ${texts.appName}</title>
        <link rel="stylesheet" href="/app.css" />
      </head>
      <body>
        <header>
          <a href="/">${texts.appName}</a>
          ${signOut}
        </header>
        <main>
          <h1>${title}</h1>
          ${body}
        </main>
      </body>
    </html>`;
}

/** A page that only says what went wrong, with the way back. */
export const problemPage = (title: string, why?: string): Html =>
  layout(
    title,
    html`${why !== undefined && html`<p>${why}</p>`}
      <p><a href="/">${texts.toStart}</a></p>`,
  );

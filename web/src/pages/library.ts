// The start page.

import { type Html, html } from "../html";
import { layout, type View } from "./layout";

export const libraryPage = (view: View): Html =>
  layout(view, view.texts.library, html`<p>${view.texts.libraryEmpty}</p>`);

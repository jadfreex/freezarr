// The start page. The list of titles comes with the clients of Sonarr and Radarr.

import { type Html, html } from "../html";
import { texts } from "../texts";
import { layout } from "./layout";

export const libraryPage = (csrf: string): Html =>
  layout(texts.library, html`<p>${texts.libraryEmpty}</p>`, csrf);

// What the routes of the jobs read from a form.

import type { Media } from "./store";

/** A positive whole number, or `null`. */
export function idOf(text: string | null | undefined): number | null {
  if (typeof text !== "string" || !/^[1-9][0-9]{0,14}$/.test(text)) return null;
  return Number(text);
}

export type NewJobForm =
  | { kind: "archive"; media: Media; appId: number; seasons: number[] }
  | { kind: "restore" | "discard"; units: string[] };

/** `null` for a form that asks for nothing that there is. */
export function newJobForm(form: URLSearchParams): NewJobForm | null {
  const kind = form.get("kind");
  if (kind === "restore" || kind === "discard") {
    const units = form.getAll("unit");
    return units.length === 0 ? null : { kind, units };
  }
  const media = form.get("media");
  const appId = idOf(form.get("app_id"));
  if (kind !== "archive" || appId === null) return null;
  if (media === "movie") return { kind, media, appId, seasons: [] };
  const seasons = form
    .getAll("season")
    .map((text) =>
      /^(0|[1-9][0-9]{0,4})$/.test(text) ? Number(text) : Number.NaN,
    );
  const bad = seasons.length === 0 || seasons.some(Number.isNaN);
  return media !== "series" || bad ? null : { kind, media, appId, seasons };
}

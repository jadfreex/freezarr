// Which of the two languages a page or a notice takes. The chosen one is kept in the
// database and not in a cookie: there is one user, and the notices speak it too.

import type { Database } from "bun:sqlite";

export const LANGUAGES = ["en", "es"] as const;
export type Language = (typeof LANGUAGES)[number];

export const isLanguage = (value: unknown): value is Language =>
  LANGUAGES.includes(value as Language);

/** The one of ours that `Accept-Language` likes best, if it asks for any. */
export function acceptedLanguage(header: string | null): Language | null {
  let best: { language: Language; quality: number } | null = null;
  for (const part of (header ?? "").split(",")) {
    const [tag = "", ...params] = part.split(";").map((p) => p.trim());
    const language = tag.split("-")[0]?.toLowerCase();
    if (!isLanguage(language)) continue;
    const weight = params.find((p) => p.startsWith("q="));
    const quality = weight === undefined ? 1 : Number(weight.slice(2));
    // `q=0` says that it is not wanted. Among equals, the first one.
    if (quality > 0 && (best === null || quality > best.quality)) {
      best = { language, quality };
    }
  }
  return best?.language ?? null;
}

/** `null` while nothing has been chosen. */
export function savedLanguage(db: Database): Language | null {
  const found = db
    .query("SELECT language FROM settings WHERE id = 1")
    .get() as { language: Language | null } | null;
  return found?.language ?? null;
}

export function saveLanguage(db: Database, language: Language): void {
  db.query(
    "INSERT INTO settings (id, language) VALUES (1, ?) " +
      "ON CONFLICT (id) DO UPDATE SET language = excluded.language",
  ).run(language);
}

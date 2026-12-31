// The notices of a job: when it asks for a confirmation, ends or fails. In the chosen
// language, or in English, with a link to the job. A failure of Telegram is logged and changes
// nothing else.

import type { Database } from "bun:sqlite";

import type { Telegram } from "../clients/telegram";
import { type Coded, detailOf, type JobKind } from "../codes";
import type { Config } from "../config";
import { formatter } from "../format";
import { type Language, savedLanguage } from "../language";
import { phrase, texts } from "../texts";

/** `changed`: a confirmation was thrown away and the job starts over. */
export type NoticeKind = "confirm" | "done" | "failed" | "changed";

export interface NoticeJob {
  id: number;
  kind: JobKind;
  title: string;
  /** Empty for a movie. */
  seasons: number[];
  /** What went wrong, under a failure. */
  why?: Coded;
}

type Where = Pick<Config, "publicOrigin" | "timeZone">;

export function noticeText(
  { publicOrigin, timeZone }: Where,
  language: Language,
  notice: NoticeKind,
  { id, kind, title, seasons, why }: NoticeJob,
): string {
  const format = formatter(language, timeZone);
  const { notices } = texts[language];
  const subject = notices.titled(title, seasons, format);
  const lines = [notices[notice][kind](subject)];
  if (why !== undefined) {
    lines.push(phrase(language, format, why));
    const detail = detailOf(why);
    if (detail !== null) lines.push(detail);
  }
  lines.push(`${publicOrigin}/jobs/${id}`);
  return lines.join("\n");
}

export interface Notifier {
  config: Where;
  db: Database;
  /** `null` without Telegram configured. */
  telegram: Telegram | null;
  log?: (line: string) => void;
}

/** Whether it was sent. It never throws: the job goes on either way. */
export async function notify(
  { config, db, telegram, log = console.error }: Notifier,
  notice: NoticeKind,
  job: NoticeJob,
): Promise<boolean> {
  if (telegram === null) return false;
  try {
    const language = savedLanguage(db) ?? "en";
    await telegram.send(noticeText(config, language, notice, job));
    return true;
  } catch (error) {
    // The message of an error of a client holds no token.
    log(`freezarr: telegram: ${(error as Error).message}`);
    return false;
  }
}

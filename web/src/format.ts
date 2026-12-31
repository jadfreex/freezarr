// Dates, numbers and sizes as each language writes them, in the time zone of `TZ`.

import type { Language } from "./language";

export interface Format {
  /** A date and an hour, from milliseconds since 1970. */
  date(ms: number): string;
  number(value: number): string;
  /** In GB of 1000 million bytes, as the worker prints them. */
  size(bytes: number): string;
  list(items: readonly string[]): string;
}

export function formatter(language: Language, timeZone: string): Format {
  const date = new Intl.DateTimeFormat(language, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone,
  });
  const number = new Intl.NumberFormat(language);
  const size = new Intl.NumberFormat(language, {
    style: "unit",
    unit: "gigabyte",
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const list = new Intl.ListFormat(language);
  return {
    date: (ms) => date.format(ms),
    number: (value) => number.format(value),
    size: (bytes) => size.format(bytes / 1e9),
    list: (items) => list.format(items),
  };
}

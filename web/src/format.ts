// Dates, numbers and sizes as each language writes them, in the time zone of `TZ`.

import type { Language } from "./language";

export interface Format {
  /** A date and an hour, from milliseconds since 1970. */
  date(ms: number): string;
  number(value: number): string;
  /** In GB of 1000 million bytes, as the worker prints them. */
  size(bytes: number): string;
  list(items: readonly string[]): string;
  /** A size in the unit that reads best, for single files. */
  fileSize(bytes: number): string;
  rate(bytesPerSecond: number): string;
  /** Roughly: seconds, minutes, or hours and minutes. */
  duration(seconds: number): string;
  /** How long ago something was, from a number of seconds. */
  ago(seconds: number): string;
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
  const unit = (name: string, digits: number) =>
    new Intl.NumberFormat(language, {
      style: "unit",
      unit: name,
      maximumFractionDigits: digits,
    });
  const [kb, mb, gb, mbs] = [
    unit("kilobyte", 0),
    unit("megabyte", 0),
    unit("gigabyte", 1),
    unit("megabyte-per-second", 1),
  ];
  const [seconds, minutes, hours] = [
    unit("second", 0),
    unit("minute", 0),
    unit("hour", 0),
  ];
  const ago = new Intl.RelativeTimeFormat(language, { numeric: "always" });
  return {
    date: (ms) => date.format(ms),
    number: (value) => number.format(value),
    size: (bytes) => size.format(bytes / 1e9),
    list: (items) => list.format(items),
    fileSize: (bytes) =>
      bytes >= 1e9
        ? gb.format(bytes / 1e9)
        : bytes >= 1e6
          ? mb.format(bytes / 1e6)
          : kb.format(bytes / 1e3),
    rate: (speed) => mbs.format(speed / 1e6),
    duration: (value) => {
      if (value < 60) return seconds.format(Math.ceil(value));
      if (value < 3600) return minutes.format(Math.ceil(value / 60));
      const whole = Math.ceil(value / 60);
      const rest = whole % 60;
      const first = hours.format(Math.floor(whole / 60));
      return rest === 0 ? first : `${first} ${minutes.format(rest)}`;
    },
    ago: (value) =>
      value < 60
        ? ago.format(-Math.floor(value), "second")
        : value < 3600
          ? ago.format(-Math.floor(value / 60), "minute")
          : value < 86400
            ? ago.format(-Math.floor(value / 3600), "hour")
            : ago.format(-Math.floor(value / 86400), "day"),
  };
}

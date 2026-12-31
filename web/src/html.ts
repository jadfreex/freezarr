// The only way to make HTML: what is put into a template is escaped, unless it is HTML already.

export class Html {
  constructor(readonly value: string) {}
}

type Part = Html | string | number | null | undefined | false | Part[];

const render = (part: Part): string => {
  if (Array.isArray(part)) return part.map(render).join("");
  if (part instanceof Html) return part.value;
  if (part === null || part === undefined || part === false) return "";
  return Bun.escapeHTML(String(part));
};

export const html = (strings: TemplateStringsArray, ...parts: Part[]): Html =>
  new Html(
    strings.reduce(
      (made, text, i) =>
        made + text + (i < parts.length ? render(parts[i]) : ""),
      "",
    ),
  );

// The web as a person without JavaScript uses it: it reads pages and sends their forms.

import { Fatal, sleep, type World } from "./apps";

export interface Form {
  action: string;
  fields: [string, string][];
  /** What the form holds, to tell one from another. */
  html: string;
}

const unescape = (text: string) =>
  text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#x27;", "'")
    .replaceAll("&amp;", "&");

const attribute = (tag: string, name: string): string | null => {
  const found = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return found === null ? null : unescape(found[1]!);
};

/** The forms of a page, with what they send as they are: without ticked boxes. */
export function formsOf(page: string): Form[] {
  return [...page.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/g)].map(
    ([, open, inner]) => ({
      action: attribute(open!, "action") ?? "",
      html: inner!,
      fields: [...inner!.matchAll(/<input\b[^>]*>/g)]
        .map(([tag]) => tag)
        .filter((tag) => attribute(tag, "type") === "hidden")
        .map((tag): [string, string] => [
          attribute(tag, "name")!,
          attribute(tag, "value")!,
        ]),
    }),
  );
}

export class Web {
  private cookie = "";

  constructor(private world: World) {}

  private get base() {
    return this.world.webUrl();
  }

  get origin() {
    return `https://localhost:${this.world.ports.caddy}`;
  }

  async get(path: string): Promise<{ status: number; page: string }> {
    const answer = await fetch(`${this.base}${path}`, {
      redirect: "manual",
      headers: { cookie: this.cookie },
      ...this.world.tls(),
    });
    return { status: answer.status, page: await answer.text() };
  }

  async signIn() {
    const answer = await fetch(`${this.base}/login`, {
      method: "POST",
      redirect: "manual",
      headers: { origin: this.origin },
      body: new URLSearchParams({ password: this.world.password }),
      ...this.world.tls(),
    });
    if (answer.status !== 303) throw new Error(`sign-in: ${answer.status}`);
    this.cookie = answer.headers.get("set-cookie")!.split(";")[0]!;
    this.world.secrets.push(this.cookie.slice(this.cookie.indexOf("=") + 1));
  }

  async send(form: Form, more: [string, string][] = []) {
    const answer = await fetch(`${this.base}${form.action}`, {
      method: "POST",
      redirect: "manual",
      headers: { origin: this.origin, cookie: this.cookie },
      body: new URLSearchParams([...form.fields, ...more]),
      ...this.world.tls(),
    });
    return {
      status: answer.status,
      location: answer.headers.get("location"),
      page: await answer.text(),
    };
  }

  /** The first form of a page that holds, looking again while there is none. */
  async form(
    path: string,
    holds: (form: Form) => boolean,
    seconds = 150,
  ): Promise<Form> {
    const end = Date.now() + seconds * 1000;
    for (;;) {
      const { page } = await this.get(path);
      const found = formsOf(page).find(holds);
      if (found !== undefined) return found;
      if (Date.now() > end) {
        throw new Error(`${path} never had the form that was looked for`);
      }
      await sleep(2000);
    }
  }

  private async asked(form: Form, more: [string, string][] = []) {
    const { status, location, page } = await this.send(form, more);
    const id = /^\/jobs\/(\d+)$/.exec(location ?? "")?.[1];
    if (status !== 303 || id === undefined) {
      throw new Error(`${form.action}: ${status} ${said(page)}`);
    }
    return Number(id);
  }

  /** The form that archives a movie or a series, from its button in the library. */
  archiveForm(title: string): Promise<Form> {
    return this.form("/", (form) =>
      form.html.includes(`aria-label="Archive: ${title}"`),
    );
  }

  async archive(title: string, ...seasons: number[]): Promise<number> {
    const form = await this.archiveForm(title);
    return this.asked(
      form,
      seasons.map((n): [string, string] => ["season", String(n)]),
    );
  }

  private unitForm(kind: "restore" | "discard", unit: string) {
    return this.form("/archived", (form) => {
      const fields = new Map(form.fields);
      return fields.get("kind") === kind && fields.get("unit") === unit;
    });
  }

  async ofUnit(kind: "restore" | "discard", unit: string): Promise<number> {
    return this.asked(await this.unitForm(kind, unit));
  }

  /** The state of a job and what its page says of it. */
  async job(id: number): Promise<{ state: string; page: string; why: string }> {
    const { page } = await this.get(`/jobs/${id}`);
    const state = /class="state state-(\w+)"/.exec(page)?.[1] ?? "?";
    const why = [...page.matchAll(/<p class="(?:wait|error|detail)"[^>]*>([\s\S]*?)<\/p>/g)]
      .map(([, inner]) => said(inner!))
      .join(" ");
    return { state, page, why };
  }

  /** Waits until a job is in a state, or says where it stayed. */
  async reaches(
    id: number,
    state: string,
    seconds = 480,
    also: (why: string) => boolean = () => true,
  ) {
    const end = Date.now() + seconds * 1000;
    for (;;) {
      const found = await this.job(id);
      if (found.state === state && also(found.why)) return found;
      const lost = found.state === "failed" && state !== "failed";
      if (lost || Date.now() > end) {
        throw new Error(
          `job ${id} did not get to ${state}: it is ${found.state}. ${found.why}`,
        );
      }
      await sleep(2000);
    }
  }

  async confirmation(id: number): Promise<string> {
    await this.reaches(id, "awaiting_confirmation");
    return (await this.get(`/jobs/${id}/confirm`)).page;
  }

  async confirm(id: number) {
    await this.reaches(id, "awaiting_confirmation");
    const form = await this.form(`/jobs/${id}/confirm`, (f) =>
      f.action.endsWith("/confirm"),
    );
    const { status, page } = await this.send(form);
    if (status !== 303) throw new Error(`confirm: ${status} ${said(page)}`);
  }

  async finish(id: number) {
    await this.confirm(id);
    await this.reaches(id, "done", 900);
  }

  async cancel(id: number) {
    const form = await this.form(`/jobs/${id}`, (f) =>
      f.action.endsWith("/cancel"),
    );
    const { status, page } = await this.send(form);
    if (status !== 303) throw new Error(`cancel: ${status} ${said(page)}`);
    await this.reaches(id, "cancelled");
  }

  async readDisk() {
    const form = await this.form("/archived", (f) =>
      f.action.endsWith("/archived/read"),
    );
    const { status } = await this.send(form);
    if (status !== 303) throw new Fatal(`read the disk: ${status}`);
  }
}

/** The words of a piece of a page. */
export const said = (html: string): string =>
  unescape(
    (/<main>([\s\S]*)<\/main>/.exec(html)?.[1] ?? html)
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
  ).slice(0, 600);

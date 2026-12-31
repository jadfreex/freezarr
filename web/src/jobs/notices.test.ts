// Jellyfin after a change, and the notices by Telegram.

import { afterEach, expect, test } from "bun:test";

import { type Answer, fakeApp } from "../../test/fake-app";
import { telegramSent } from "../../test/recorded";
import { jellyfin } from "../clients/jellyfin";
import { telegram } from "../clients/telegram";
import type { Clock } from "../clock";
import { coded } from "../codes";
import { openDatabase } from "../db";
import { saveLanguage } from "../language";
import { awaitJellyfin, type Change } from "./jellyfin-check";
import { notify, type NoticeJob, noticeText } from "./notify";

const apps: ReturnType<typeof fakeApp>[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.stop();
});

function serving(answers: Record<string, Answer | Answer[]>) {
  const app = fakeApp(answers);
  apps.push(app);
  return app;
}

const PREFIX = "/media";
const UNIT = "tv/Serie (2001)/Season 02";
const INSIDE = `${PREFIX}/${UNIT}/e1.mkv`;
// Its folder starts like the unit.
const NEXT = `${PREFIX}/${UNIT} extras/e1.mkv`;

const items = (...paths: string[]): Answer => ({
  body: { Items: paths.map((Path) => ({ Path, Type: "Episode" })) },
});

const change = (kind: Change["kind"]): Change => ({
  kind,
  units: [{ unit: UNIT, videos: ["e1.mkv", "e2.mkv"] }],
});

/** A clock that only moves when something sleeps. */
function steps(): Clock {
  let now = 0;
  return {
    now: () => now,
    async sleep(ms) {
      now += ms;
    },
  };
}

async function looking(
  list: Answer | Answer[],
  kind: Change["kind"],
  report: Answer = { status: 204, text: "" },
) {
  const app = serving({
    "GET /Items": list,
    "POST /Library/Media/Updated": report,
  });
  const client = jellyfin({ url: app.url, apiKey: "jellyfin-key" });
  const clock = steps();
  const warning = await awaitJellyfin(client, PREFIX, change(kind), clock);
  const reports = app.received.filter((r) => r.method === "POST");
  return { warning, reports, seconds: clock.now() / 1000, app };
}

test("what was removed is gone from Jellyfin", async () => {
  const at = await looking(items(NEXT), "removed");
  expect([at.warning, at.seconds, at.reports]).toEqual([null, 0, []]);

  const later = await looking(
    [items(INSIDE, NEXT), items(INSIDE), items(NEXT)],
    "removed",
  );
  expect([later.warning, later.seconds, later.reports]).toEqual([null, 20, []]);
});

test("what came back is in Jellyfin only with all its videos", async () => {
  const one = items(INSIDE);
  const both = items(INSIDE, `${PREFIX}/${UNIT}/e2.mkv`);
  const found = await looking([items(), one, both], "added");
  expect([found.warning, found.seconds, found.reports]).toEqual([null, 20, []]);
});

test("after 180 s it is told, and it waits 180 s more", async () => {
  const still = items(INSIDE);
  // The 19 looks of the first wait, and one more.
  const answers = [...Array<Answer>(20).fill(still), items()];
  const told = await looking(answers, "removed");
  expect(told.warning).toBeNull();
  expect(told.seconds).toBe(190);
  expect(told.reports.map((r) => r.body)).toEqual([
    { Updates: [{ Path: `${PREFIX}/${UNIT}`, UpdateType: "Deleted" }] },
  ]);

  const added = await looking(items(), "added");
  expect(added.reports.map((r) => r.body)).toEqual([
    { Updates: [{ Path: `${PREFIX}/${UNIT}`, UpdateType: "Created" }] },
  ]);
});

test("if it never shows the change, there is a warning, not a failure", async () => {
  const never = await looking(items(INSIDE), "removed");
  expect(never.warning).toEqual(
    coded("jellyfin_not_updated", { detail: null }),
  );
  expect(never.seconds).toBe(360);
  expect(never.app.calls()).toHaveLength(19 * 2 + 1);

  // Nor does a Jellyfin that fails, also when it is told.
  const broken = await looking(
    { status: 500, body: { title: "jellyfin-key is broken" } },
    "removed",
    { status: 401 },
  );
  expect(broken.warning).toEqual(
    coded("jellyfin_not_updated", {
      detail: "Jellyfin answered with an error (500). *** is broken",
    }),
  );
  expect(broken.seconds).toBe(360);
});

const TOKEN = "123456:a-secret-bot-token";
const where = {
  publicOrigin: "https://freezarr.example.com",
  timeZone: "UTC",
};
const season: NoticeJob = {
  id: 7,
  kind: "archive",
  title: "Serie",
  seasons: [1, 2],
};
const movie: NoticeJob = {
  id: 8,
  kind: "restore",
  title: "Película <b>",
  seasons: [],
};

test("a notice says what happened, in its language, with a link to the job", () => {
  expect(noticeText(where, "en", "confirm", season)).toBe(
    "“Serie”, seasons 1 and 2: the copy is verified. Confirm that the original " +
      "can be deleted.\nhttps://freezarr.example.com/jobs/7",
  );
  expect(noticeText(where, "es", "done", movie)).toBe(
    "«Película <b>»: de vuelta en la biblioteca.\n" +
      "https://freezarr.example.com/jobs/8",
  );
  const failed = {
    ...season,
    seasons: [2],
    why: coded("worker_failed", { error: "io", detail: "disk full" }),
  };
  expect(noticeText(where, "es", "failed", failed).split("\n")).toEqual([
    "«Serie», temporada 2: no se pudo archivar.",
    "No se pudo leer o escribir un archivo",
    "disk full",
    "https://freezarr.example.com/jobs/7",
  ]);
  // Every kind of job has its words for every notice.
  for (const language of ["en", "es"] as const) {
    for (const notice of ["confirm", "done", "failed"] as const) {
      const said = (["archive", "restore", "discard"] as const).map((kind) =>
        noticeText(where, language, notice, { ...movie, kind }),
      );
      expect(new Set(said).size).toBe(3);
    }
  }
});

test("Telegram hears the chosen language, or English", async () => {
  const app = serving({ "*": { body: telegramSent } });
  const db = openDatabase(":memory:");
  const bot = telegram({ botToken: TOKEN, chatId: "-100" }, { api: app.url });
  const notifier = { config: where, db, telegram: bot };
  const sent = () => (app.received.at(-1)?.body as { text: string }).text;

  expect(await notify(notifier, "done", movie)).toBe(true);
  expect(sent()).toContain("is restored.");
  saveLanguage(db, "es");
  expect(await notify(notifier, "done", movie)).toBe(true);
  expect(sent()).toContain("de vuelta en la biblioteca.");

  // Without Telegram there is nothing to send.
  expect(await notify({ ...notifier, telegram: null }, "done", movie)).toBe(
    false,
  );
  expect(app.received).toHaveLength(2);
  db.close();
});

test("a failure of Telegram is logged without the token, and goes no further", async () => {
  const db = openDatabase(":memory:");
  const logged: string[] = [];
  const failing = serving({
    "*": {
      status: 400,
      body: { ok: false, description: `Bad Request: ${TOKEN}` },
    },
  });
  const down = serving({});
  down.stop();
  for (const api of [failing.url, down.url]) {
    const bot = telegram({ botToken: TOKEN, chatId: "1" }, { api });
    const notifier = {
      config: where,
      db,
      telegram: bot,
      log: (line: string) => logged.push(line),
    };
    expect(await notify(notifier, "confirm", season)).toBe(false);
  }
  expect(logged).toEqual([
    "freezarr: telegram: Telegram answered with an error (400). Bad Request: ***",
    "freezarr: telegram: Telegram cannot be reached.",
  ]);
  expect(logged.join("\n")).not.toContain(TOKEN);
  db.close();
});

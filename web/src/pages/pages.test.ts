// The HTML of each page and state, in both languages. The words are spelled out here, so that
// a page that stops saying one of them fails.

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { type House, house } from "../../test/house";
import { type Coded, coded, type JobKind, type WaitReason } from "../codes";
import { type JobState, openDatabase } from "../db";
import { addEvent } from "../events";
import type { Language } from "../language";
import { headerOf } from "./header";
import { confirmationPage, jobPage, jobsPage } from "./jobs";
import { viewIn } from "./layout";

const NOW = 1_000_000_000_000;
const LANGUAGES = ["en", "es"] as const;

const view = (language: Language, db?: Database) =>
  viewIn(language, "UTC", "token", db && headerOf(db, NOW));

/** The words of each state, and the buttons of a job in it. */
const STATES: Record<
  JobState,
  { en: string; es: string; confirm?: true; cancel?: true; retry?: true }
> = {
  queued: { en: "Queued", es: "En cola", cancel: true },
  inspecting: {
    en: "Reading the files",
    es: "Leyendo los archivos",
    cancel: true,
  },
  copying: { en: "Copying", es: "Copiando", cancel: true },
  awaiting_confirmation: {
    en: "Waiting for your confirmation",
    es: "Esperando tu confirmación",
    confirm: true,
    cancel: true,
  },
  rechecking: {
    en: "Checking again",
    es: "Comprobando de nuevo",
    cancel: true,
  },
  releasing: { en: "Removing the originals", es: "Borrando los originales" },
  cleaning: { en: "Cleaning up", es: "Limpiando" },
  checking_library: {
    en: "Checking the library",
    es: "Comprobando la biblioteca",
    cancel: true,
  },
  importing: { en: "Importing", es: "Importando", cancel: true },
  deleting_archive: { en: "Deleting the copy", es: "Borrando la copia" },
  done: { en: "Done", es: "Terminado" },
  failed: { en: "Failed", es: "Fallido", cancel: true, retry: true },
  cancelled: { en: "Cancelled", es: "Cancelado" },
};

const WAITS: Record<WaitReason, { en: string; es: string }> = {
  worker_offline: { en: "The worker is off", es: "El ejecutor está apagado" },
  disk_missing: {
    en: "The archive disk is not connected",
    es: "El disco de archivo no está conectado",
  },
  library_unreachable: {
    en: "The library cannot be reached",
    es: "No se llega a la biblioteca",
  },
  no_space: {
    en: "There is not enough free space",
    es: "No hay espacio suficiente",
  },
  busy: { en: "The worker is busy", es: "El ejecutor está ocupado" },
  seeding: {
    en: "A torrent is still seeding",
    es: "Un torrent sigue sembrando",
  },
  download_in_progress: {
    en: "A download is in progress",
    es: "Hay una descarga en curso",
  },
  app_unreachable: {
    en: "An app is not answering",
    es: "Una app no responde",
  },
};

const KINDS: Record<JobKind, { en: string; es: string }> = {
  archive: { en: "Archive", es: "Archivar" },
  restore: { en: "Bring back", es: "Desarchivar" },
  discard: { en: "Discard copy", es: "Descartar copia" },
};

/** A job as it is written, with one unit. */
function written(
  db: Database,
  kind: JobKind,
  state: JobState,
  { wait = null as WaitReason | null, media = "movie" } = {},
): number {
  const { id } = db
    .query(
      `INSERT INTO jobs (kind, media, title, year, state, wait_reason, selection_hash,
         created_at, updated_at)
       VALUES (?, ?, 'Invented <b>', 2003, ?, ?, 'hash', ?, ?) RETURNING id`,
    )
    .get(kind, media, state, wait, NOW, NOW) as { id: number };
  db.query(
    "INSERT INTO job_units (job_id, unit, season, active) VALUES (?, ?, ?, 0)",
  ).run(id, `movies/Invented ${id}`, media === "movie" ? null : 1);
  return id;
}

const paragraph = (html: string, words: string) =>
  new RegExp(`<p class="state state-\\w+">${words}</p>`).test(html);

describe("every state, wait and kind of job", () => {
  for (const language of LANGUAGES) {
    for (const kind of Object.keys(KINDS) as JobKind[]) {
      test(`${kind} in ${language}`, () => {
        const db = openDatabase(":memory:");
        for (const [state, expected] of Object.entries(STATES)) {
          const id = written(db, kind, state as JobState);
          const page = jobPage(view(language), db, id, NOW)!.value;
          expect(paragraph(page, expected[language])).toBe(true);
          expect(page).toContain(`<p>${KINDS[kind][language]}</p>`);
          expect(page.includes(`/jobs/${id}/confirm`)).toBe(!!expected.confirm);
          expect(page.includes(`/jobs/${id}/cancel`)).toBe(!!expected.cancel);
          expect(page.includes(`/jobs/${id}/retry`)).toBe(!!expected.retry);
          expect(page).toContain("Invented &lt;b&gt;");
          // Without events there is no title over nothing.
          expect(page).not.toMatch(/<h2>(History|Historial)<\/h2>/);
          const list = jobsPage(view(language), db, NOW).value;
          expect(list).toContain(`href="/jobs/${id}"`);
          expect(paragraph(list, expected[language])).toBe(true);
        }
        db.close();
      });
    }

    test(`every wait in ${language}`, () => {
      const db = openDatabase(":memory:");
      for (const [wait, words] of Object.entries(WAITS)) {
        const id = written(db, "archive", "copying", {
          wait: wait as WaitReason,
        });
        for (const page of [
          jobPage(view(language), db, id, NOW)!,
          jobsPage(view(language), db, NOW),
        ]) {
          expect(page.value).toContain(words[language]);
        }
      }
      db.close();
    });
  }

  test("only a job that may move by itself is refreshed", () => {
    const db = openDatabase(":memory:");
    for (const state of Object.keys(STATES) as JobState[]) {
      const id = written(db, "archive", state);
      const page = jobPage(view("en"), db, id, NOW)!.value;
      const still = [
        "done",
        "failed",
        "cancelled",
        "awaiting_confirmation",
      ].includes(state);
      expect(page.includes("data-live")).toBe(!still);
      expect(page.includes('src="/app.js"')).toBe(!still);
    }
    db.close();
  });
});

describe("confirmation", () => {
  const WARNINGS = [
    coded("torrent_in_client", { bytes: 5e9 }),
    coded("link_left", { bytes: 2e9 }),
    coded("jellyfin_not_shown", {}),
    coded("season_airing", { seasons: [1] }),
    coded("monitoring_unknown", { unit: "tv/Show/Season 01" }),
  ];
  const WORDS = {
    en: {
      backup: "Only one copy will remain, on the disk; it is not a backup.",
      button: "Delete the original of Invented &lt;b&gt;",
      others: "1 of the files is not a video that the app knows",
      warnings: [
        "deleting does not free 5.0 GB",
        "Another link is left on the disk",
        "Jellyfin does not show this title",
        "If new episodes of season 1 come out, they will not be downloaded.",
        "The monitoring of tv/Show/Season 01 is not known",
      ],
    },
    es: {
      backup: "Quedará una sola copia, en el disco; no es un backup.",
      button: "Borrar el original de Invented &lt;b&gt;",
      others: "1 de los archivos no es un video que la app conozca",
      warnings: [
        "borrar no libera 5,0 GB",
        "Queda otro enlace en el disco",
        "Jellyfin no muestra este título",
        "Si salen episodios nuevos de la temporada 1, no se descargarán.",
        "No se sabe qué monitorización tenía tv/Show/Season 01",
      ],
    },
  };

  for (const language of LANGUAGES) {
    test(`of an archive, in ${language}`, () => {
      const db = openDatabase(":memory:");
      const id = written(db, "archive", "awaiting_confirmation", {
        media: "series",
      });
      const unit = `movies/Invented ${id}`;
      const files: [string, number][] = [
        ["S01E01.mkv", 1],
        ["S01E02.mkv", 1],
        ["S01E01.es.srt", 0],
      ];
      for (const [path, tracked] of files) {
        db.query(
          `INSERT INTO job_files (job_id, unit, path, size, mtime_ns, ino, nlink, tracked)
           VALUES (?, ?, ?, 1000000000, '1', '1', 1, ?)`,
        ).run(id, unit, path, tracked);
      }
      for (const event of [coded("asked", { episodes: 2 }), ...WARNINGS]) {
        addEvent(db, id, NOW, event);
      }
      const page = confirmationPage(view(language), db, id)!.value;
      const words = WORDS[language];
      for (const [path] of files) expect(page).toContain(`${unit}/${path}`);
      for (const said of [words.backup, words.others, ...words.warnings]) {
        expect(page).toContain(said);
      }
      expect(page).toContain(`<button class="danger">${words.button}</button>`);
      expect(page).toContain('name="selection_hash"');
      expect(page).toMatch(/<dd>2<\/dd>/);
      db.close();
    });
  }
});

describe("the pages of a house", () => {
  let home: House;
  beforeEach(async () => {
    home = await house();
  });
  afterEach(() => home.stop());

  const speak = async (language: Language) => {
    const answer = await home.post("/language", [["language", language]]);
    expect(answer.status).toBe(303);
  };
  const text = async (path: string) => (await home.get(path)).text;

  /** A movie whose copy was given up, with a change in the library, asked to be discarded. */
  async function discardChanged(change: (folder: string) => void) {
    const movie = home.world.addMovie();
    const id = await home.archiveMovie(movie.id);
    await home.until(id, "awaiting_confirmation");
    await home.ask(`/jobs/${id}/cancel`);
    await home.tick();
    change(movie.folder);
    const discard = await home.ofUnits("discard", movie.folder);
    await home.until(discard, "awaiting_confirmation");
    return { movie, discard };
  }

  test("confirmation: the two lists of what the library does not have", async () => {
    const words = `movies/Invented Movie (2003)/Invented Movie (2003).es.srt`;
    const { discard } = await discardChanged(() =>
      home.world.write(words, "other words"),
    );
    expect(await text(`/jobs/${discard}/confirm`)).toContain(
      "The library has another content in these",
    );
    await speak("es");
    const page = await text(`/jobs/${discard}/confirm`);
    expect(page).toContain("La biblioteca tiene otro contenido en estos");
    expect(page).toContain("Borrar la copia de Invented Movie</button>");
    expect(page).toContain("La biblioteca queda como está.");
  });

  test("confirmation: what only the disk has", async () => {
    const words = `movies/Invented Movie (2003)/Invented Movie (2003).es.srt`;
    const { discard } = await discardChanged(() =>
      home.world.library.delete(words),
    );
    expect(await text(`/jobs/${discard}/confirm`)).toContain(
      "Only the disk has these: deleting them is for good",
    );
    await speak("es");
    expect(await text(`/jobs/${discard}/confirm`)).toContain(
      "Solo el disco tiene estos: borrarlos es definitivo",
    );
  });

  test("the confirmation of a job that does not wait goes to the job", async () => {
    const movie = home.world.addMovie();
    const id = await home.archiveMovie(movie.id);
    const answer = await home.get(`/jobs/${id}/confirm`);
    expect([answer.status, answer.location]).toEqual([303, `/jobs/${id}`]);
    for (const path of ["/jobs/99", "/jobs/99/confirm", "/jobs/x/fragment"]) {
      expect((await home.get(path)).status).toBe(404);
    }
  });

  test("airing: in the library and in the confirmation, in both languages", async () => {
    const series = home.world.addSeries();
    series.status = "continuing";
    const library = await text("/");
    expect(library.match(/Still airing/g)).toHaveLength(2);
    const id = await home.archiveSeasons(series.id, 2);
    await home.until(id, "awaiting_confirmation");
    expect(home.codes(id)).toEqual(["asked", "season_airing"]);
    expect(await text(`/jobs/${id}/confirm`)).toContain(
      "If new episodes of season 2 come out, they will not be downloaded.",
    );
    await speak("es");
    expect(await text("/")).toContain("En emisión");
    expect(await text(`/jobs/${id}/confirm`)).toContain(
      "Si salen episodios nuevos de la temporada 2, no se descargarán.",
    );
  });

  test("the library says what each title takes and why it cannot be archived", async () => {
    const movie = home.world.addMovie("Zebra (2003)", 1);
    home.world.addMovie("Árbol (2003)", 2).file = null;
    const series = home.world.addSeries();
    const byName = await text("/?sort=name");
    expect(byName.indexOf("Árbol")).toBeLessThan(byName.indexOf("Zebra"));
    const bySize = await text("/");
    expect(bySize.indexOf("Zebra")).toBeLessThan(bySize.indexOf("Árbol"));
    expect(bySize).toContain("There are no files to archive.");
    expect(bySize).toContain("8.0 GB");
    expect(bySize).toContain("Season 1");
    expect(bySize).toContain("2 episodes");
    expect(bySize).toContain('name="season"');
    const searched = await text("/?q=arbol");
    expect(searched).toContain("Árbol");
    expect(searched).not.toContain("Zebra");
    expect(await text("/?q=nothing")).toContain("No title matches.");

    await home.archiveMovie(movie.id);
    await home.archiveSeasons(series.id, 1);
    const open = await text("/");
    expect(open).toContain("It is in an open job");
    expect(open).toContain("disabled");
    await speak("es");
    const spanish = await text("/");
    for (const said of [
      "Biblioteca",
      "Películas",
      "Temporada 2",
      "No hay archivos que archivar.",
      "Está en un pedido abierto",
      "Archivar",
    ]) {
      expect(spanish).toContain(said);
    }
  });

  test("an app that does not answer is said on the library", async () => {
    home.world.addSeries();
    home.world.fault = (app) => (app === "radarr" ? 500 : undefined);
    const page = await text("/");
    expect(page).toContain("Radarr answered with an error (500).");
    expect(page).toContain("Example Show");
  });

  test("a series without a season ticked is asked for one", async () => {
    const answer = await home.post("/jobs", [
      ["kind", "archive"],
      ["media", "series"],
      ["app_id", "1"],
    ]);
    expect(answer.status).toBe(400);
    expect(answer.text).toContain("Choose at least one season.");
  });

  test("the header says when the worker was seen, the space and what waits", async () => {
    expect(await text("/jobs")).toContain("The worker has never connected");
    const movie = home.world.addMovie();
    const id = await home.archiveMovie(movie.id);
    await home.until(id, "awaiting_confirmation");
    const page = await text("/jobs");
    expect(page).toContain("Worker seen 5 seconds ago");
    expect(page).toContain("1,000.0 GB free on the disk");
    expect(page).toContain("1 job waits for your confirmation");
    expect(page).toContain(`href="/jobs/${id}/confirm"`);
    await speak("es");
    const spanish = await text("/jobs");
    expect(spanish).toContain("Ejecutor visto hace 5 segundos");
    expect(spanish).toContain("libres en el disco");
    expect(spanish).toContain("1 pedido espera tu confirmación");
  });

  test("another protocol: the header and the job say which side to update", async () => {
    const movie = home.world.addMovie();
    const id = await home.archiveMovie(movie.id);
    const poll = async (protocol: number) => {
      const answer = await fetch(
        `http://127.0.0.1:${home.port}/api/worker/poll`,
        {
          method: "POST",
          headers: { authorization: home.bearer },
          body: JSON.stringify({ protocol }),
        },
      );
      expect(answer.status).toBe(426);
    };
    home.worker.on = false;
    for (const [protocol, en, es] of [
      [2, "update the web", "actualiza la web"],
      [0, "update the worker", "actualiza el ejecutor"],
    ] as const) {
      await poll(protocol);
      await home.tick();
      // Long after it last asked: it waits up to 5 minutes between tries.
      home.world.now += 120_000;
      await home.tick();
      expect(home.job(id).waitReason).toBe("worker_offline");
      for (const [language, side] of [
        ["en", en],
        ["es", es],
      ] as const) {
        await speak(language);
        for (const path of [`/jobs/${id}`, `/jobs/${id}/fragment`, "/jobs"]) {
          const page = await text(path);
          expect(page).toContain(side);
          expect(page).not.toContain("The worker is off");
          expect(page).not.toContain("El ejecutor está apagado");
          expect(page).not.toMatch(/Worker seen|Ejecutor visto/);
          expect(page).not.toMatch(/free on the disk|libres en el disco/);
        }
        expect(await text("/archived")).toContain(side);
      }
    }
  });

  test("the progress has its speed and time, and a pause has neither", async () => {
    const movie = home.world.addMovie();
    const id = await home.archiveMovie(movie.id);
    let task = null;
    while (task === null) {
      await home.runner.cycle();
      const given = await home.worker.poll();
      if (given?.kind === "archive_copy") task = given;
      else if (given !== null) await home.worker.answer(given);
    }
    const report = async (bytes_done: number, busy: string | null) => {
      const answer = await fetch(
        `http://127.0.0.1:${home.port}/api/worker/tasks/${task!.id}/progress`,
        {
          method: "POST",
          headers: { authorization: home.bearer },
          body: JSON.stringify({
            phase: "copying",
            bytes_done,
            bytes_total: 8_000_000_000,
            file: `${movie.folder}/video.mkv`,
            busy,
          }),
        },
      );
      expect(answer.status).toBe(200);
      home.world.now += 5000;
    };
    await report(1_000_000_000, null);
    await report(2_000_000_000, null);
    for (const path of [`/jobs/${id}`, `/jobs/${id}/fragment`, "/jobs"]) {
      const page = await text(path);
      expect(page).toContain('value="2000000000"');
      expect(page).toContain("200 MB/s");
      expect(page).toContain("about 30 sec left");
      // The state says it, and once is enough.
      expect(page).not.toMatch(/<p>\s*Copying\s/);
    }
    await report(2_000_000_000, "backup.service is activating");
    for (const path of [`/jobs/${id}`, "/jobs"]) {
      const page = await text(path);
      expect(page).toContain("Paused: the computer of the disk is busy");
      // Under the sentence, as every technical detail.
      expect(page).toMatch(
        /<span class="detail" lang="en">backup.service is activating<\/span>/,
      );
      expect(page).not.toContain("MB/s");
      expect(page).not.toContain(" left<");
    }
    await speak("es");
    expect(await text(`/jobs/${id}`)).toContain(
      "En pausa: el equipo del disco está ocupado",
    );
    expect(home.job(id).waitReason).toBeNull();
    expect(home.job(id).state).toBe("copying");
  });

  test("failed reading of the disk: the reason, and the list as it was", async () => {
    const movie = home.world.addMovie();
    await home.finish(await home.archiveMovie(movie.id));
    await home.post("/archived/read");
    await home.tick();
    const before = await text("/archived");
    expect(before).toContain("Invented Movie");
    home.worker.fails.set("list_archives", {
      code: "disk_missing",
      retryable: true,
    });
    await home.post("/archived/read");
    expect(await text("/archived")).toContain(
      "Waiting for the worker to read the disk.",
    );
    await home.tick();
    const after = await text("/archived");
    expect(after).toContain("The last reading of the disk failed:");
    expect(after).toContain("The archive disk is not connected");
    expect(after).toContain("made up");
    expect(after).toContain("Invented Movie");
    expect(after).toContain('value="restore"');
    await speak("es");
    expect(await text("/archived")).toContain(
      "La última lectura del disco falló:",
    );
  });

  test("the archived titles say when one was asked for again", async () => {
    const movie = home.world.addMovie();
    const series = home.world.addSeries();
    await home.finish(await home.archiveMovie(movie.id));
    await home.finish(await home.archiveSeasons(series.id, 1));
    const quiet = await text("/archived");
    expect(quiet).toContain("Season 1");
    expect(quiet).not.toContain("Someone asked for it again");
    movie.monitored = true;
    expect(await text("/archived")).toContain("Someone asked for it again");
    movie.monitored = false;
    series.seasons[0]!.monitored = true;
    await speak("es");
    expect(await text("/archived")).toContain("Alguien lo volvió a pedir");
    home.world.fault = () => 500;
    expect(await text("/archived")).toContain("Temporada 1");
  });

  test("an unfinished copy and a manifest that cannot be read are shown", async () => {
    home.world.unreadable = [{ unit: "movies/Broken", reason: "bad JSON" }];
    const movie = home.world.addMovie();
    const id = await home.archiveMovie(movie.id);
    await home.until(id, "awaiting_confirmation");
    await home.ask(`/jobs/${id}/cancel`);
    await home.tick();
    const page = await text("/archived");
    expect(page).toContain("Unfinished copy; the original may still be");
    expect(page).toContain('value="discard"');
    expect(page).toContain("movies/Broken");
    expect(page).toContain("bad JSON");
    home.world.disk.get(movie.folder)!.manifest.release_started = true;
    await home.post("/archived/read");
    await home.tick();
    await speak("es");
    expect(await text("/archived")).toContain(
      "Sin terminar: el borrado del original ya empezó.",
    );
  });

  /** What the paragraph of the wait says, without its markup. */
  const waitOf = (page: string) =>
    /<p class="wait">([\s\S]*?)<\/p>/
      .exec(page)![1]!
      .replace(/<[^>]*>/g, "")
      .replace(/\s+/g, " ")
      .trim();
  const under = (detail: string) =>
    new RegExp(`<span class="detail" lang="en">${detail}</span>`);

  for (const code of [
    "disk_missing",
    "library_unreachable",
    "no_space",
    "busy",
  ] as const) {
    test(`technical detail: a wait for ${code} says it once`, async () => {
      home.worker.fails.set("archive_copy", { code, retryable: true });
      const movie = home.world.addMovie();
      const id = await home.archiveMovie(movie.id);
      await home.until(id, (job) => job.waitReason === code);
      for (const [language, waiting] of [
        ["en", "Waiting:"],
        ["es", "Esperando:"],
      ] as const) {
        await speak(language);
        for (const path of [`/jobs/${id}`, `/jobs/${id}/fragment`, "/jobs"]) {
          const page = await text(path);
          expect(waitOf(page)).toBe(`${waiting} ${WAITS[code][language]}.`);
          expect(page).toMatch(under("made up"));
        }
      }
    });
  }

  test("technical detail: a wait for an app says both sentences", () => {
    const db = openDatabase(":memory:");
    const id = written(db, "archive", "queued", { wait: "app_unreachable" });
    db.query("UPDATE jobs SET wait_data = ? WHERE id = ?").run(
      JSON.stringify(coded("app_unreachable", { app: "radarr" })),
      id,
    );
    for (const [language, said] of [
      ["en", "Waiting: An app is not answering. Radarr cannot be reached."],
      ["es", "Esperando: Una app no responde. No se llega a Radarr."],
    ] as const) {
      expect(waitOf(jobPage(view(language), db, id, NOW)!.value)).toBe(said);
    }
    db.close();
  });

  test("technical detail: of a warning of the confirmation", () => {
    const db = openDatabase(":memory:");
    const id = written(db, "archive", "awaiting_confirmation");
    addEvent(db, id, NOW, coded("asked", {}));
    addEvent(db, id, NOW, coded("jellyfin_not_updated", { detail: "made up" }));
    for (const language of LANGUAGES) {
      expect(confirmationPage(view(language), db, id)!.value).toMatch(
        under("made up"),
      );
    }
    db.close();
  });

  test("technical detail: of an app, in the pages and a refused form", async () => {
    const movie = home.world.addMovie();
    await home.finish(await home.archiveMovie(movie.id));
    await home.post("/archived/read");
    await home.tick();
    const other = home.world.addMovie("Other (2004)", 3);
    home.world.fault = (app) => (app === "radarr" ? 500 : undefined);
    for (const language of LANGUAGES) {
      await speak(language);
      for (const path of ["/?sort=name", "/archived"]) {
        expect(await text(path)).toMatch(under("made up"));
      }
      const refused = await home.post("/jobs", [
        ["kind", "archive"],
        ["media", "movie"],
        ["app_id", String(other.id)],
      ]);
      expect(refused.status).toBe(502);
      expect(refused.text).toMatch(under("made up"));
    }
  });

  /** A series whose first season is a file with two episodes and one with another. */
  function doubleEpisode() {
    const series = home.world.addSeries();
    const unit = `${series.folder}/Season 01`;
    for (const file of series.files.filter((f) => f.season === 1)) {
      home.world.library.delete(file.path);
    }
    series.files = series.files.filter((f) => f.season !== 1);
    series.episodes.push({ id: 900, season: 1, episode: 3, monitored: true });
    for (const [i, name] of ["S01E01E02.mkv", "S01E03.m2ts"].entries()) {
      const path = `${unit}/${name}`;
      home.world.write(path, name, 1000 + i);
      series.files.push({ id: 901 + i, path, season: 1 });
    }
    return { series, unit };
  }

  const THREE = /<dt>Episodes<\/dt>\s*<dd>3<\/dd>/;

  test("confirmation: the episodes of an archive and of a restore", async () => {
    const { series, unit } = doubleEpisode();
    const id = await home.archiveSeasons(series.id, 1);
    await home.until(id, "awaiting_confirmation");
    expect(await text(`/jobs/${id}/confirm`)).toMatch(THREE);
    await home.finish(id);
    await home.post("/archived/read");
    await home.tick();
    const restore = await home.ofUnits("restore", unit);
    await home.until(restore, "awaiting_confirmation");
    expect(await text(`/jobs/${restore}/confirm`)).toMatch(THREE);
    await speak("es");
    expect(await text(`/jobs/${restore}/confirm`)).toMatch(
      /<dt>Episodios<\/dt>\s*<dd>3<\/dd>/,
    );
  });

  /** An archive of that season, given up with the copy made. */
  async function givenUp(seriesId: number) {
    const id = await home.archiveSeasons(seriesId, 1);
    await home.until(id, "awaiting_confirmation");
    await home.ask(`/jobs/${id}/cancel`);
    await home.tick();
  }

  test("confirmation: the episodes of a discard", async () => {
    const { series, unit } = doubleEpisode();
    await givenUp(series.id);
    const discard = await home.ofUnits("discard", unit);
    await home.until(discard, "awaiting_confirmation");
    expect(await text(`/jobs/${discard}/confirm`)).toMatch(THREE);
  });

  test("confirmation: a replaced video is listed, and no episodes", async () => {
    const { series, unit } = doubleEpisode();
    await givenUp(series.id);
    const gone = `${unit}/S01E03.m2ts`;
    const instead = `${unit}/S01E03 proper.mkv`;
    home.world.library.delete(gone);
    series.files = series.files.filter((f) => f.path !== gone);
    home.world.write(instead, "another version", 2000);
    series.files.push({ id: 950, path: instead, season: 1 });
    const discard = await home.ofUnits("discard", unit);
    await home.until(discard, "awaiting_confirmation");
    for (const [language, only, has] of [
      [
        "en",
        "Videos of the copy that only the disk has",
        "What the library has instead",
      ],
      [
        "es",
        "Videos de la copia que solo tiene el disco",
        "Lo que la biblioteca tiene en su lugar",
      ],
    ] as const) {
      await speak(language);
      const page = await text(`/jobs/${discard}/confirm`);
      const section = (title: string) =>
        new RegExp(`<h2>${title}</h2>[\\s\\S]*?</section>`).exec(page)![0];
      expect(section(only)).toContain(gone);
      expect(section(has)).toContain(instead);
      expect(page).not.toMatch(/<dt>(Episodes|Episodios)<\/dt>/);
    }
  });

  test("a failed job says why, and offers to bring back what is missing", async () => {
    const movie = home.world.addMovie();
    const id = await home.archiveMovie(movie.id);
    await home.until(id, "awaiting_confirmation");
    await home.ask(`/jobs/${id}/cancel`);
    await home.tick();
    const copy = home.world.disk.get(movie.folder)!;
    copy.manifest.release_started = true;
    home.world.library.delete(`${movie.folder}/Invented Movie (2003).es.srt`);
    await home.post("/archived/read");
    await home.tick();
    const discard = await home.ofUnits("discard", movie.folder);
    await home.until(discard, "failed");
    const page = await text(`/jobs/${discard}`);
    expect(page).toContain("the copy may be the only one there is");
    expect(page).toContain(`/jobs/${discard}/bring-back`);
    expect(page).toContain(`/jobs/${discard}/retry`);
  });

  const changed = coded("worker_failed", {
    error: "changed",
    detail: "made up",
  });

  /** A discard or a restore of a movie, left failed like that. */
  async function failed(
    kind: "discard" | "restore",
    copy: "verified" | "released",
    why: Coded,
  ) {
    const movie = home.world.addMovie();
    const id = await home.archiveMovie(movie.id);
    if (copy === "released") {
      await home.finish(id);
    } else {
      await home.until(id, "awaiting_confirmation");
      await home.ask(`/jobs/${id}/cancel`);
      await home.tick();
      home.world.disk.get(movie.folder)!.manifest.release_started = true;
      await home.post("/archived/read");
      await home.tick();
    }
    const job = await home.ofUnits(kind, movie.folder);
    home.db
      .query(
        "UPDATE jobs SET state = 'failed', error_code = ?, error_data = ? WHERE id = ?",
      )
      .run(why.code, JSON.stringify(why.data), job);
    return job;
  }

  for (const [name, kind, why] of [
    ["only_copy", "discard", coded("only_copy", { files: ["a.srt"] })],
    ["changed, to discard", "discard", changed],
    ["changed, to restore", "restore", changed],
  ] as const) {
    test(`bring back is offered and accepted: ${name}`, async () => {
      const id = await failed(kind, "verified", why);
      expect(await text(`/jobs/${id}`)).toContain(`/jobs/${id}/bring-back`);
      const restore = await home.ask(`/jobs/${id}/bring-back`);
      expect(home.job(restore).kind).toBe("restore");
      expect(home.job(id).state).toBe("cancelled");
      // Pressed again, or from an old page: it says what happens.
      for (const [language, said] of [
        ["en", "does not offer to bring back what is missing"],
        ["es", "no ofrece devolver lo que falta"],
      ] as const) {
        await speak(language);
        const again = await home.post(`/jobs/${id}/bring-back`);
        expect(again.status).toBe(409);
        expect(again.text).toContain(said);
      }
    });
  }

  /** No button, and the request is refused. */
  async function refused(id: number) {
    expect(await text(`/jobs/${id}`)).not.toContain("/bring-back");
    expect((await home.post(`/jobs/${id}/bring-back`)).status).toBe(409);
  }

  const onlyCopy = coded("only_copy", { files: ["a.srt"] });

  test("bring back is for a job that is failed, not only one with that error", async () => {
    const id = await failed("discard", "verified", onlyCopy);
    home.db.query("UPDATE jobs SET state = 'cancelled' WHERE id = ?").run(id);
    await refused(id);
  });

  test("bring back waits for a deletion of originals to finish", async () => {
    const id = await failed("discard", "verified", onlyCopy);
    // The archive of the same unit, cut while it was deleting the originals.
    home.db
      .query(
        "UPDATE jobs SET state = 'failed', release_started_at = 1 WHERE kind = 'archive'",
      )
      .run();
    await refused(id);
  });

  for (const [name, copy, why] of [
    [
      "another error of the worker",
      "verified",
      coded("worker_failed", { error: "io", detail: "made up" }),
    ],
    ["changed, of a released copy only", "released", changed],
  ] as const) {
    test(`bring back is neither offered nor accepted: ${name}`, async () => {
      const id = await failed("restore", copy, why);
      expect(await text(`/jobs/${id}`)).not.toContain("/bring-back");
      expect((await home.post(`/jobs/${id}/bring-back`)).status).toBe(409);
      expect(home.job(id).state).toBe("failed");
    });
  }
});

// The web reads the disk again by itself once a copy may have appeared or gone.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { type House, house } from "../../test/house";
import { listingOf, openTasks } from "./store";

let home: House;
beforeEach(async () => {
  home = await house();
});
afterEach(() => home.stop());

const SHOW = "tv/Example Show (2001)";

const readings = () =>
  openTasks(home.db).filter(
    (t) => t.payload.kind === "list_archives" && t.jobId === null,
  );
const listed = () => listingOf(home.db)?.manifests.map((m) => m.unit) ?? [];
const shown = async (unit: string) =>
  (await home.get("/archived")).text.includes(unit.split("/")[1]!);

describe("reads the disk again", () => {
  test("after a cancel that waited for the confirmation", async () => {
    const movie = home.world.addMovie();
    const id = await home.archiveMovie(movie.id);
    await home.until(id, "awaiting_confirmation");
    await home.ask(`/jobs/${id}/cancel`);
    expect(readings()).toHaveLength(1);
    await home.tick();
    expect(listed()).toEqual([movie.folder]);
    expect(await shown(movie.folder)).toBe(true);
  });

  test("after a cancel in the middle of a copy, once the temporaries are gone", async () => {
    const series = home.world.addSeries();
    const id = await home.archiveSeasons(series.id, 1, 2);
    // The worker is asked by hand, up to the copy, which it takes and does not finish.
    let copy = null;
    while (copy === null) {
      await home.runner.cycle();
      const task = await home.worker.poll();
      if (task?.kind === "archive_copy") copy = task;
      else if (task !== null) await home.worker.answer(task);
    }
    // The worker finished the first season.
    await home.worker.answer({
      ...copy,
      units: copy.units.slice(0, 1),
      id: 999,
    });

    await home.ask(`/jobs/${id}/cancel`);
    const kinds = openTasks(home.db).map((t) => t.payload.kind);
    expect(kinds).toEqual([
      "delete_archive",
      "delete_archive",
      "list_archives",
    ]);
    for (let i = 0; i < 3; i++) await home.tick();
    expect(listed()).toEqual([`${SHOW}/Season 01`]);
    expect((await home.get("/archived")).text).toContain("Season 1");
    expect((await home.get("/archived")).text).not.toContain("Season 2");
  });

  test("but not after a cancel before the copy", async () => {
    const movie = home.world.addMovie();
    const id = await home.archiveMovie(movie.id);
    await home.ask(`/jobs/${id}/cancel`);
    expect(readings()).toEqual([]);
  });

  test("after a discard, so that the copy is not shown any more", async () => {
    const movie = home.world.addMovie();
    const id = await home.archiveMovie(movie.id);
    await home.until(id, "awaiting_confirmation");
    await home.ask(`/jobs/${id}/cancel`);
    await home.tick();
    const discard = await home.ofUnits("discard", movie.folder);
    await home.finish(discard);
    expect(readings()).toHaveLength(1);
    await home.tick();
    expect(listed()).toEqual([]);
    expect(await shown(movie.folder)).toBe(false);
  });

  test("and not twice while one is waited for", async () => {
    const movie = home.world.addMovie();
    const id = await home.archiveMovie(movie.id);
    await home.until(id, "awaiting_confirmation");
    await home.post("/archived/read");
    await home.ask(`/jobs/${id}/cancel`);
    expect(readings()).toHaveLength(1);
  });
});

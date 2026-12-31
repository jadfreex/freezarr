// What only a real browser can tell. It runs in the container of Playwright, with
// `playwright-core` installed next to the copy of this file.

import { readFileSync } from "node:fs";
import { chromium } from "playwright-core";

const told = JSON.parse(readFileSync(new URL("told.json", import.meta.url)));
const mode = process.argv[2];

function check(holds, what) {
  if (!holds) throw new Error(what);
}

async function signedIn(browser, options = {}) {
  const context = await browser.newContext({
    baseURL: told.url,
    ignoreHTTPSErrors: true,
    locale: "en-US",
    ...options,
  });
  const page = await context.newPage();
  await page.goto("/login");
  // Not by their words: the language that was saved may be either.
  await page.locator("#password").fill(told.password);
  await page.locator('form[action="/login"] button').click();
  await page.waitForURL(`${told.url}/`);
  return page;
}

/** Follows links, with a reload of the page between looks, until the element is there. */
async function goingBack(page, find, seconds = 480) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    if ((await find().count()) > 0) return find().first();
    check(Date.now() < end, `waited too long on ${page.url()}: ${await page.locator("main").innerText()}`);
    await page.waitForTimeout(2000);
    await page.reload();
  }
}

const link = (page, name) => page.getByRole("navigation").getByRole("link", { name });

/** Archives a movie and brings it back with nothing but links and buttons. */
async function plain(browser) {
  const page = await signedIn(browser, { javaScriptEnabled: false });
  const confirm = async (button) => {
    await (await goingBack(page, () => page.getByRole("link", { name: "Review and confirm" }))).click();
    await page.getByRole("button", { name: button }).click();
  };
  const done = () => goingBack(page, () => page.locator(".state-done"), 900);

  await link(page, "Library").click();
  await (await goingBack(page, () => page.getByRole("button", { name: `Archive: ${told.title}` }))).click();
  await confirm(`Delete the original of Sintel`);
  await done();

  await link(page, "Archived").click();
  await page.getByRole("button", { name: `Bring back: ${told.title}` }).click();
  await confirm(`Delete the copy of Sintel`);
  await done();
}

/** With JavaScript, the progress changes and the page is not loaded again. */
async function live(browser) {
  const page = await signedIn(browser);
  await page.goto(`/jobs/${told.job}`);
  await page.evaluate(() => (window.stayed = true));
  const seen = new Set();
  const end = Date.now() + 120_000;
  while (seen.size < 2) {
    check(Date.now() < end, `the progress did not change: ${[...seen]}`);
    const bar = page.locator("progress");
    if ((await bar.count()) > 0) {
      const value = await bar.first().getAttribute("value");
      // A change of state loads the page, and that is not what is looked for.
      if (await page.evaluate(() => window.stayed === true)) seen.add(value);
      else {
        seen.clear();
        await page.evaluate(() => (window.stayed = true));
      }
    }
    await page.waitForTimeout(500);
  }
}

/** The height of what is tapped, and the width of the page, at 360 px. */
async function narrow(page, name) {
  const found = await page.evaluate(() => {
    const tapped = "button, a.button, label.check, nav a, summary";
    return {
      width: document.documentElement.scrollWidth,
      small: [...document.querySelectorAll(tapped)]
        .filter((e) => e.getClientRects().length > 0)
        .map((e) => [e.textContent.trim().slice(0, 40), e.getBoundingClientRect().height])
        .filter(([, height]) => height < 44),
    };
  });
  check(found.width <= 360, `${name}: ${found.width} px wide`);
  check(found.small.length === 0, `${name}: too small to tap: ${JSON.stringify(found.small)}`);
}

async function screens(browser) {
  const pages = {
    library: "/",
    jobs: "/jobs",
    job: `/jobs/${told.job}`,
    confirmation: `/jobs/${told.job}/confirm`,
    archived: "/archived",
  };
  for (const [language, choose] of [["en", "English"], ["es", "Español"]]) {
    for (const theme of ["light", "dark"]) {
      for (const width of [360, 1280]) {
        const shot = async (page, name) => {
          const file = `${name}-${language}-${theme}-${width}`;
          if (width === 360) await narrow(page, file);
          await page.screenshot({ path: `/screens/${file}.png`, fullPage: true });
        };
        const options = { colorScheme: theme, viewport: { width, height: 800 } };
        const page = await signedIn(browser, options);
        await page.getByRole("button", { name: choose }).click();
        for (const [name, path] of Object.entries(pages)) {
          await page.goto(path);
          // Every series open, to see its seasons.
          await page.evaluate(() => {
            for (const each of document.querySelectorAll("details")) each.open = true;
          });
          check((await page.locator("h1").count()) === 1, `${path} has no title`);
          check((await page.locator("html").getAttribute("lang")) === language, `${path} is not in ${language}`);
          await shot(page, name);
        }
        // The sign-in, without a session, in the language that was chosen.
        const out = await browser.newContext({ baseURL: told.url, ignoreHTTPSErrors: true, ...options });
        const login = await out.newPage();
        await login.goto("/login");
        await shot(login, "login");
        await out.close();
        await page.context().close();
      }
    }
  }
  // Left as the rest of the test expects it.
  const page = await signedIn(browser);
  await page.getByRole("button", { name: "English" }).click();
}

const browser = await chromium.launch();
try {
  await { plain, live, screens }[mode](browser);
} finally {
  await browser.close();
}

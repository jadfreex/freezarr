// What only a real browser can tell. It runs in the container of Playwright, with
// `playwright-core` installed next to the copy of this file.

import { readFileSync, writeFileSync } from "node:fs";
import { chromium } from "playwright-core";

const told = JSON.parse(readFileSync(new URL("told.json", import.meta.url)));
const mode = process.argv[2];
/** The values of the cookies of every session, to look for them in the logs. */
const cookies = new Set();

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
  for (const { value } of await context.cookies()) cookies.add(value);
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

/** Captures each view in every language, theme and width, once it shows what it is meant to. */
async function screens(browser) {
  for (const [language, choose] of [["en", "English"], ["es", "Español"]]) {
    for (const theme of ["light", "dark"]) {
      for (const width of [360, 1280]) {
        const options = { colorScheme: theme, viewport: { width, height: 800 } };
        const page = await signedIn(browser, options);
        await page.getByRole("button", { name: choose }).click();
        await page.waitForSelector(`html[lang="${language}"]`);
        for (const { name, path, shows, signedOut } of told.views) {
          // The sign-in is looked at without a session, in the language that was chosen.
          const context = signedOut
            ? await browser.newContext({ baseURL: told.url, ignoreHTTPSErrors: true, ...options })
            : null;
          const at = context === null ? page : await context.newPage();
          await at.goto(path);
          // Every series open, to see its seasons.
          await at.evaluate(() => {
            for (const each of document.querySelectorAll("details")) each.open = true;
          });
          check((await at.locator("h1").count()) === 1, `${path} has no title`);
          check((await at.locator("html").getAttribute("lang")) === language, `${path} is not in ${language}`);
          for (const selector of shows) {
            check((await at.locator(selector).count()) > 0, `${name}: ${path} does not show ${selector}`);
          }
          const file = `${name}-${language}-${theme}-${width}`;
          if (width === 360) await narrow(at, file);
          await at.screenshot({ path: `/screens/${file}.png`, fullPage: true });
          await context?.close();
        }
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
  writeFileSync(new URL("cookies.json", import.meta.url), JSON.stringify([...cookies]));
  await browser.close();
}

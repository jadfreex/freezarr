// Progress updates by itself while a job is under way. Without this, the page is loaded again
// by hand and shows the same.
"use strict";

const EVERY_MS = 5000;

async function refresh(block) {
  const response = await fetch(block.dataset.fragment, { redirect: "manual" });
  // A session that ended goes to the sign-in.
  if (response.type === "opaqueredirect") return location.reload();
  if (!response.ok) return;
  const page = new DOMParser().parseFromString(
    await response.text(),
    "text/html",
  );
  const fresh = page.querySelector("[data-fragment]");
  if (fresh === null) return;
  // Another state has other buttons and history: the whole page.
  if (fresh.dataset.state !== block.dataset.state) return location.reload();
  block.replaceWith(fresh);
}

setInterval(() => {
  if (document.visibilityState !== "visible") return;
  for (const block of document.querySelectorAll("[data-live]")) {
    // The web may be restarting: the next time will do.
    refresh(block).catch(() => {});
  }
}, EVERY_MS);

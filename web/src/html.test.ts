import { expect, test } from "bun:test";
import { join } from "node:path";

import { html } from "./html";
import { layout, viewIn } from "./pages/layout";

test("a title with a script comes out escaped", () => {
  const title = "<script>alert(1)</script>";
  const body = html`<p title="${title}">${title}</p>`;
  const page = layout(viewIn("en", "UTC"), title, body).value;
  expect(page).not.toContain("<script");
  expect(page).toContain("<h1>&lt;script&gt;alert(1)&lt;/script&gt;</h1>");
  expect(page).toContain('<p title="&lt;script&gt;');
});

test("a value cannot leave its attribute", () => {
  const value = `" onfocus="x" a='&`;
  expect(html`<a title="${value}"></a>`.value).toBe(
    '<a title="&quot; onfocus=&quot;x&quot; a=&#x27;&amp;"></a>',
  );
});

test("HTML stays HTML, lists are joined and nothing is nothing", () => {
  const items = ["<a>", "b"].map((item) => html`<li>${item}</li>`);
  // The formatter moves the white space of a template around.
  const list = html`<ul>
    ${items}
  </ul>`.value.replace(/\s*\n\s*/g, "");
  expect(list).toBe("<ul><li>&lt;a&gt;</li><li>b</li></ul>");
  expect(html`${[[1, ["<"]], 0]}`.value).toBe("1&lt;0");
  expect(html`[${null}${undefined}${false}${""}]`.value).toBe("[]");
});

test("only html.ts makes HTML", async () => {
  const found: string[] = [];
  for await (const file of new Bun.Glob("**/*.ts").scan(import.meta.dir)) {
    if (file === "html.ts" || file.endsWith(".test.ts")) continue;
    const source = await Bun.file(join(import.meta.dir, file)).text();
    if (/new\s+Html\b/.test(source)) found.push(file);
  }
  expect(found).toEqual([]);
});

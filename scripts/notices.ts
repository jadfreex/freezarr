/**
 * Writes THIRD_PARTY_NOTICES: the licenses of what is linked into `freezarr-worker`.
 * Run it with `bun scripts/notices.ts`; `check.sh` fails if the file is out of date.
 */
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const registry = join(root, ".cache/cargo/registry/src");
const target = "x86_64-unknown-linux-musl";
/** Licenses that live outside the top folder of their crate. */
const extra: Record<string, string[]> = { "aws-lc-sys": ["aws-lc/third_party/fiat/LICENSE"] };

function cargo(...args: string[]): string {
  const run = Bun.spawnSync([join(root, "scripts/cargo.sh"), ...args], { stderr: "inherit" });
  if (run.exitCode !== 0) throw new Error(`cargo ${args[0]} failed`);
  return run.stdout.toString();
}

const clean = (text: string) =>
  text
    .replaceAll("\r\n", "\n")
    .replace(/[ \t]+$/gm, "")
    .replace(/^\n+|\n+$/g, "");

// Downloads the sources, so their license files are there to read.
cargo("fetch", "--locked", "--target", target);
const tree = cargo(
  "tree",
  "--locked",
  "--edges",
  "normal,no-proc-macro",
  "--target",
  target,
  "--prefix",
  "none",
  "--format",
  "{p}|{l}|{r}",
);

const crates = new Map<string, { name: string; version: string; license: string; url: string }>();
for (const line of tree.split("\n")) {
  const [spec = "", license = "", url = ""] = line.replace(/ \(\*\)$/, "").split("|");
  const [name = "", version = ""] = spec.split(" ");
  if (!name || name === "freezarr-worker") continue;
  crates.set(`${name}-${version.slice(1)}`, { name, version: version.slice(1), license, url });
}
const sorted = [...crates].sort(([a], [b]) => (a < b ? -1 : 1));

const indexes = readdirSync(registry);
/** Each distinct text once, with who it came from. */
const texts = new Map<string, string[]>();
const without: string[] = [];
for (const [id, crate] of sorted) {
  const dir = indexes.map((index) => join(registry, index, id)).find((d) => Bun.file(join(d, "Cargo.toml")).size);
  if (!dir) throw new Error(`no sources for ${id}`);
  const files = readdirSync(dir)
    .filter((f) => /^(licen[sc]e|copying|copyright|notice|unlicense)/i.test(f))
    .concat(extra[crate.name] ?? [])
    .sort();
  if (files.length === 0) without.push(id);
  for (const file of files) {
    const text = clean(await Bun.file(join(dir, file)).text());
    texts.set(text, [...(texts.get(text) ?? []), `${id} (${file})`]);
  }
}
// A crate that ships no license text has to be looked at by a person, who finds its copyright line.
// That of ts-rs is the one of the LICENSE of its repository (github.com/Aleph-Alpha/ts-rs, v12.0.0).
const known = ["ts-rs-12.0.1"];
const unknown = without.filter((id) => !known.includes(id));
if (unknown.length) throw new Error(`no license file: ${unknown.join(", ")}`);

const rule = "=".repeat(80);
const mit = `Copyright (c) 2020 Aleph Alpha GmbH

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
associated documentation files (the "Software"), to deal in the Software without restriction,
including without limitation the rights to use, copy, modify, merge, publish, distribute,
sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or
substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT
NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`;

const out = [
  `Third-party notices of freezarr

freezarr itself is GPL-3.0-only (see LICENSE). This file holds the notices of what is linked into
the static binary freezarr-worker. It is written by scripts/notices.ts: do not edit it by hand.

The web has no third-party dependencies in production.`,
  `${rule}\nRust crates\n${rule}`,
  sorted.map(([id, c]) => `${id}: ${c.license}\n  ${c.url || `https://crates.io/crates/${c.name}`}`).join("\n"),
  ...[...texts].map(([text, from]) => `${rule}\nFrom: ${from.join(", ")}\n${rule}\n\n${text}`),
  `${rule}\nts-rs-12.0.1 ships no license file. It is MIT, by Moritz Bischof and contributors.\n${rule}\n\n${mit}`,
  `${rule}\nRust standard library\n${rule}

Copyright (c) The Rust Project Developers. Apache-2.0 OR MIT; both texts are above and read the same
for it. The notices of what it is built from are in the file COPYRIGHT-library.html of the Rust
toolchain, which each release of freezarr carries beside the binary.`,
  `${rule}\nmusl (the C library linked into the binary)\n${rule}\n\n${clean(
    // The one of musl 1.2.5, the libc.a of the Rust of worker/Dockerfile.dev, from
    // https://musl.libc.org/releases/musl-1.2.5.tar.gz. A new toolchain may link another.
    await Bun.file(join(root, "scripts/notices/musl-COPYRIGHT")).text(),
  )}`,
];

await Bun.write(join(root, "THIRD_PARTY_NOTICES"), out.join("\n\n") + "\n");

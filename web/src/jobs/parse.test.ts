// Reads the same fixtures as worker/src/protocol/tests.rs.

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  ParseError,
  parsePollRequest,
  parseProgress,
  parseTaskResult,
  ProtocolMismatch,
} from "./parse";

const root = join(import.meta.dir, "../../../fixtures/protocol");

// The executor sends manifests only inside the answer to `list_archives`.
function parseManifest(manifest: unknown): unknown {
  const output = {
    kind: "list_archives",
    manifests: [manifest],
    unreadable: [],
  };
  const result = parseTaskResult({ status: "ok", output });
  if (result.status !== "ok" || result.output.kind !== "list_archives")
    return result;
  return result.output.manifests[0];
}

const parsers: Record<string, (value: unknown) => unknown> = {
  manifest: parseManifest,
  poll_request: parsePollRequest,
  progress: parseProgress,
  task_result: parseTaskResult,
};
// The web does not receive these: only the worker parses them.
const notReceived = [
  "agent_request",
  "agent_response",
  "poll_response",
  "progress_reply",
];
const folders = [...Object.keys(parsers), ...notReceived].sort();

const read = (file: string): unknown =>
  JSON.parse(readFileSync(join(root, file), "utf8"));

/** The fixtures under `dir` that the web receives, as paths relative to the root. */
function fixtures(dir: string) {
  return Object.entries(parsers).flatMap(([folder, parse]) =>
    readdirSync(join(root, dir, folder)).map(
      (name) => [join(dir, folder, name), name, parse] as const,
    ),
  );
}

/** Copies of `value`, each with an unknown field in a different object. */
function withAnUnknownField(value: unknown): unknown[] {
  if (typeof value !== "object" || value === null) return [];
  const inside = Object.entries(value).flatMap(([key, item]) =>
    withAnUnknownField(item).map((changed) =>
      Array.isArray(value)
        ? value.with(Number(key), changed)
        : { ...value, [key]: changed },
    ),
  );
  return Array.isArray(value)
    ? inside
    : [{ ...value, unexpected: 0 }, ...inside];
}

test("every fixture folder is accounted for", () => {
  for (const dir of ["", "invalid"]) {
    const found = readdirSync(join(root, dir), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== "invalid")
      .map((entry) => entry.name);
    expect(found.sort()).toEqual(folders);
  }
});

describe("valid fixtures", () => {
  for (const [file, , parse] of fixtures("")) {
    test(file, () => {
      expect(parse(read(file))).toEqual(read(file));
    });

    test(`${file} with an unknown field anywhere`, () => {
      const changed = withAnUnknownField(read(file));
      expect(changed.length).toBeGreaterThan(0);
      for (const value of changed)
        expect(() => parse(value)).toThrow("unknown field");
    });
  }
});

describe("invalid fixtures", () => {
  // The file name starts with the reason, so a typo elsewhere cannot pass for it.
  const reasons: Record<string, string> = {
    field: "unknown field",
    variant: "unknown variant",
    path: "invalid path",
    protocol: "protocol 2, expected 1",
    schema: "schema 2, expected 1",
  };
  for (const [file, name, parse] of fixtures("invalid")) {
    test(file, () => {
      const reason = reasons[name.split("-")[0] ?? ""];
      if (reason === undefined) throw new Error(`unknown reason in ${name}`);
      expect(() => parse(read(file))).toThrow(reason);
    });
  }
});

test("paths follow the shared rules", () => {
  const paths = read("paths.json") as { valid: string[]; invalid: string[] };
  const leftover = (path: string) =>
    parseTaskResult({
      status: "ok",
      output: { kind: "clean_source", leftover: [path] },
    });
  for (const path of paths.valid) expect(() => leftover(path)).not.toThrow();
  // A lone surrogate is not UTF-8. It cannot be in the shared file: serde_json would not read it.
  for (const path of [...paths.invalid, "a\ud800"]) {
    expect(() => leftover(path)).toThrow("invalid path");
  }
});

test("another protocol is told apart, even with fields this side does not know", () => {
  const newer = { protocol: 2, something: "new" };
  expect(() => parsePollRequest(newer)).toThrow(ProtocolMismatch);
  expect(() => parsePollRequest(newer)).toThrow("protocol 2, expected 1");
});

test("a field that is missing or of another type is rejected", () => {
  const valid = {
    phase: "copying" as const,
    bytes_done: 1,
    bytes_total: 2,
    file: null,
    busy: null,
  };
  expect(parseProgress(valid)).toEqual(valid);
  const { file: _, ...missing } = valid;
  expect(() => parseProgress(missing)).toThrow("missing field file");
  for (const bytes_done of [-1, 1.5, "1", null, 2 ** 53]) {
    expect(() => parseProgress({ ...valid, bytes_done })).toThrow(ParseError);
  }
  for (const value of [null, [], "progress", 1]) {
    expect(() => parseProgress(value)).toThrow(ParseError);
  }
});

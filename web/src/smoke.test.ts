import { expect, test } from "bun:test";

test("Bun runs TypeScript tests", () => {
  const sizes: number[] = [1, 2];
  expect(sizes.reduce((total, size) => total + size, 0)).toBe(3);
});

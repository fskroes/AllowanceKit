import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

const FILES = [
  "scripts/check-analytics-privacy.mjs",
  "scripts/check-launch-sites.mjs",
  "scripts/check-production-analytics.mjs",
  "scripts/check-submission-site.mjs",
  "demo/submission/build.ts",
];

test("every Playwright chromium.launch passes MacAppCodeSignClone once", () => {
  const root = path.resolve(import.meta.dirname, "..");
  for (const rel of FILES) {
    const source = fs.readFileSync(path.join(root, rel), "utf8");
    const calls = [...source.matchAll(/chromium\.launch\(([\s\S]*?)\)\s*;/g)];
    assert.ok(calls.length > 0, `${rel}: expected chromium.launch call`);
    for (const match of calls) {
      assert.ok(match[1].includes("--disable-features=MacAppCodeSignClone"), `${rel}: missing MacAppCodeSignClone`);
      const flags = match[1].match(/--disable-features/g) ?? [];
      assert.equal(flags.length, 1, `${rel}: expected one --disable-features flag`);
    }
  }
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const web = new URL("../apps/web/", import.meta.url);
const component = readFileSync(new URL("components/landing/testimonials.tsx", web), "utf8");
const keys = [...component.matchAll(/alt:\s*t\(["']([^"']+)["']\)/g)].map((match) => match[1]);

for (const locale of ["pt", "en", "es", "fr", "de", "nl"]) {
  test("carousel images have translated alt text in " + locale, () => {
    const { testimonials } = JSON.parse(readFileSync(new URL("messages/" + locale + ".json", web), "utf8"));
    assert.ok(keys.length >= 6, "Check the carousel's image definitions");
    for (const key of keys) {
      assert.ok(testimonials?.[key]?.trim(), locale + " missing testimonials." + key);
    }
  });
}

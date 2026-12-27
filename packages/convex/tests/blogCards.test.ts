import { expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import { makeTest } from "./convex";

test("published lists stay small while article pages retain their full text", async () => {
  const t = makeTest();
  const content = "a".repeat(550_000);
  await t.run(async ({ db }) => {
    for (let i = 0; i < 7; i++) {
      const slug = "post-" + i;
      const blogId = await db.insert("blogs", {
        title: slug, slug, excerpt: "Teaser", content, category: "tours",
        author: "Test", originalLanguage: "pt", status: i === 6 ? "draft" : "published",
        isService: i === 5, isFeatured: true, readTimeMinutes: 5, createdAt: i,
        updatedAt: i, publishedAt: i,
      });
      if (!i) await db.insert("blogTranslations", {
        blogId, title: "Test", excerpt: "Summary", locale: "en", content, updatedAt: i,
      });
    }
  });
  const published = await t.query(api.blogs.listPublished, {});
  const featured = await t.query(api.blogs.listFeatured, {});
  const all = await t.query(api.blogs.list, {});
  expect(published.map(b => b.slug)).toEqual(["post-4", "post-3", "post-2", "post-1", "post-0"]);
  expect(published.at(-1)?.availableLanguages).toEqual(["pt", "en"]);
  expect(featured).toHaveLength(3);
  expect(all).toHaveLength(6);
  for (const list of [published, featured, all]) {
    expect(JSON.stringify(list).length).toBeLessThan(10_000);
    expect(list.every(b => b.content === null && b.status === "published")).toBe(true);
  }
  const detail = await t.query(api.blogs.getBySlug, { slug: "post-0" });
  expect(detail?.content).toBe(content);
  expect(detail?.translations[0]?.content).toBe(content);
  expect(await t.query(api.blogs.getBySlug, { slug: "post-6" })).toBeNull();
});

import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import { makeTest } from "./convex";

const email = "admin@example.test";
const today = "2026-03-16";
const rates = { USD: 1.1423, GBP: 0.86215, BRL: 5.9123 };
const feed = `<Cube>
  <Cube time='2026-03-13'>
    <Cube currency='USD' rate='1.1423'/>
    <Cube currency='JPY' rate='175.43'/>
    <Cube currency="GBP" rate="0.86215" />
    <Cube currency='BRL' rate='5.9123'/>
  </Cube>
</Cube>`;

let t: ReturnType<typeof makeTest>;
const admin = () => t.withIdentity({ subject: email, email, emailVerified: true });
const settings = () => admin().query(api.definicoes.detalhe, { hoje: today });
const storefront = () => t.query(api.siteSettings.get, {});
const refresh = (body = feed, status = 200) => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status })));
  return t.action(internal.siteSettings.refreshExchangeRates, {});
};

beforeEach(() => {
  vi.stubEnv("ADMIN_EMAILS", email);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(today));
  t = makeTest();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("first import keeps the ECB reference day and precision in both views", async () => {
  const before = await storefront();
  expect((await settings()).exchangeRatesDate).toBeNull();
  await refresh();
  expect(fetch).toHaveBeenCalledWith("https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml", expect.anything());
  expect(await storefront()).toEqual({ ...before, exchangeRates: rates });
  expect(await settings()).toMatchObject({ exchangeRatesDate: "2026-03-13", valores: { cambios: rates } });
});

test("a failed request or bad feed leaves the full last publication in place", async () => {
  await refresh();
  await expect(refresh("unavailable", 503)).rejects.toThrow();
  const next = feed.replace("2026-03-13", today).replace("1.1423", "1.1923");
  for (const bad of [
    next.replace("GBP", "CHF"),
    next.replace("5.9123", "0"),
    next.replace("0.86215", "NaN"),
    next.replace("JPY", "USD"),
    next.replace(today, "2026-02-31"),
    next.replace(today, "2026-03-17"),
    "<html>Unavailable</html>",
  ]) {
    await expect(refresh(bad)).rejects.toThrow();
  }
  expect((await storefront()).exchangeRates).toEqual(rates);
  expect((await settings()).exchangeRatesDate).toBe("2026-03-13");
});

test("a new day replaces all rates, repeated or late responses cannot roll them back", async () => {
  await refresh();
  const next = feed.replace("2026-03-13", today);
  await refresh(next.replace("1.1423", "1.1912"));
  await refresh(next);
  await refresh(feed);
  expect((await settings()).exchangeRatesDate).toBe(today);
  expect((await storefront()).exchangeRates).toEqual({ ...rates, USD: 1.1912 });
});

test("settings saved across a refresh preserve the new rates, including from old dashboards", async () => {
  const legacy = { USD: 1.16, GBP: 0.86, BRL: 5.92 };
  await t.run((ctx) => ctx.db.insert("siteSettings", {
    key: "global", minAdvanceBookingHours: 7, exchangeRates: legacy, updatedAt: 123,
  }));
  const draft = await settings();
  expect(draft.valores.cambios).toEqual(legacy);
  await refresh();
  expect((await settings()).versao).toEqual(draft.versao);
  expect((await storefront()).minAdvanceBookingHours).toBe(7);
  const { versao } = await admin().mutation(api.definicoes.guardar, {
    versao: draft.versao, dados: { ...draft.valores, antecedenciaHoras: 4 },
  });
  expect(await storefront()).toMatchObject({ exchangeRates: rates, minAdvanceBookingHours: 4 });
  const { cambios: _, ...fields } = draft.valores;
  await admin().mutation(api.definicoes.guardar, { versao, dados: fields });
  expect(await storefront()).toMatchObject({ exchangeRates: rates, minAdvanceBookingHours: 7 });
});

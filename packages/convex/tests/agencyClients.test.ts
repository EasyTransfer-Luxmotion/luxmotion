import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import { makeTest } from "./convex";
import { ADMIN, ident, partner, trip } from "./partners.fixtures";

let t: ReturnType<typeof makeTest>;
const clients = api.agencyClients;
const seed = { name: "  Inês   Silva ", phone: "912 345 678", email: " Ines@Example.test ", language: "pt", preferences: " Prefere uma carrinha ", version: 0 };
const page = { page: 0, pageSize: 1 };

beforeEach(() => {
  vi.stubEnv("PARTNER_SIGNING_REQUIRED", "false");
  vi.stubEnv("ADMIN_EMAILS", ADMIN);
  vi.stubEnv("PARTNERS_BASE_URL", "https://dev.partners.example.test");
  t = makeTest();
});
afterEach(() => { vi.unstubAllEnvs(); });

async function agency(name = "Rotas") {
  const p = await partner(t, name);
  await t.run(ctx => ctx.db.patch(p.orgId, { segmento: "Agências de viagens" }));
  return { ...p, target: { id: p.orgId, pageId: p.pageId } };
}

test("permanent files, paginated name search and a private detail", async () => {
  const { as } = await agency();
  const id = await as.mutation(clients.save, seed);
  await as.mutation(clients.save, { ...seed, name: "Álvaro Silva" });
  expect(await as.query(clients.list, { ...page, search: "silva", page: 5 })).toEqual({
    ...page, page: 1, total: 2, pageCount: 2, rows: [{ id, name: "Inês Silva", language: "pt" }],
  });
  expect((await as.query(clients.list, { ...page, search: "sil ines" })).total).toBe(1);
  expect((await as.query(clients.list, { ...page, search: "carrinha" })).total).toBe(0);
  expect(await as.query(clients.detail, { id })).toEqual({
    id, name: "Inês Silva", phone: "+351912345678", email: "ines@example.test", language: "pt", preferences: "Prefere uma carrinha", version: 1,
  });
  await expect(as.mutation(clients.save, { ...seed, name: "INES SILVA", phone: "+351912345678" })).rejects.toThrow("Já existe");
  for (const bad of [{ name: "" }, { language: "unknown" }, { phone: "abc912345678" }, { email: "oops" }, { preferences: "a".repeat(501) }])
    await expect(as.mutation(clients.save, { ...seed, ...bad })).rejects.toThrow();
});

test("permissions use the agency, organisation and page, including in the dashboard", async () => {
  const { as, target } = await agency();
  const other = await agency("Outra");
  const hotel = await partner(t, "Hotel");
  const admin = t.withIdentity(ident(ADMIN));
  const id = await admin.mutation(clients.save, { ...seed, target });
  expect(await as.query(clients.detail, { id })).toMatchObject({ id });
  await expect(t.query(clients.list, page)).rejects.toThrow();
  await expect(hotel.as.query(clients.list, page)).rejects.toThrow();
  await expect(as.query(clients.list, { ...page, target: other.target })).rejects.toThrow();
  await expect(admin.query(clients.list, { ...page, target: { ...target, pageId: other.pageId } })).rejects.toThrow();
  expect(await other.as.query(clients.detail, { id })).toBeNull();
  expect(await other.as.query(clients.history, { ...page, id })).toBeNull();
  await expect(other.as.mutation(clients.save, { ...seed, id, version: 1 })).rejects.toThrow();
  await expect(admin.mutation(clients.remove, { id, version: 1, target: other.target })).rejects.toThrow();
  await as.mutation(clients.save, { ...seed, id, version: 1, language: "es" });
  expect(await admin.query(clients.detail, { id, target })).toMatchObject({ version: 2, language: "es" });
  await expect(as.mutation(clients.save, { ...seed, id, version: 1 })).rejects.toThrow();
  await expect(as.mutation(clients.remove, { id, version: 1 })).rejects.toThrow();
  await admin.mutation(clients.remove, { id, version: 2, target });
  expect(await as.query(clients.detail, { id })).toBeNull();
});

test("editing partnerships does not grant the dashboard permission to delete client files", async () => {
  const { target } = await agency();
  const email = "editor@example.test";
  await t.run(async ({ db }) => {
    const dates = { criadoEm: 1, actualizadoEm: 1 };
    const cargoId = await db.insert("cargos", { nome: "Editor", permissoes: [{ modulo: "parcerias", nivel: "editar" }], capacidades: [], ...dates });
    await db.insert("colaboradores", { email, nome: "Editor", cargoId, estado: "activo", ultimaEntradaEm: 1, ...dates });
  });
  const editor = t.withIdentity(ident(email));
  const id = await editor.mutation(clients.save, { ...seed, target });
  await expect(editor.mutation(clients.remove, { id, version: 1, target })).rejects.toThrow();
  expect(await editor.query(clients.detail, { id, target })).toMatchObject({ id });
  await t.withIdentity(ident(ADMIN)).mutation(clients.remove, { id, version: 1, target });
  expect(await editor.query(clients.detail, { id, target })).toBeNull();
});

test("history needs matching name, phone and email on the page, both visible legs, and no money or notes", async () => {
  const p = await agency();
  const other = await agency("Longe");
  const id = await p.as.mutation(clients.save, seed);
  const fields = { customerName: "Ines Silva", customerPhone: "912345678", customerEmail: "ines@example.test", driverNotes: "Interno" };
  const out = await trip(t, p, "2026-03-05", fields);
  const back = await trip(t, p, "2026-03-10", { ...fields, relatedOrderId: out, partnershipId: undefined });
  await t.run(ctx => ctx.db.patch(out, { relatedOrderId: back }));
  await trip(t, other, "2026-03-09", fields);
  for (const change of [{ customerPhone: "921111111" }, { passengerName: "Jane" }, { customerEmail: "different@example.test" }, { status: "draft" }])
    await trip(t, p, "2026-03-11", { ...fields, ...change });
  const first = await p.as.query(clients.history, { ...page, id });
  expect(first).toMatchObject({ total: 2, rows: [{ id: back }] });
  expect(Object.keys(first!.rows[0]!).sort()).toEqual(["from", "id", "status", "to", "when"]);
  expect(await p.as.query(clients.history, { ...page, page: 1, id })).toMatchObject({ rows: [{ id: out }] });
  expect(await p.as.query(clients.forBooking, { id: out })).toBeNull();
  await t.run(async ctx => {
    const user = await ctx.db.query("partnerUsers").filter(q => q.eq(q.field("organizacaoId"), p.orgId)).first();
    await ctx.db.insert("portalBookings", { orderId: out, organizacaoId: p.orgId, partnershipId: p.pageId,
      userId: user!._id, userName: "Ana", token: "a".repeat(32), createdAt: Date.now() });
  });
  expect(await p.as.query(clients.forBooking, { id: back })).toMatchObject({ id });
  expect(await other.as.query(clients.forBooking, { id: out })).toBeNull();
  await p.as.mutation(clients.save, { ...seed, id, phone: "919888777", email: "new@example.test", version: 1 });
  expect(await p.as.query(clients.forBooking, { id: out })).toMatchObject({ id });
  expect(await p.as.query(clients.history, { ...page, id })).toMatchObject({ total: 2 });
  const second = await p.as.mutation(clients.save, seed);
  expect(await p.as.query(clients.history, { ...page, id: second })).toMatchObject({ total: 0 });
  await p.as.mutation(clients.remove, { id: second, version: 1 });
  await p.as.mutation(clients.remove, { id, version: 2 });
  expect(await t.run(ctx => ctx.db.query("agencyClientBookings").first())).toBeNull();
  expect(await p.as.query(clients.forBooking, { id: out })).toMatchObject({ id: "", name: fields.customerName });
});

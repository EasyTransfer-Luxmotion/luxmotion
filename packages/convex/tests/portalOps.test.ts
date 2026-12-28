import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { triggers } from "../convex/lib/triggers";
import { makeTest } from "./convex";

const day = "2026-07-11";
const now = Date.parse("2026-07-10T23:10:00Z"); // 00:10 in Lisbon
let t: ReturnType<typeof makeTest>;
beforeEach(() => {
  vi.useFakeTimers({ now, toFake: ["Date"] });
  t = makeTest();
});
afterEach(() => vi.useRealTimers());

async function colleague(org: Id<"organizacoes">, name: string, status: "active" | "invited" | "blocked" = "active") {
  const email = name.toLowerCase() + "@example.test";
  const tokenIdentifier = "test|" + email;
  const id = await t.run(ctx => ctx.db.insert("partnerUsers", {
    organizacaoId: org, email, name, status, role: "member", invitedBy: "Teste", invitedAt: now,
    tokenIdentifier: status === "invited" ? undefined : tokenIdentifier,
  }));
  return { id, as: t.withIdentity({ subject: email, issuer: "test", tokenIdentifier, email, emailVerified: true }) };
}

async function hotel(name = "Jardim") {
  const page = await t.run(ctx => ctx.db.insert("partnerships", { name, slug: name.toLowerCase(), theme: {}, status: "active" }));
  const org = await t.run(ctx => ctx.db.insert("organizacoes", {
    nome: name, nomeNormalizado: name.toLowerCase(), etiquetas: [],
    carteira: { estado: "ativa", partnershipId: page }, estadoCarteira: "ativa", criadoEm: now, atualizadoEm: now,
  }));
  return { page, org, ...await colleague(org, name + "Ana") };
}
type Hotel = Awaited<ReturnType<typeof hotel>>;

const write = <T,>(fn: (db: Parameters<Parameters<typeof t.run>[0]>[0]["db"]) => Promise<T>) =>
  t.run(async ctx => fn(triggers.wrapDB(ctx).db));

async function trip(h: Hotel, when: string, guest: string, portal = false) {
  const orderId = await write(db => db.insert("orders", {
    paymentStatus: portal ? "pending" : "completed", status: portal ? "draft" : "paid",
    departure: { location: "Aeroporto de Lisboa", placeId: "ChIJgwHZFkYyGQ0RRm0DWD6lZgo" },
    arrival: { location: "Hotel" }, departureDate: when, passengers: 2, isRoundTrip: false, totalAmount: 115,
    customerName: guest, customerEmail: "private@example.test", partnershipId: h.page,
    flightNumber: "TP1351", createdAt: now, updatedAt: now,
  }));
  if (portal) await write(async db => {
    await db.insert("portalBookings", {
      orderId, organizacaoId: h.org, partnershipId: h.page, userId: h.id, userName: "Joana",
      token: "pagamento-privado", createdAt: now,
    });
    await db.patch(orderId, { status: "pending" });
  });
  return orderId;
}

const task = { priority: "high" as const, deadline: day + "T07:15", assignee: null };

describe("passagem de turno", () => {
  test("o mesmo requestId só aceita repetições da tarefa original, mesmo após reatribuição", async () => {
    const h = await hotel();
    const args = { text: "Rever a ida", task, requestId: "turno-2" };
    const id = await h.as.mutation(api.portalDesk.addShiftNote, args);
    await expect(h.as.mutation(api.portalDesk.addShiftNote, { ...args, text: "Rever a volta" })).rejects.toThrow(/outra tarefa/);
    const edit = { ...task, assignee: h.id, priority: "low" as const, deadline: null };
    for (const change of [{ assignee: h.id }, { priority: "low" as const }, { deadline: null }]) {
      await expect(h.as.mutation(api.portalDesk.addShiftNote, { ...args, task: { ...task, ...change } })).rejects.toThrow(/outra tarefa/);
    }
    await h.as.mutation(api.portalOps.assignTask, { id, version: 1, task: edit });
    expect(await h.as.mutation(api.portalDesk.addShiftNote, { ...args, text: "  Rever a ida  " })).toBe(id);
    await expect(h.as.mutation(api.portalDesk.addShiftNote, { ...args, task: edit })).rejects.toThrow(/outra tarefa/);
    expect(await h.as.query(api.portalDesk.handover, {})).toMatchObject([{ id, text: args.text, task: edit }]);
    const other = await h.as.mutation(api.portalDesk.addShiftNote, { ...args, text: "Rever a volta", requestId: "turno-3" });
    expect(other).not.toBe(id);
    expect((await h.as.query(api.portalOps.day, { day }))?.entries.filter(e => e.kind === "taskAdded")).toHaveLength(2);
  });

  test("equipa, prazo de Lisboa, repetição, reatribuição e conclusão uma só vez", async () => {
    const h = await hotel();
    const rui = await colleague(h.org, "Rui");
    const args = { text: "  Rever recolha  ", task: { ...task, assignee: rui.id }, requestId: "turno-1" };
    const id = await h.as.mutation(api.portalDesk.addShiftNote, args);
    expect(await h.as.mutation(api.portalDesk.addShiftNote, args)).toBe(id);
    expect(await rui.as.query(api.portalDesk.handover, {})).toMatchObject([{
      id, text: "Rever recolha", author: "JardimAna",
      task: { ...args.task, version: 1, dueAt: Date.parse(day + "T06:15Z") },
    }]);
    const edit = { id, version: 1, task: { ...task, assignee: h.id, priority: "normal" as const, deadline: null } };
    await rui.as.mutation(api.portalOps.assignTask, edit);
    await expect(h.as.mutation(api.portalOps.assignTask, edit)).rejects.toThrow(/atualizou/);
    await expect(h.as.mutation(api.portalDesk.resolveShiftNote, { id, version: 1 })).rejects.toThrow(/atualizou/);
    expect(await h.as.query(api.portalDesk.handover, {})).toMatchObject([{ task: { ...edit.task, version: 2, dueAt: null } }]);
    await h.as.mutation(api.portalDesk.resolveShiftNote, { id, version: 2 });
    await rui.as.mutation(api.portalDesk.resolveShiftNote, { id });
    expect(await h.as.query(api.portalDesk.handover, {})).toEqual([]);
    await expect(rui.as.mutation(api.portalOps.assignTask, { ...edit, version: 2 })).rejects.toThrow(/disponível/);
    const history = await h.as.query(api.portalOps.day, { day });
    expect(history?.entries).toHaveLength(3);
    expect(history?.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "taskAdded", author: "JardimAna", detail: expect.stringContaining("Rui") }),
      expect.objectContaining({ kind: "taskChanged", author: "Rui" }),
      expect.objectContaining({ kind: "taskDone", author: "JardimAna", text: "Rever recolha" }),
    ]));
    expect((await h.as.query(api.portalOps.day, { day: "2026-07-10" }))?.entries).toEqual([]);
  });

  test("uma nota anterior à extensão continua disponível e pode passar a tarefa", async () => {
    const h = await hotel();
    const id = await t.run(ctx => ctx.db.insert("portalShiftNotes", {
      organizacaoId: h.org, partnershipId: h.page, author: h.id, authorName: "Inês", text: "Conferir horários",
    }));
    expect(await h.as.query(api.portalDesk.handover, {})).toMatchObject([{ id, task: null }]);
    await h.as.mutation(api.portalOps.assignTask, { id, task, version: 0 });
    expect(await h.as.query(api.portalDesk.handover, {})).toMatchObject([{ id, author: "Inês", task: { ...task, version: 1 } }]);
    const simple = await h.as.mutation(api.portalDesk.addShiftNote, { text: "Turno da noite" });
    await h.as.mutation(api.portalDesk.resolveShiftNote, { id: simple });
    const result = await h.as.query(api.portalOps.day, { day });
    expect(result?.entries.map(e => e.kind).sort()).toEqual(["noteAdded", "noteDone", "taskAdded"]);
  });

  test("recusa prazos impossíveis e não grava uma nota incompleta", async () => {
    const h = await hotel();
    for (const deadline of ["2026-03-29T01:15", "2026-02-31T12:15", "2026-02-01", "2026-07-11T28:30", ""]) {
      await expect(h.as.mutation(api.portalDesk.addShiftNote, { text: "Teste", task: { ...task, deadline } })).rejects.toThrow(/Lisboa/);
    }
    expect(await h.as.query(api.portalDesk.handover, {})).toEqual([]);
    expect((await h.as.query(api.portalOps.day, { day }))?.entries).toEqual([]);
    await expect(h.as.query(api.portalOps.day, { day: "2026-02-30" })).rejects.toThrow(/Data/);
  });

  test("apenas colegas ativos do hotel, sem convites, contactos ou dados de outro hotel", async () => {
    const h = await hotel();
    const other = await hotel("Sol");
    const blocked = await colleague(h.org, "Nuno", "blocked");
    const invited = await colleague(h.org, "Rui", "invited");
    expect(await h.as.query(api.portalOps.team, {})).toEqual({ me: h.id, members: [{ id: h.id, name: "JardimAna" }] });
    for (const member of [blocked, invited, other]) {
      await expect(h.as.mutation(api.portalDesk.addShiftNote, {
        text: "Contacto", task: { ...task, assignee: member.id },
      })).rejects.toThrow(/colega ativo/);
    }
    const id = await h.as.mutation(api.portalDesk.addShiftNote, { text: "Da equipa", task });
    await expect(other.as.mutation(api.portalOps.assignTask, { id, version: 1, task })).rejects.toThrow(/disponível/);
    await expect(other.as.mutation(api.portalDesk.resolveShiftNote, { id })).rejects.toThrow(/disponível/);
    await expect(blocked.as.query(api.portalOps.team, {})).rejects.toThrow();
    expect((await other.as.query(api.portalOps.day, { day }))?.entries).toEqual([]);
    await t.run(ctx => ctx.db.patch(h.org, { carteira: { estado: "ativa", partnershipId: other.page } }));
    expect(await h.as.query(api.portalDesk.handover, {})).toEqual([]);
    expect((await h.as.query(api.portalOps.day, { day }))?.entries).toEqual([]);
    await expect(h.as.mutation(api.portalOps.assignTask, { id, task, version: 1 })).rejects.toThrow(/disponível/);
  });

  test("os acessos de eventos não recebem dados nem podem alterar tarefas", async () => {
    const h = await hotel();
    const id = await h.as.mutation(api.portalDesk.addShiftNote, { text: "Equipa", task });
    await t.run(ctx => ctx.db.patch(h.org, { segmento: "Weddings" }));
    expect(await h.as.query(api.portalOps.team, {})).toBeNull();
    expect(await h.as.query(api.portalOps.day, { day })).toBeNull();
    expect(await h.as.query(api.portalOps.notifications, { day })).toBeNull();
    await expect(h.as.mutation(api.portalOps.assignTask, { id, version: 1, task })).rejects.toThrow(/disponível/);
    await expect(h.as.mutation(api.portalDesk.addShiftNote, { text: "Evento", task })).rejects.toThrow(/receção/);
    await expect(t.query(api.portalOps.day, { day })).rejects.toThrow(/sessão/);
  });
});

describe("operação da receção", () => {
  test("confirmar uma reserva com pagamento pendente não anuncia que o hóspede pagou", async () => {
    const h = await hotel();
    const id = await trip(h, day + " 12:00", "Eva", true);
    await write(db => db.patch(id, { status: "confirmed", paymentStatus: "pending" }));
    expect.soft((await h.as.query(api.portalOps.notifications, { day }))?.rows).toEqual([]);
    expect.soft(await h.as.query(api.portalDesk.notices, {})).toEqual({ rows: [], unread: 0 });

    expect.soft(await t.run(ctx => ctx.db.query("portalNotices").collect())).toEqual([]);
    await h.as.mutation(api.portalDesk.seeNotices, {});
    const at = now + 120_000;
    vi.setSystemTime(at);
    await write(db => db.patch(id, { paymentStatus: "completed" }));
    expect.soft((await h.as.query(api.portalOps.notifications, { day }))?.rows).toMatchObject([{ kind: "paid", orderId: id, at }]);
    expect.soft(await h.as.query(api.portalDesk.notices, {})).toMatchObject({ rows: [{ kind: "paid", orderId: id, at, unread: true }], unread: 1 });
    await h.as.mutation(api.portalDesk.seeNotices, {});
    vi.setSystemTime(at + 120_000);
    await write(db => db.patch(id, { status: "paid", paymentStatus: "completed" }));
    expect(await h.as.query(api.portalDesk.notices, {})).toMatchObject({ rows: [{ kind: "paid", orderId: id, at }], unread: 0 });
  });

  test("um aviso antigo prematuro é substituído à hora do pagamento efetivo", async () => {
    const h = await hotel();
    const id = await trip(h, day + " 12:00", "Eva", true);
    await t.run(async ctx => {
      await ctx.db.patch(id, { status: "confirmed" });
      await ctx.db.insert("portalNotices", {
        organizacaoId: h.org, orderId: id, kind: "paid", key: "paid:" + id, at: now, title: "Aviso antigo",
      });
    });
    await h.as.mutation(api.portalDesk.seeNotices, {});
    const at = now + 120_000;
    vi.setSystemTime(at);
    await write(db => db.patch(id, { status: "paid", paymentStatus: "completed" }));
    expect(await h.as.query(api.portalDesk.notices, {})).toMatchObject({
      rows: [{ kind: "paid", orderId: id, at, title: expect.stringContaining("Eva pagou") }], unread: 1,
    });
  });

  test("o sino de eventos conserva a notificação inicial sem a repetir quando muda o pagamento", async () => {
    const h = await hotel();
    await t.run(ctx => ctx.db.patch(h.page, { landingTemplate: "wedding-whitelabel" }));
    const id = await trip(h, day + " 12:00", "Eva", true);
    await write(db => db.patch(id, { status: "confirmed" }));
    const initial = await h.as.query(api.portalDesk.notices, {});
    expect(initial.rows).toHaveLength(1);
    vi.setSystemTime(now + 120_000);
    await write(db => db.patch(id, { paymentStatus: "completed" }));
    expect(await h.as.query(api.portalDesk.notices, {})).toEqual(initial);
  });

  test("revalida avisos anteriores de pagamento e preserva mudanças de horário e pagamentos de outras reservas", async () => {
    const h = await hotel();
    const portal = await trip(h, day + " 12:00", "Ana", true);
    const page = await trip(h, day + " 12:30", "Inês");
    const paid = await trip(h, day + " 13:00", "João", true);
    for (const id of [portal, paid]) await write(db => db.patch(id, { status: "paid", paymentStatus: "completed" }));
    expect((await h.as.query(api.portalOps.notifications, { day }))?.rows.map(n => n.kind).sort()).toEqual(["booking", "paid", "paid"]);
    await write(db => db.patch(portal, { departureDate: day + " 15:00" }));
    for (const paymentStatus of ["pending", "processing", "failed", undefined] as const) {
      for (const id of [portal, page]) await write(db => db.patch(id, { paymentStatus }));
      const ops = await h.as.query(api.portalOps.notifications, { day });
      expect.soft(ops?.rows.map(n => [n.kind, n.orderId])).toEqual([["moved", portal], ["paid", paid]]);
      const bell = await h.as.query(api.portalDesk.notices, {});
      expect.soft(bell.rows.filter(n => n.kind === "paid").map(n => n.orderId)).toEqual([paid]);
    }
  });

  test("pedidos, cancelamento e referência guardam autor e hora sem texto, referência ou contactos", async () => {
    const h = await hotel();
    const { as } = await colleague(h.org, "Marta");
    const change = await trip(h, day + " 12:00", "Eva");
    const cancel = await trip(h, day + " 12:15", "Rita");
    const unpaid = await trip(h, day + " 12:30", "Luís", true);
    const message = "Mensagem privada 912345678";
    await as.mutation(api.portal.requestChange, { id: change, kind: "change", message });
    await expect(as.mutation(api.portal.requestChange, { id: change, kind: "change", message })).rejects.toThrow(/minuto/);
    await as.mutation(api.portal.requestChange, { id: cancel, kind: "cancel", message });
    await as.mutation(api.portalDesk.setReference, { id: unpaid, reference: "referência interna" });
    await as.mutation(api.portalDesk.setReference, { id: unpaid, reference: " referência interna  " });
    await as.mutation(api.portal.cancelUnpaid, { id: unpaid });
    const log = await t.run(ctx => ctx.db.query("portalOpsActivity").collect());
    expect(log.map(e => e.kind).sort()).toEqual(["cancelRequested", "cancelled", "changeRequested", "referenceChanged"]);
    for (const e of log) expect(e).toMatchObject({ authorName: "Marta", at: now, organizacaoId: h.org, partnershipId: h.page });
    const result = await h.as.query(api.portalOps.day, { day });
    expect(result?.entries.filter(e => e.author === "Marta")).toHaveLength(4);
    expect(JSON.stringify({ log, result })).not.toMatch(/Mensagem privada|912345678|referência interna|private@|pagamento-privado/);
    const notices = await h.as.query(api.portalOps.notifications, { day });
    expect(notices?.rows.filter(n => n.kind === "cancelled")).toMatchObject([{ orderId: unpaid, at: now }]);
    const other = await hotel("Sol");
    expect((await other.as.query(api.portalOps.day, { day }))?.entries).toEqual([]);
    expect((await other.as.query(api.portalOps.notifications, { day }))?.rows).toEqual([]);
  });

  test("ações sobre reservas em eventos não escrevem no diário da receção", async () => {
    const h = await hotel();
    await t.run(ctx => ctx.db.patch(h.org, { segmento: "Weddings" }));
    const id = await trip(h, day + " 12:00", "João", true);
    await h.as.mutation(api.portal.requestChange, { id, kind: "change", message: "Outro horário" });
    await h.as.mutation(api.portalDesk.setReference, { id, reference: "Evento" });
    await h.as.mutation(api.portal.cancelUnpaid, { id });
    expect(await t.run(ctx => ctx.db.query("portalOpsActivity").collect())).toEqual([]);
  });

  test("resumo diário, autor da reserva e histórico de recolhas sem repetir ações ou expor a ficha", async () => {
    const h = await hotel();
    const when = day + " 00:05";
    const id = await trip(h, when, "Olívia");
    await trip(h, day + "T00:30", "Carlos", true);
    await trip(h, "2026-07-12 00:00", "Amanhã");
    await trip(await hotel("Sol"), when, "Outro hotel");
    await h.as.mutation(api.portalDesk.saveGuestFile, { id, version: 0, room: "420", note: "Informação privada" });
    for (const value of [true, true, false]) await h.as.mutation(api.portalDesk.markPickup, { id, when, field: "notified", value });
    await h.as.mutation(api.portalDesk.markPickup, { id, when, field: "handled", value: true });
    const history = await h.as.query(api.portalOps.day, { day });
    expect(history?.trips).toEqual({ confirmed: 1, unpaid: 1, cancelled: 0, done: 0 });
    expect(history?.entries.map(e => e.kind).sort()).toEqual(["booking", "guestFile", "handled", "notified", "unnotified"]);
    expect(history?.entries.find(e => e.kind === "booking")?.author).toBe("Joana");
    expect(JSON.stringify(history)).not.toMatch(/Informação privada|pagamento-privado|private@|Outro hotel|Amanhã/);
  });

  test("avisos de pagamento e cancelamento, voos e horários, com revalidação após mudança de página", async () => {
    const h = await hotel();
    const other = await hotel("Sol");
    const id = await trip(h, day + " 00:35", "André", true);
    await trip(other, day + " 00:25", "Outro hotel");
    await t.run(ctx => ctx.db.insert("flightChecks", {
      key: "TP1351@" + day, checkedAt: now, status: "Delayed", arrivesScheduled: day + "T00:30", arrives: day + "T00:55",
    }));
    const live = await h.as.query(api.portalDesk.reception, { since: now });
    expect(live?.rows).toMatchObject([{ id, at: now + 25 * 60_000, flight: { late: 25 }, missing: ["payment", "phone"] }]);
    await write(db => db.patch(id, { status: "paid", paymentStatus: "completed" }));
    await write(db => db.patch(id, { status: "cancelled" }));
    const notices = await h.as.query(api.portalOps.notifications, { day });
    expect(notices?.rows.map(r => r.kind).sort()).toEqual(["cancelled", "paid"]);
    expect(JSON.stringify(notices)).not.toMatch(/Outro hotel|private@|pagamento-privado/);
    expect((await h.as.query(api.portalOps.day, { day }))?.trips.cancelled).toBe(1);
    expect((await h.as.query(api.portalDesk.reception, { since: now }))?.rows).toEqual([]);
    await write(db => db.patch(id, { partnershipId: other.page }));
    expect((await h.as.query(api.portalOps.notifications, { day }))?.rows).toEqual([]);
    expect((await h.as.query(api.portalOps.day, { day }))?.entries).toEqual([]);
  });
});

describe("páginas da operação", () => {
  const page = { page: 0, pageSize: 1 };
  const minute = Math.floor(now / 60_000);

  test("as tarefas em atraso vêm primeiro e o detalhe continua acessível fora da página", async () => {
    const h = await hotel();
    const other = await hotel("Sol");
    const note = await h.as.mutation(api.portalDesk.addShiftNote, { text: "Nota para a equipa" });
    const mine = await h.as.mutation(api.portalDesk.addShiftNote, { text: "Bagagem", task: { ...task, assignee: h.id } });
    const late = await h.as.mutation(api.portalDesk.addShiftNote, {
      text: "Recolha", task: { ...task, priority: "low", deadline: day + "T00:01" },
    });
    const all = { ...page, minute, mine: false };
    expect(await h.as.query(api.portalOps.shiftPage, all)).toMatchObject({ rows: [{ id: late }], total: 3, pageCount: 3 });
    expect(await h.as.query(api.portalOps.shiftPage, { ...all, mine: true, page: 5 })).toMatchObject({
      rows: [{ id: mine, task: { assignee: h.id, version: 1 } }], page: 0, total: 1,
    });
    expect(await h.as.query(api.portalOps.shiftPage, { ...all, page: 99 })).toMatchObject({ page: 2, rows: [{ id: note }] });
    expect(await h.as.query(api.portalOps.summary, { day })).toMatchObject({ pending: 3 });
    expect(await h.as.query(api.portalOps.shiftDetail, { id: note })).toMatchObject({ text: "Nota para a equipa", task: null });
    expect(await other.as.query(api.portalOps.shiftDetail, { id: note })).toBeNull();
    expect(await h.as.query(api.portalOps.shiftDetail, { id: "inválido" })).toBeNull();
    await h.as.mutation(api.portalDesk.resolveShiftNote, { id: note });
    expect(await h.as.query(api.portalOps.shiftDetail, { id: note })).toBeNull();
  });

  test("a atividade permite consultar mais de 100 registos, com totais do dia inteiro", async () => {
    const h = await hotel();
    const other = await hotel("Sol");
    const id = await h.as.mutation(api.portalDesk.addShiftNote, { text: "Primeira nota" });
    await t.run(async ctx => {
      for (let i = 1; i <= 105; i++) await ctx.db.insert("portalOpsActivity", {
        organizacaoId: h.org, partnershipId: h.page, noteId: id, author: h.id, authorName: "Rui", at: now + i, kind: "noteDone",
      });
    });
    await trip(h, day + " 10:45", "Eva", true);
    const data = await h.as.query(api.portalOps.activityPage, { day, page: 10, pageSize: 10 });
    expect(data).toMatchObject({ total: 107, page: 10, pageCount: 11, created: 1, finished: 105 });
    expect(data?.rows).toHaveLength(7);
    const detail = { id: data!.rows.find(r => r.kind === "noteAdded")!.id };
    expect(await h.as.query(api.portalOps.activityDetail, detail)).toMatchObject({ text: "Primeira nota" });
    expect(await other.as.query(api.portalOps.activityDetail, detail)).toBeNull();
    expect(await h.as.query(api.portalOps.activityPage, { ...page, day: "2026-07-10" })).toMatchObject({ total: 0 });
    await expect(h.as.query(api.portalOps.summary, { day: "2026-02-31" })).rejects.toThrow(/Data/);
  });

  test("filtra antes de paginar, agrupa os alertas e revalida o pagamento e o hotel", async () => {
    const h = await hotel();
    const other = await hotel("Sol");
    const id = await trip(h, day + "T00:35", "André", true);
    await trip(other, day + " 00:25", "Outro hotel");
    await t.run(async ctx => {
      await ctx.db.insert("flightChecks", {
        key: "TP1351@" + day, checkedAt: now, status: "Delayed", arrivesScheduled: day + "T00:30", arrives: day + "T00:55",
      });
      await ctx.db.insert("portalNotices", {
        organizacaoId: h.org, orderId: id, kind: "paid", key: "paid:" + id, at: now, title: "Aviso prematuro",
      });
      for (let i = 0; i < 103; i++) await ctx.db.insert("portalNotices", {
        organizacaoId: h.org, orderId: id, kind: "moved", key: "moved:" + i, at: now + i, title: "Hora " + i,
      });
    });
    const args = { ...page, minute };
    const recent = await h.as.query(api.portalOps.notificationPage, { ...args, category: "moved", page: 102 });
    expect(recent).toMatchObject({
      rows: [{ title: "Hora 0" }], total: 103, counts: { near: 1, payment: 1, moved: 103, flight: 1, all: 106 },
    });
    const alerts = await h.as.query(api.portalOps.alertPage, args);
    expect(alerts).toMatchObject({ total: 1, rows: [{ id, guest: "André", reason: expect.stringMatching(/25 min.*Por pagar.*Falta o telefone/) }] });
    expect(JSON.stringify({ recent, alerts })).not.toMatch(/Outro hotel|private@|pagamento-privado|prematuro/);
    await write(db => db.patch(id, { partnershipId: other.page }));
    expect(await h.as.query(api.portalOps.notificationPage, { ...args, category: "all" })).toMatchObject({ total: 0 });
    expect(await h.as.query(api.portalOps.alertPage, args)).toMatchObject({ total: 0 });
  });
});

test("a escolha do responsável inclui colegas ativos após muitos convites e exclui acessos de eventos", async () => {
  const h = await hotel();
  await t.run(async ctx => {
    for (let i = 0; i < 101; i++) await ctx.db.insert("partnerUsers", {
      organizacaoId: h.org, email: "convite" + i + "@example.test", name: "Convite", role: "member",
      status: "invited", invitedBy: "Teste", invitedAt: now,
    });
  });
  const last = await colleague(h.org, "Marta");
  expect((await h.as.query(api.portalOps.team, {}))?.members.map(m => m.id)).toEqual([h.id, last.id]);
  const key = await h.as.mutation(api.portalDesk.addShiftNote, { text: "Tarefa", task: { ...task, assignee: last.id } });
  const args = { minute: Math.floor(now / 60_000), page: 0, pageSize: 10 };
  expect(await h.as.query(api.portalOps.shiftDetail, { id: key })).toMatchObject({ task: { responsible: "Marta" } });
  await t.run(ctx => ctx.db.patch(h.org, { segmento: "Weddings" }));
  expect(await h.as.query(api.portalOps.shiftDetail, { id: key })).toBeNull();
  expect(await h.as.query(api.portalOps.shiftPage, { ...args, mine: false })).toBeNull();
  expect(await h.as.query(api.portalOps.summary, { day })).toBeNull();
  expect(await h.as.query(api.portalOps.activityPage, { day, page: 0, pageSize: 10 })).toBeNull();
  expect(await h.as.query(api.portalOps.notificationPage, { ...args, category: "all" })).toBeNull();
  expect(await h.as.query(api.portalOps.alertPage, args)).toBeNull();
});

test("as páginas usam o relógio de Lisboa e mantêm os contratos antigos ao ultrapassar 100 registos", async () => {
  const h = await hotel();
  const id = await trip(h, day + "T00:15", "Helena", true);
  const apiArgs = { page: 0, pageSize: 20, minute: 0 };
  const entry = await h.as.query(api.portalOps.activityPage, { day, page: 0, pageSize: 20 });
  const detail = { id: entry!.rows[0]!.id };
  expect(await h.as.query(api.portalOps.activityDetail, detail)).toMatchObject({ kind: "booking", orderId: id });
  await t.run(async ctx => {
    for (let i = 0; i < 101; i++) await ctx.db.insert("portalNotices", {
      organizacaoId: h.org, orderId: id, kind: "moved", key: "time:" + i, at: now - i, title: "Recolha " + i,
    });
  });
  const legacy = await h.as.query(api.portalOps.notifications, { day });
  expect(legacy?.partial).toBe(true);
  expect(legacy?.rows).toHaveLength(100);
  const page = await h.as.query(api.portalOps.notificationPage, { ...apiArgs, category: "near" });
  expect(page).toMatchObject({ total: 1, rows: [{ id, title: "Recolha daqui a 5 min" }], counts: { moved: 101, payment: 1 } });
  vi.setSystemTime(now + 6 * 60_000);
  expect(await h.as.query(api.portalOps.notificationPage, { ...apiArgs, category: "near" })).toMatchObject({
    total: 0, counts: { moved: 101, payment: 0 },
  });
  expect(await h.as.query(api.portalOps.alertPage, apiArgs)).toMatchObject({ total: 0 });
  const other = await hotel("Sol");
  await write(db => db.patch(id, { partnershipId: other.page }));
  expect(await h.as.query(api.portalOps.activityDetail, detail)).toBeNull();
});

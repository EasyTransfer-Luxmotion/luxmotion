import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import { exigirAdmin, lerAcesso } from "./lib/admin";
import { lisbonDay } from "./lib/automations/format";
import { requireDriver } from "./lib/driverAccess";
import { cents, EXTRA_LABEL } from "./lib/driverRules";
import { writeLedger } from "./lib/driverSteps";
import { readDriverSettings, routeLabel, tellDriver } from "./lib/driverTrips";
import { matchesSearch, pageArgs, pageOf } from "./lib/list";
import { notificar } from "./lib/notificar";
import { checkFile, mondayOf } from "./driverApp";
import { plusDays } from "./portalDesk";

/*
 * What the drivers earn (Plano B, 06.20). Every closed trip, approved
 * extra and tip is a line of driverLedger, once; the cash a driver kept is
 * a negative one. Each Monday the lines up to Sunday become a payout, which
 * the team pays at the bank and marks here: this code never moves money.
 */

const who = (a: { nome: string | null; email: string | null }) => a.nome ?? a.email ?? "Operação";
const euro = (n: number) => `${n.toFixed(2).replace(".", ",")} €`;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const nextMonth = (m: string) => plusDays(`${m}-28`, 5).slice(0, 7);

const lineOf = (l: Doc<"driverLedger">) => ({ id: l._id as string, kind: l.kind, amount: l.amount, day: l.day, label: l.label, tripId: (l.tripId as string) ?? null, paid: Boolean(l.payoutId) });
export type LedgerLine = ReturnType<typeof lineOf>;
const payoutOf = async (ctx: Pick<QueryCtx, "storage">, p: Doc<"driverPayouts">) => ({
  id: p._id as string,
  from: p.from,
  until: p.until,
  amount: p.amount,
  lines: p.lines,
  status: p.status,
  receiptUrl: p.receipt ? await ctx.storage.getUrl(p.receipt) : null,
  at: p.at,
  paidAt: p.paidAt ?? null,
  reference: p.reference ?? null,
});

/* The lines no payout has taken yet. */
const unpaidOf = (ctx: Pick<QueryCtx, "db">, driverId: Id<"driverUsers">, until?: string) =>
  ctx.db
    .query("driverLedger")
    .withIndex("by_driver_payout", (q) => {
      const x = q.eq("driverId", driverId).eq("payoutId", undefined);
      return until ? x.lte("day", until) : x;
    })
    .take(2000);
const sum = (rows: { amount: number }[]) => cents(rows.reduce((n, r) => n + r.amount, 0));

/* ─── The driver ───────────────────────────────────────────────────── */

export const wallet = query({
  args: { day: v.string() },
  handler: async (ctx, { day }) => {
    const { user } = await requireDriver(ctx);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new ConvexError("Data inválida.");
    const { settings } = await readDriverSettings(ctx);
    const open = await unpaidOf(ctx, user._id);
    const payouts = await ctx.db.query("driverPayouts").withIndex("by_driver", (q) => q.eq("driverId", user._id)).order("desc").take(30);
    /* Eight weeks, for the bars. */
    const first = plusDays(mondayOf(day), -49);
    const recent = await ctx.db.query("driverLedger").withIndex("by_driver_day", (q) => q.eq("driverId", user._id).gte("day", first)).take(2000);
    const earned = recent.filter((l) => l.kind !== "cash");
    const ahead = await ctx.db.query("driverTrips").withIndex("by_driver_pickup", (q) => q.eq("driverId", user._id).gte("pickupAt", Date.now())).take(200);
    return {
      balance: sum(open),
      /* Asked for and not decided yet: not in the balance. */
      waiting: sum((await ctx.db.query("driverExtras").withIndex("by_status", (q) => q.eq("status", "requested")).order("desc").take(500)).filter((e) => e.driverId === user._id).map((e) => ({ amount: e.driverAmount }))),
      upcoming: sum(ahead.filter((t) => t.state === "assigned").map((t) => ({ amount: t.pay }))),
      processing: sum(payouts.filter((p) => p.status === "open")),
      minimum: settings.minimumPayout,
      weeks: Array.from({ length: 8 }, (_, i) => {
        const from = plusDays(first, i * 7);
        const to = plusDays(from, 7);
        const mine = earned.filter((l) => l.day >= from && l.day < to);
        return { from, amount: sum(mine), trips: mine.filter((l) => l.kind === "trip").length };
      }),
      lines: open.sort((a, b) => (a.day === b.day ? b.at - a.at : a.day < b.day ? 1 : -1)).slice(0, 60).map(lineOf),
      payouts: await Promise.all(payouts.filter((p) => p.status !== "cancelled").map((p) => payoutOf(ctx, p))),
    };
  },
});

/* A month's statement, line by line, to keep or give to the accountant. */
export const statement = query({
  args: { month: v.string() },
  handler: async (ctx, { month }) => {
    const { user } = await requireDriver(ctx);
    return await statementOf(ctx, user._id, month);
  },
});
async function statementOf(ctx: QueryCtx, driverId: Id<"driverUsers">, month: string) {
  if (!MONTH.test(month)) throw new ConvexError("Mês inválido.");
  const rows = await ctx.db.query("driverLedger").withIndex("by_driver_day", (q) => q.eq("driverId", driverId).gte("day", `${month}-01`).lt("day", `${nextMonth(month)}-01`)).take(2000);
  return { month, lines: rows.map(lineOf), total: sum(rows), earned: sum(rows.filter((l) => l.kind !== "cash")), cash: sum(rows.filter((l) => l.kind === "cash")), trips: rows.filter((l) => l.kind === "trip").length };
}

export const payout = query({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const { user } = await requireDriver(ctx);
    const nid = ctx.db.normalizeId("driverPayouts", id);
    const p = nid ? await ctx.db.get(nid) : null;
    if (!p || p.driverId !== user._id) return null;
    const rows = await ctx.db.query("driverLedger").withIndex("by_payout", (q) => q.eq("payoutId", p._id)).take(2000);
    return { ...(await payoutOf(ctx, p)), items: rows.map(lineOf) };
  },
});

/* The driver's invoice or receipt for a payout. */
export const attachReceipt = mutation({
  args: { payoutId: v.id("driverPayouts"), file: v.id("_storage") },
  handler: async (ctx, a) => {
    const { user } = await requireDriver(ctx);
    const p = await ctx.db.get(a.payoutId);
    if (!p || p.driverId !== user._id || p.status === "cancelled") throw new ConvexError("Este pagamento não é seu.");
    await checkFile(ctx, a.file, ["image/", "application/pdf"], 15);
    await ctx.db.patch(p._id, { receipt: a.file, receiptAt: Date.now() });
    await notificar(ctx, { chave: `drvreceipt:${p._id}:${a.file}`, tipo: "documento", titulo: `${user.name} enviou o recibo de ${euro(p.amount)}`, href: "/motoristas/pagamentos", valor: p.amount });
    return null;
  },
});

/* ─── The week closes ──────────────────────────────────────────────── */

async function closeFor(ctx: MutationCtx, driver: Doc<"driverUsers">, until: string, minimum: number, by: string) {
  const rows = await unpaidOf(ctx, driver._id, until);
  const amount = sum(rows);
  if (!rows.length || amount < Math.max(0.01, minimum)) return null;
  const contact = await ctx.db.get(driver.contactId);
  const billing = contact?.motorista?.faturacao;
  const id = await ctx.db.insert("driverPayouts", { driverId: driver._id, from: rows.reduce((m, r) => (r.day < m ? r.day : m), rows[0]!.day), until, amount, lines: rows.length, status: "open", holder: billing?.titular ?? driver.name, iban: billing?.iban ?? "", at: Date.now(), by });
  for (const r of rows) await ctx.db.patch(r._id, { payoutId: id });
  await tellDriver(ctx, driver._id, { key: `payout:${id}`, kind: "money", title: `Pagamento de ${euro(amount)} a caminho`, detail: "Junte o seu recibo para o processarmos.", href: "/money" });
  return { id, amount };
}

/* Monday morning: everything up to Sunday, for each driver with enough to
   pay. What doesn't reach the minimum waits for the next week. */
export const closeWeek = internalMutation({
  args: { after: v.optional(v.id("driverUsers")), until: v.optional(v.string()), done: v.optional(v.number()), total: v.optional(v.number()) },
  handler: async (ctx, a): Promise<void> => {
    const until = a.until ?? plusDays(mondayOf(lisbonDay(Date.now())), -1);
    const { settings } = await readDriverSettings(ctx);
    const all = await ctx.db.query("driverUsers").take(2000);
    const from = a.after ? all.findIndex((d) => d._id === a.after) + 1 : 0;
    const batch = all.slice(from, from + 25);
    let done = a.done ?? 0;
    let total = a.total ?? 0;
    for (const d of batch) {
      const r = await closeFor(ctx, d, until, settings.minimumPayout, "sistema");
      if (r) {
        done++;
        total = cents(total + r.amount);
      }
    }
    if (from + 25 < all.length) return void (await ctx.scheduler.runAfter(0, internal.driverMoney.closeWeek, { after: batch[batch.length - 1]!._id, until, done, total }));
    if (done) await notificar(ctx, { chave: `drvweek:${until}`, tipo: "aviso", titulo: `${done} pagamento${done > 1 ? "s" : ""} a motoristas por fazer`, detalhe: `Serviços até ${until.split("-").reverse().join("/")} · ${euro(total)}`, href: "/motoristas/pagamentos", valor: total });
  },
});

/* ─── The team ─────────────────────────────────────────────────────── */

const vPayoutStatus = v.union(v.literal("open"), v.literal("paid"), v.literal("cancelled"));
export const payouts = query({
  args: { status: vPayoutStatus, search: v.optional(v.string()), ...pageArgs },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, "parcerias", "ver", "valores");
    const rows = await ctx.db.query("driverPayouts").withIndex("by_status", (q) => q.eq("status", a.status)).order("desc").take(1000);
    const names = new Map<string, Doc<"driverUsers"> | null>();
    for (const r of rows) if (!names.has(r.driverId)) names.set(r.driverId, await ctx.db.get(r.driverId));
    const found = rows.filter((r) => matchesSearch(a.search, [names.get(r.driverId)?.name, r.reference]));
    const page = pageOf(found, a);
    return {
      ...page,
      total: found.length,
      amount: sum(found),
      rows: await Promise.all(page.rows.map(async (p) => ({ ...(await payoutOf(ctx, p)), driver: names.get(p.driverId)?.name ?? "—", contactId: (names.get(p.driverId)?.contactId as string) ?? null, holder: p.holder, iban: p.iban || null, paidBy: p.paidBy ?? null }))),
    };
  },
});

export const payoutLines = query({
  args: { id: v.id("driverPayouts") },
  handler: async (ctx, { id }) => {
    await exigirAdmin(ctx, "parcerias", "ver", "valores");
    return (await ctx.db.query("driverLedger").withIndex("by_payout", (q) => q.eq("payoutId", id)).take(2000)).map(lineOf);
  },
});

/* Paid at the bank by a person: here only the record of it. */
export const markPaid = mutation({
  args: { id: v.id("driverPayouts"), reference: v.optional(v.string()) },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, "parcerias", "editar", "valores");
    const by = who(await lerAcesso(ctx));
    const p = await ctx.db.get(a.id);
    if (!p || p.status !== "open") throw new ConvexError("Este pagamento já não está por fazer.");
    const reference = a.reference?.trim().slice(0, 80) || undefined;
    await ctx.db.patch(p._id, { status: "paid", paidAt: Date.now(), paidBy: by, reference });
    await tellDriver(ctx, p.driverId, { key: `paid:${p._id}`, kind: "money", title: `Pagámos-lhe ${euro(p.amount)}`, detail: reference ? `Referência: ${reference}` : undefined, href: "/money" });
    return null;
  },
});

/* The lines go back to the balance and into the next payout. */
export const cancelPayout = mutation({
  args: { id: v.id("driverPayouts") },
  handler: async (ctx, { id }) => {
    await exigirAdmin(ctx, "parcerias", "editar", "valores");
    const p = await ctx.db.get(id);
    if (!p || p.status !== "open") throw new ConvexError("Só se anula um pagamento por fazer.");
    for (const l of await ctx.db.query("driverLedger").withIndex("by_payout", (q) => q.eq("payoutId", id)).take(2000)) await ctx.db.patch(l._id, { payoutId: undefined });
    await ctx.db.patch(id, { status: "cancelled" });
    return null;
  },
});

/* Close one driver's account now, whatever the minimum. */
export const payNow = mutation({
  args: { driverId: v.id("driverUsers") },
  handler: async (ctx, { driverId }) => {
    await exigirAdmin(ctx, "parcerias", "editar", "valores");
    const by = who(await lerAcesso(ctx));
    const d = await ctx.db.get(driverId);
    if (!d) throw new ConvexError("Este motorista já não existe.");
    const r = await closeFor(ctx, d, lisbonDay(Date.now()), 0, by);
    if (!r) throw new ConvexError("Não há nada a pagar a este motorista.");
    return r.amount;
  },
});

/* A bonus, or a correction with its reason; both show to the driver. */
export const adjust = mutation({
  args: { driverId: v.id("driverUsers"), amount: v.number(), label: v.string(), bonus: v.optional(v.boolean()) },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, "parcerias", "editar", "valores");
    const by = who(await lerAcesso(ctx));
    const amount = cents(a.amount);
    const label = a.label.trim().slice(0, 160);
    if (!amount || Math.abs(amount) > 5000) throw new ConvexError("O valor não está certo.");
    if (a.bonus && amount < 0) throw new ConvexError("Um prémio é sempre um valor positivo.");
    if (label.length < 3) throw new ConvexError("Escreva o motivo: o motorista vai vê-lo.");
    if (!(await ctx.db.get(a.driverId))) throw new ConvexError("Este motorista já não existe.");
    const now = Date.now();
    await writeLedger(ctx, { driverId: a.driverId, key: `adjust:${a.driverId}:${now}`, kind: a.bonus ? "bonus" : "adjustment", amount, day: lisbonDay(now), label, by });
    await tellDriver(ctx, a.driverId, { key: `adjust:${a.driverId}:${now}`, kind: "money", title: `${a.bonus ? "Prémio" : "Acerto"} de ${euro(amount)}`, detail: label, href: "/money" });
    return null;
  },
});

export const accountOf = query({
  args: { driverId: v.id("driverUsers"), month: v.string() },
  handler: async (ctx, { driverId, month }) => {
    await exigirAdmin(ctx, "parcerias", "ver", "valores");
    return { balance: sum(await unpaidOf(ctx, driverId)), ...(await statementOf(ctx, driverId, month)) };
  },
});

/* ─── Extras ───────────────────────────────────────────────────────── */

export const extrasToDecide = query({
  args: {},
  handler: async (ctx) => {
    await exigirAdmin(ctx, "reservas", "ver");
    const rows = await ctx.db.query("driverExtras").withIndex("by_status", (q) => q.eq("status", "requested")).order("desc").take(100);
    const out = [];
    for (const e of rows) {
      const o = await ctx.db.get(e.orderId);
      if (!o) continue;
      out.push({ id: e._id as string, number: o.orderNumber ?? null, route: routeLabel(o), driver: (await ctx.db.get(e.driverId))?.name ?? "—", kind: e.kind, label: EXTRA_LABEL[e.kind], quantity: e.quantity, amount: e.amount, driverAmount: e.driverAmount, note: e.note ?? null, by: e.by, photoUrl: e.photo ? await ctx.storage.getUrl(e.photo) : null, at: e.at });
    }
    return out;
  },
});

/* Nothing is charged to the client nor credited to the driver before
   this. `chargeGuest`: it shows on the client's page to pay, or it is ours
   to bear (a toll, a courtesy). */
export const decideExtra = mutation({
  args: { id: v.id("driverExtras"), approve: v.boolean(), amount: v.optional(v.number()), driverAmount: v.optional(v.number()), chargeGuest: v.optional(v.boolean()) },
  handler: async (ctx, a) => {
    await exigirAdmin(ctx, "reservas", "editar", "valores");
    const by = who(await lerAcesso(ctx));
    const e = await ctx.db.get(a.id);
    if (!e || e.status !== "requested") throw new ConvexError("Este extra já foi decidido.");
    const now = Date.now();
    if (!a.approve) {
      await ctx.db.patch(e._id, { status: "rejected", decidedAt: now, decidedBy: by });
      if (e.by === "driver") await tellDriver(ctx, e.driverId, { key: `extra:${e._id}`, kind: "money", title: `Extra não aprovado: ${EXTRA_LABEL[e.kind].toLowerCase()}`, detail: "Fale com a operação se achar que é engano.", href: `/trip/${e.tripId}` });
      return null;
    }
    const amount = cents(a.amount ?? e.amount);
    const driverAmount = cents(a.driverAmount ?? e.driverAmount);
    if (!(amount >= 0) || amount > 1000 || !(driverAmount >= 0) || driverAmount > 1000) throw new ConvexError("O valor não está certo.");
    await ctx.db.patch(e._id, { status: "approved", amount, driverAmount, chargeGuest: (a.chargeGuest ?? true) && amount > 0, decidedAt: now, decidedBy: by });
    await creditExtra(ctx, { ...e, driverAmount });
    if (driverAmount > 0) await tellDriver(ctx, e.driverId, { key: `extra:${e._id}`, kind: "money", title: `Extra aprovado: ${euro(driverAmount)} para si`, detail: EXTRA_LABEL[e.kind], href: `/trip/${e.tripId}` });
    return null;
  },
});

async function creditExtra(ctx: MutationCtx, e: Doc<"driverExtras">) {
  if (!(e.driverAmount > 0)) return;
  const t = await ctx.db.get(e.tripId);
  const o = await ctx.db.get(e.orderId);
  await writeLedger(ctx, { driverId: e.driverId, key: `extra:${e._id}`, kind: e.kind === "tip" ? "tip" : "extra", amount: e.driverAmount, day: t?.day ?? lisbonDay(Date.now()), label: `${EXTRA_LABEL[e.kind]}${e.quantity > 1 ? ` × ${e.quantity}` : ""} · ${o?.orderNumber ?? "serviço"}`, tripId: e.tripId });
}

/* The client paid the driver in hand: the driver's part is already
   credited, so what they kept comes off. */
export const extraPaidCash = mutation({
  args: { id: v.id("driverExtras") },
  handler: async (ctx, { id }) => {
    await exigirAdmin(ctx, "reservas", "editar", "valores");
    const e = await ctx.db.get(id);
    if (!e || e.status !== "approved") throw new ConvexError("Só um extra aprovado e por pagar.");
    const o = await ctx.db.get(e.orderId);
    await ctx.db.patch(id, { status: "paid", paidAt: Date.now(), paidHow: "cash" });
    await writeLedger(ctx, { driverId: e.driverId, key: `extraCash:${id}`, kind: "cash", amount: -e.amount, day: lisbonDay(Date.now()), label: `Dinheiro recebido do cliente · ${EXTRA_LABEL[e.kind].toLowerCase()} · ${o?.orderNumber ?? ""}`, tripId: e.tripId });
    return null;
  },
});

/* Stripe says the guest's extras were paid (http.ts). Applied once. */
export const extraPaid = internalMutation({
  args: { ref: v.string(), method: v.optional(v.string()), amount: v.optional(v.number()) },
  handler: async (ctx, a) => {
    const p = await ctx.db.query("driverExtraPayments").withIndex("by_ref", (q) => q.eq("ref", a.ref)).first();
    if (!p) throw new Error(`Pagamento de extras desconhecido: ${a.ref}`);
    if (p.paidAt) return;
    const now = Date.now();
    await ctx.db.patch(p._id, { paidAt: now });
    const o = await ctx.db.get((await ctx.db.get(p.tripId))!.orderId);
    const href = o?.orderNumber ? `/orders/${encodeURIComponent(o.orderNumber)}` : "/orders";
    let again = 0;
    for (const id of p.extraIds) {
      const e = await ctx.db.get(id);
      if (!e) continue;
      if (e.status === "paid") {
        again = cents(again + e.amount);
        continue;
      }
      await ctx.db.patch(id, { status: "paid", paidAt: now, paidHow: a.method ?? "stripe" });
      if (e.kind === "tip") {
        await creditExtra(ctx, e);
        await tellDriver(ctx, e.driverId, { key: `tip:${id}`, kind: "money", title: `Gorjeta de ${euro(e.driverAmount)}`, detail: o ? routeLabel(o) : undefined, href: "/money" });
      }
    }
    await notificar(ctx, { chave: `extraPaid:${a.ref}`, tipo: "reserva", titulo: `Extras pagos na reserva ${o?.orderNumber ?? ""}`.trim(), href, valor: a.amount ?? p.amount });
    /* Two payment pages open and both paid: a person gives it back. */
    if (again > 0) await notificar(ctx, { chave: `extraTwice:${a.ref}`, tipo: "aviso", titulo: `Extras pagos duas vezes: devolver ${euro(again)}`, detalhe: o?.orderNumber, href, tom: "aviso", valor: again });
  },
});

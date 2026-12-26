import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { notificar } from "./notificar";

const euros = (n: number) => `${n.toFixed(2).replace(".", ",")} €`;

/*
 * Money the team has to look at: it came in for a booking that was
 * cancelled, already paid, whose pickup had passed, or whose seats were
 * sold meanwhile. In the bell and in the booking's own history, once per
 * payment (Stripe repeats its events).
 * False when it was already told.
 */
export async function warnPayment(ctx: MutationCtx, o: Doc<"orders">, a: { why: "cancelada" | "repetido" | "tarde" | "lugares"; requestId?: string; amount: number }): Promise<boolean> {
  const operacao = `stripe-${a.why}-${a.requestId ?? o._id}`;
  const told = await ctx.db
    .query("registoReservas")
    .withIndex("by_operacao", (q) => q.eq("operacao", operacao))
    .first();
  if (told) return false;
  const number = o.orderNumber ?? "";
  const text = {
    cancelada: { titulo: `Pagamento numa reserva cancelada: ${number}`, nota: `Entraram ${euros(a.amount)} pelo Stripe depois de a reserva ser cancelada. Devolva no Stripe, ou reabra a reserva e emita a fatura aqui.` },
    repetido: { titulo: `Reserva paga duas vezes: ${number}`, nota: `Entraram mais ${euros(a.amount)} pelo Stripe com a reserva já paga. Confirme e devolva o que estiver a mais.` },
    tarde: { titulo: `Pagamento depois da hora da recolha: ${number}`, nota: `Entraram ${euros(a.amount)} pelo Stripe já depois da hora da recolha. Confirme se a viagem se fez.` },
    lugares: { titulo: `Saída com lugares a mais: ${number}`, nota: `Entraram ${euros(a.amount)} pelo Stripe quando os lugares da saída já tinham sido vendidos. Fale com o cliente para mudar de saída ou devolver.` },
  }[a.why];
  await ctx.db.insert("registoReservas", {
    reservaId: o._id,
    numero: number,
    accao: "pagamento",
    de: o.paymentStatus ?? "pending",
    para: "completed",
    ator: "Stripe",
    operacao,
    resultado: "feito",
    nota: text.nota,
    em: Date.now(),
  });
  await notificar(ctx, {
    chave: operacao,
    tipo: "aviso",
    titulo: text.titulo,
    detalhe: text.nota,
    href: number ? `/orders/${encodeURIComponent(number)}` : "/orders",
    valor: a.amount,
    tom: "aviso",
  });
  return true;
}

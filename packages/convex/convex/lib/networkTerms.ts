import { ConvexError, type Infer } from "convex/values";
import type { EntityRef } from "./networkTables";
import type { networkTermsTables, Terms, vExample } from "./networkTermsTables";
import { eTipoServico } from "./tipoServico";

export type Agreement = Infer<typeof networkTermsTables.networkTerms.validator>;
type Engine = Agreement["engine"];
type Example = Infer<typeof vExample>;

function day(value: string) {
  const d = new Date(value + "T00:00:00Z");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(d.getTime()) || d.toISOString().slice(0, 10) !== value) {
    throw new ConvexError("Indique uma data válida.");
  }
}

// Products with 10 000 basis points or 1 000 services must stay safe integers.
function money(cents: number) {
  if (!Number.isSafeInteger(cents) || cents < 0 || cents > 9_000_000_000)
    throw new ConvexError("Indique um montante entre 0 e 90 000 000 € com até duas casas decimais.");
}

function percentage(bps: number) {
  if (!Number.isSafeInteger(bps) || bps < 0 || bps > 10000)
    throw new ConvexError("Indique uma percentagem entre 0 e 100 com até duas casas decimais.");
}

export function checkedTerms(entity: EntityRef, engine: Engine, input: Terms): Terms {
  const t = { ...input, name: input.name.trim(), conditions: input.conditions.trim(), tariffRef: input.tariffRef?.trim() };
  if (!t.name || t.name.length > 120) throw new ConvexError("Dê um nome ao acordo com até 120 caracteres.");
  if (t.conditions.length > 600) throw new ConvexError("Limite as condições de cancelamento a 600 caracteres.");
  day(t.start);
  if (t.end !== undefined) {
    day(t.end);
    if (t.end < t.start) throw new ConvexError("A data de fim não pode ser anterior ao início.");
  }
  if (t.service !== undefined && !eTipoServico(t.service)) throw new ConvexError("Escolha um serviço válido.");
  if (["supplier", "tariff"].includes(engine) && !t.service) throw new ConvexError("Escolha o serviço abrangido pelo acordo.");
  if (engine === "tariff" ? !t.tariffRef || t.tariffRef.length > 120 : t.tariffRef !== undefined)
    throw new ConvexError("Indique uma referência até 120 caracteres apenas para um tarifário negociado.");
  if (engine === "supplier" ? !t.supplier : t.supplier || t.collector === "supplier")
    throw new ConvexError("Associe o fornecedor apenas a um acordo de execução.");
  if (engine === "bonus" || engine === "recurring") {
    if (!t.referred || t.referred === entity) throw new ConvexError("Escolha outro parceiro da carteira como angariado.");
  } else if (t.referred) throw new ConvexError("Só a angariação pode ter um parceiro angariado.");
  if (engine === "bonus") {
    if (t.period !== "once" || t.service || t.unit !== "booking")
      throw new ConvexError("O bónus é único por angariado, independentemente do serviço.");
  } else if (t.period === "once") throw new ConvexError("Só o bónus de angariação pode ser único.");
  if (engine === "recurring" && !t.end) throw new ConvexError("A comissão recorrente exige uma data de fim.");

  money(t.fixedCents);
  percentage(t.rateBps);
  if (engine === "none" && (t.rateBps || t.fixedCents)) throw new ConvexError("Uma parceria sem comissão não aceita valores.");
  if (["fixed", "net", "tariff", "bonus"].includes(engine) && (!t.fixedCents || t.rateBps))
    throw new ConvexError("Este modelo exige apenas um valor fixo positivo.");
  if ((engine === "percent" || engine === "markup") && !t.rateBps) throw new ConvexError("Indique uma percentagem positiva.");
  if (engine === "markup" && t.fixedCents) throw new ConvexError("O acréscimo é apenas percentual.");
  if ((engine === "supplier" || engine === "recurring") && !t.fixedCents && !t.rateBps)
    throw new ConvexError("Indique uma percentagem ou um valor fixo.");
  return t;
}

export function conflicts(a: Agreement, b: Agreement) {
  if (!b.active || (a.entity === b.entity && a.agreement === b.agreement)) return false;
  // A single referral belongs to one originator, regardless of the model name.
  if (a.referred !== b.referred || a.supplier !== b.supplier) return false;
  if (a.engine === "bonus" && b.engine === "bonus") return true;
  if (a.service && b.service && a.service !== b.service) return false;
  return !(a.end && a.end < b.start || b.end && b.end < a.start);
}

export function calculate(engine: Engine, t: Terms, e: Example) {
  day(e.day);
  money(e.revenueCents);
  money(e.costCents);
  percentage(e.vatBps);
  if (!Number.isSafeInteger(e.services) || e.services < 1 || e.services > 1000)
    throw new ConvexError("Indique entre 1 e 1000 serviços.");
  const reason = e.day < t.start || (t.end && e.day > t.end) ? "Fora da validade"
    : e.cancelled && t.cancellation === "void" ? "Cancelamento sem efeito financeiro"
    : engine === "bonus" && e.alreadyAwarded ? "Bónus já atribuído" : null;

  // Inputs are totals per booking with VAT included. The fixed component
  // alone can repeat per service. Round only after applying the percentage.
  const gross = t.basis === "margin" ? Math.max(0, e.revenueCents - e.costCents) : e.revenueCents;
  const divisor = 10000 + (t.excludeVat ? e.vatBps : 0);
  const baseCents = Math.round(gross * 10000 / divisor);
  const fixed = t.fixedCents * (t.unit === "service" ? e.services : 1);
  const amountCents = reason ? 0 : Math.round(gross * t.rateBps / divisor) + fixed;
  return {
    reason, amountCents, baseCents,
    priceCents: reason ? null : engine === "markup" ? e.revenueCents + amountCents : engine === "tariff" ? amountCents : null,
    marginCents: !reason && engine === "net" ? e.revenueCents - amountCents : null,
  };
}

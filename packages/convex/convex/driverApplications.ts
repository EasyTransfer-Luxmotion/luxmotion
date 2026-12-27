import { safeStorageDelete } from "./lib/storage"
import { ConvexError, v } from "convex/values"
import { internal } from "./_generated/api"
import { internalAction, query } from "./_generated/server"
import { internalMutation, mutation } from "./functions"
import { vApplicationSource } from "./lib/driverTables"
import { DAY, HOUR } from "./lib/driverRules"
import { sendEmail } from "./lib/resend"
import { enfileirarLead } from "./lib/leadQueue"
import { avisarPedido } from "./lib/avisoPedido"
import { exigirAdmin } from "./lib/admin";

const languageEntry = v.object({
  code: v.string(),
  level: v.union(
    v.literal("survival"),
    v.literal("intermediate"),
    v.literal("fluent"),
  ),
})

const statusValidator = v.union(
  v.literal("submitted"),
  v.literal("reviewing"),
  v.literal("approved"),
  v.literal("rejected"),
)

const TOKEN = /^[a-f0-9]{32}$/
const MAX_DRAFT = 20_000
/* Never kept here: they are asked again on resuming. */
const NOT_KEPT = /"(iban|nif|swiftBic|emailVerificationCode)":"[^"]+"/

/* What was filled in so far, at every step. The token is made here and is
   the only key: whoever has the link reads the draft. */
export const saveDraft = mutation({
  args: {
    token: v.optional(v.string()),
    step: v.number(),
    data: v.string(),
    email: v.optional(v.string()),
    name: v.optional(v.string()),
    zone: v.optional(v.string()),
    locale: v.optional(v.string()),
    source: v.optional(vApplicationSource),
  },
  handler: async (ctx, a) => {
    if (a.data.length > MAX_DRAFT || NOT_KEPT.test(a.data)) throw new ConvexError("Rascunho inválido.")
    const now = Date.now()
    const email = a.email?.trim().toLowerCase().slice(0, 200) || undefined
    const old = a.token && TOKEN.test(a.token) ? await ctx.db.query("driverDrafts").withIndex("by_token", (q) => q.eq("token", a.token!)).first() : null
    if (old?.submittedAt) return { token: null }
    const row = {
      step: Math.max(0, Math.min(10, Math.floor(a.step))),
      data: a.data,
      email,
      name: a.name?.trim().slice(0, 120) || undefined,
      zone: a.zone?.slice(0, 40) || undefined,
      locale: a.locale?.slice(0, 5),
      updatedAt: now,
    }
    if (old) {
      /* Another email is another person's until confirmed. */
      await ctx.db.patch(old._id, { ...row, ...(email === old.email ? {} : { emailVerifiedAt: undefined }) })
      return { token: old.token }
    }
    const token = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("")
    await ctx.db.insert("driverDrafts", { ...row, token, source: a.source, createdAt: now, reminders: 0 })
    return { token }
  },
})

export const draft = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    if (!TOKEN.test(token)) return null
    const d = await ctx.db.query("driverDrafts").withIndex("by_token", (q) => q.eq("token", token)).first()
    return d && !d.submittedAt ? { step: d.step, data: d.data } : null
  },
})

/* «Apagar o que preenchi», on the form and in the reminder. */
export const dropDraft = mutation({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    if (!TOKEN.test(token)) return
    const d = await ctx.db.query("driverDrafts").withIndex("by_token", (q) => q.eq("token", token)).first()
    if (d) await ctx.db.delete(d._id)
  },
})

/* A day after the last change, and once more three days later. Never to an
   email nobody confirmed, nor after the application went in. */
const REMIND_AFTER = [DAY, 3 * DAY]
const KEEP = 60 * DAY

export const claimReminders = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now()
    const old = await ctx.db.query("driverDrafts").withIndex("by_open", (q) => q.eq("submittedAt", undefined).lt("updatedAt", now - KEEP)).take(200)
    for (const d of old) await ctx.db.delete(d._id)
    const rows = await ctx.db.query("driverDrafts").withIndex("by_open", (q) => q.eq("submittedAt", undefined).gte("updatedAt", now - 10 * DAY).lt("updatedAt", now - DAY)).take(500)
    const out: { id: (typeof rows)[number]["_id"]; token: string; email: string; name: string | null; locale: string }[] = []
    for (const d of rows) {
      if (out.length === 50) break
      if (!d.email || !d.emailVerifiedAt || d.reminders >= REMIND_AFTER.length) continue
      if (now - (d.lastReminderAt ?? d.updatedAt) < REMIND_AFTER[d.reminders]!) continue
      /* Counted before it is sent: two runs at once wrote twice. A failure
         gives it back (reminded). */
      await ctx.db.patch(d._id, { reminders: d.reminders + 1, lastReminderAt: now, lastReminderError: undefined })
      out.push({ id: d._id, token: d.token, email: d.email, name: d.name ?? null, locale: d.locale ?? "pt" })
    }
    return out
  },
})

export const reminderFailed = internalMutation({
  args: { id: v.id("driverDrafts"), error: v.string() },
  handler: async (ctx, a) => {
    const d = await ctx.db.get(a.id)
    /* Tried again in six hours, not at the next run: a day less those. */
    if (d) await ctx.db.patch(a.id, { reminders: Math.max(0, d.reminders - 1), lastReminderAt: Date.now() - REMIND_AFTER[Math.max(0, d.reminders - 1)]! + 6 * HOUR, lastReminderError: a.error.slice(0, 200) })
  },
})

const REMINDER: Record<string, { subject: string; hello: string; body: string; button: string; note: string }> = {
  pt: { subject: "A sua candidatura ficou a meio", hello: "Olá", body: "Guardámos o que já preencheu na candidatura a motorista da EasyTransfer. Faltam poucos passos.", button: "Continuar a candidatura", note: "Por segurança, os documentos e os dados bancários pedem-se outra vez. Se já não tem interesse, ignore este email: o que preencheu é apagado ao fim de 60 dias." },
  en: { subject: "Your application is not finished yet", hello: "Hello", body: "We kept what you filled in on your EasyTransfer driver application. Only a few steps are left.", button: "Continue the application", note: "For your safety, documents and bank details are asked again. If you are no longer interested, ignore this email: what you filled in is deleted after 60 days." },
  es: { subject: "Su candidatura quedó a medias", hello: "Hola", body: "Hemos guardado lo que ya rellenó en su candidatura a conductor de EasyTransfer. Faltan pocos pasos.", button: "Continuar la candidatura", note: "Por seguridad, los documentos y los datos bancarios se piden de nuevo. Si ya no le interesa, ignore este correo: lo que rellenó se borra a los 60 días." },
  fr: { subject: "Votre candidature n'est pas terminée", hello: "Bonjour", body: "Nous avons gardé ce que vous avez rempli dans votre candidature de chauffeur EasyTransfer. Il ne reste que quelques étapes.", button: "Continuer la candidature", note: "Par sécurité, les documents et les coordonnées bancaires sont redemandés. Si cela ne vous intéresse plus, ignorez cet e-mail : ce que vous avez rempli est supprimé après 60 jours." },
  de: { subject: "Ihre Bewerbung ist noch nicht fertig", hello: "Guten Tag", body: "Wir haben gespeichert, was Sie in Ihrer Bewerbung als Fahrer bei EasyTransfer ausgefüllt haben. Es fehlen nur noch wenige Schritte.", button: "Bewerbung fortsetzen", note: "Aus Sicherheitsgründen werden Dokumente und Bankdaten erneut abgefragt. Wenn Sie kein Interesse mehr haben, ignorieren Sie diese E-Mail: Ihre Angaben werden nach 60 Tagen gelöscht." },
  nl: { subject: "Uw aanmelding is nog niet af", hello: "Hallo", body: "We hebben bewaard wat u in uw aanmelding als chauffeur bij EasyTransfer hebt ingevuld. Er zijn nog maar een paar stappen.", button: "Verder met de aanmelding", note: "Voor uw veiligheid vragen we documenten en bankgegevens opnieuw. Hebt u geen interesse meer, negeer dan deze e-mail: uw gegevens worden na 60 dagen verwijderd." },
}
const esc = (x: string) => x.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")

/* Every hour (crons.ts). Without HOST_URL there is no link to send. */
export const remind = internalAction({
  args: {},
  handler: async (ctx): Promise<{ sent: number; failed: number }> => {
    const base = process.env.HOST_URL?.trim().replace(/\/+$/, "")
    if (!base || !process.env.RESEND_API_KEY) return { sent: 0, failed: 0 }
    const due = await ctx.runMutation(internal.driverApplications.claimReminders, {})
    let sent = 0
    for (const d of due) {
      const t = REMINDER[d.locale] ?? REMINDER.en!
      const link = `${base}/${REMINDER[d.locale] ? d.locale : "en"}/drivers/apply?retomar=${d.token}`
      const hello = `${t.hello}${d.name ? ` ${d.name.split(" ")[0]}` : ""},`
      const r = await sendEmail({
        to: [d.email],
        subject: t.subject,
        text: [hello, "", t.body, "", link, "", t.note].join("\n"),
        html: `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1c1b18;max-width:520px"><p>${esc(hello)}</p><p>${esc(t.body)}</p><p style="margin:28px 0"><a href="${esc(link)}" style="background:#8a6a2c;color:#fff;text-decoration:none;padding:12px 22px;border-radius:6px;display:inline-block">${esc(t.button)}</a></p><p style="color:#5a5852;font-size:13px">${esc(t.note)}</p></div>`,
      })
      if (r.ok) sent++
      else await ctx.runMutation(internal.driverApplications.reminderFailed, { id: d.id, error: r.reason === "noKey" ? "Sem RESEND_API_KEY" : r.message })
    }
    return { sent, failed: due.length - sent }
  },
})

export const generateUploadUrl = mutation({
  args: {},
  handler: async (ctx) => {
    return await ctx.storage.generateUploadUrl()
  },
})

export const submit = mutation({
  args: {
    operatingZone: v.string(),

    fullName: v.string(),
    email: v.string(),
    representativeEmail: v.string(),
    phone: v.string(),
    whatsapp: v.string(),
    languages: v.array(languageEntry),
    referral: v.string(),

    vehicleCategory: v.string(),
    vehicleBrand: v.string(),
    vehicleModel: v.string(),
    vehiclePlate: v.string(),
    vehicleColor: v.string(),
    vehicleYear: v.string(),
    vehicleOwnership: v.string(),
    vehiclePassengerCapacity: v.string(),
    vehicleLuggageCapacity: v.string(),
    vehicleTvdeLicensed: v.string(),
    vehicleInteriorPhotoIds: v.array(v.id("_storage")),
    vehicleExteriorPhotoIds: v.array(v.id("_storage")),
    childSeatBaby: v.number(),
    childSeatChild: v.number(),
    childSeatBooster: v.number(),
    surfboardRack: v.boolean(),
    amenities: v.array(v.string()),

    professionalPhotoId: v.optional(v.id("_storage")),
    professionalLicenseId: v.optional(v.id("_storage")),
    vehicleInsuranceId: v.optional(v.id("_storage")),
    proofOfAddressId: v.optional(v.id("_storage")),

    billingAccountHolder: v.string(),
    billingInvoiceName: v.string(),
    billingSwiftBic: v.string(),
    billingIban: v.string(),
    billingNif: v.string(),
    billingTaxOffice: v.string(),
    billingAddress: v.string(),
    billingBankProofId: v.optional(v.id("_storage")),

    availabilityDays: v.array(v.string()),
    availabilityShifts: v.array(v.string()),

    introVideoId: v.optional(v.id("_storage")),

    termsAccepted: v.boolean(),

    source: v.optional(vApplicationSource),
    /* The draft it came from: it stops being reminded. */
    draft: v.optional(v.string()),
  },
  handler: async (ctx, { draft, ...args }) => {
    const begun = draft && TOKEN.test(draft) ? await ctx.db.query("driverDrafts").withIndex("by_token", (q) => q.eq("token", draft)).first() : null
    /* The next number after the latest: counting the whole table on every
       submission stops fitting once it holds thousands. */
    const ultimo = await ctx.db.query("driverApplications").order("desc").first()
    const queuePosition = (ultimo?.queuePosition ?? 0) + 1

    const id = await ctx.db.insert("driverApplications", {
      ...args,
      status: "submitted",
      queuePosition,
      createdAt: Date.now(),
    })

    /* Para o CRM vai só o contacto e a viatura — IBAN, NIF, documentos e
       matrícula ficam aqui. Ver `lib/leadSummary`. */
    await enfileirarLead(ctx, "driverApplications", id)
    await avisarPedido(ctx, "driverApplications", id)

    /* Every draft of the same person: begun on the phone, finished on the
       computer, the first one went on being reminded. */
    const email = args.email.trim().toLowerCase()
    const same = email ? await ctx.db.query("driverDrafts").withIndex("by_email", (q) => q.eq("email", email)).take(20) : []
    for (const d of new Map([...(begun ? [begun] : []), ...same].map((x) => [x._id, x])).values())
      if (!d.submittedAt) await ctx.db.patch(d._id, { submittedAt: Date.now(), data: "{}" })

    return { id, queuePosition }
  },
})

export const list = query({
  args: {},
  handler: async (ctx) => {
    await exigirAdmin(ctx, "candidaturas", "ver");
    const applications = await ctx.db
      .query("driverApplications")
      .withIndex("by_created")
      .collect()
    return applications.reverse()
  },
})

export const get = query({
  args: { id: v.id("driverApplications") },
  handler: async (ctx, args) => {
    await exigirAdmin(ctx, "candidaturas", "ver");
    const application = await ctx.db.get(args.id)
    if (!application) return null

    const singleFileFields = [
      "professionalPhotoId",
      "professionalLicenseId",
      "vehicleInsuranceId",
      "proofOfAddressId",
      "billingBankProofId",
      "introVideoId",
    ] as const

    const fileUrls: Record<string, string | null> = {}
    for (const field of singleFileFields) {
      const storageId = application[field]
      fileUrls[field] = storageId ? await ctx.storage.getUrl(storageId) : null
    }

    const interiorPhotoUrls = await Promise.all(
      application.vehicleInteriorPhotoIds.map((sid) => ctx.storage.getUrl(sid)),
    )
    const exteriorPhotoUrls = await Promise.all(
      application.vehicleExteriorPhotoIds.map((sid) => ctx.storage.getUrl(sid)),
    )

    return {
      ...application,
      fileUrls,
      interiorPhotoUrls,
      exteriorPhotoUrls,
    }
  },
})

export const setStatus = mutation({
  args: {
    id: v.id("driverApplications"),
    status: statusValidator,
  },
  handler: async (ctx, args) => {
    await exigirAdmin(ctx, "candidaturas");
    await ctx.db.patch(args.id, {
      status: args.status,
      reviewedAt: Date.now(),
    })
  },
})

export const remove = mutation({
  args: { id: v.id("driverApplications") },
  handler: async (ctx, args) => {
    await exigirAdmin(ctx, "candidaturas", "editar", "apagar");
    const a = await ctx.db.get(args.id)
    if (!a) return
    /* Os documentos vão com a candidatura: são cartas de condução, seguros e
       IBAN, carregados só para ela, e ficavam no storage depois de a linha
       desaparecer. O ecrã novo usa candidaturas.remover, que faz o mesmo. */
    const ficheiros = [
      a.professionalPhotoId,
      a.professionalLicenseId,
      a.vehicleInsuranceId,
      a.proofOfAddressId,
      a.billingBankProofId,
      a.introVideoId,
      ...a.vehicleInteriorPhotoIds,
      ...a.vehicleExteriorPhotoIds,
    ]
    for (const id of ficheiros) if (id) await safeStorageDelete(ctx, id)
    await ctx.db.delete(args.id)
  },
})

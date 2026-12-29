import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

// Pick up the ECB's daily publication and retry after delays or outages.
crons.hourly("refresh euro reference rates", { minuteUTC: 20 }, internal.siteSettings.refreshExchangeRates);

crons.daily("renew Instagram Login", { hourUTC: 4, minuteUTC: 10 }, internal.instagramLogin.refresh, {});

// Trips driven yesterday become «concluída» (tripCompletion.ts). 03:30 UTC
// is after midnight in Lisbon all year.
crons.daily(
  "complete past trips",
  { hourUTC: 3, minuteUTC: 30 },
  internal.tripCompletion.completePastTrips,
  {},
);

// Refresh the cached Google reviews once a day (04:00 UTC).
crons.daily(
  "refresh google reviews",
  { hourUTC: 4, minuteUTC: 0 },
  internal.googleReviews.fetchGoogleReviews,
);

// Um artigo de blog às terças e outro às quintas. Os crons do Convex são em
// UTC: 10:00 UTC é 10:00 em Lisboa no inverno e 11:00 no verão. Não há forma de
// fixar a hora local num cron UTC, e para um blog a diferença é irrelevante.
// A geração só corre com BLOG_AUTOMATION_ENABLED="true".
crons.weekly(
  "generate blog tuesday",
  { dayOfWeek: "tuesday", hourUTC: 10, minuteUTC: 0 },
  internal.blogAutomation.generateArticle,
  { trigger: "cron" as const },
);
crons.weekly(
  "generate blog thursday",
  { dayOfWeek: "thursday", hourUTC: 10, minuteUTC: 0 },
  internal.blogAutomation.generateArticle,
  { trigger: "cron" as const },
);

// O feed do Instagram, uma vez por dia (05:00 UTC). O site lê a cache: se a
// sincronização falhar, fica o último feed bom no lugar e o erro registado.
crons.daily(
  "sync instagram feed",
  { hourUTC: 5, minuteUTC: 0 },
  internal.instagram.syncInstagram,
  {},
);

// As parcerias publicadas: o checkout tem carros e o endereço é válido.
// 07:00 UTC, antes de a equipa começar. Manda email só se houver problemas.
crons.daily(
  "verificar parcerias",
  { hourUTC: 7, minuteUTC: 0 },
  internal.vigilancia.verificarParceiros,
  {},
);

// As integrações (CloudTalk, Calendly, Drive, DocuSign, WhatsApp, Resend):
// uma leitura a cada uma, às 06:30 UTC, antes da equipa. A que falhar vai
// para o sininho (integrationHealth.ts).
crons.daily(
  "verificar integracoes",
  { hourUTC: 6, minuteUTC: 30 },
  internal.integrationHealth.runChecks,
  {},
);

// A ligação ao Moloni (moloniAuth.ts): o refresh token dura 14 dias e
// renova-se aqui, para não cair numa quinzena sem faturas.
crons.daily(
  "manter o moloni ligado",
  { hourUTC: 6, minuteUTC: 0 },
  internal.moloniAuth.keepAlive,
  {},
);

// Os pedidos originais dos webhooks com mais de 90 dias perdem o corpo
// (nomes, números, texto das mensagens); a linha fica para as contagens.
crons.daily(
  "limpar eventos das integracoes",
  { hourUTC: 3, minuteUTC: 15 },
  internal.integrations.purgeRaw,
  {},
);

// Outbound: the replies and bounces of the Apollo sequences (Apollo has no
// activity webhooks). Does nothing when no sequence has anyone of ours.
crons.interval("poll apollo sequences", { minutes: 15 }, internal.apollo.pollSequences, {});

// The drivers' platform. The alerts (who is late, who has not left, who lost
// signal) and the flights of the next pickups; both do nothing when no
// driver with the app has a trip in the next hours.
crons.interval("drivers watch", { minutes: 5 }, internal.driverTracking.watch, {});
crons.interval("drivers flights", { minutes: 10 }, internal.driverTracking.refreshFlights, {});
// 02:40 UTC: trips nobody closed, tracks older than 90 days, before
// tripCompletion runs at 03:30.
crons.daily("drivers nightly", { hourUTC: 2, minuteUTC: 40 }, internal.driverTracking.nightly, {});
// 08:00 UTC: papers about to expire.
crons.daily("drivers documents", { hourUTC: 8, minuteUTC: 0 }, internal.driverAdmin.expiryReminders, {});
// Driver applications left half-way: a reminder a day later and another three
// days after it. Every hour, so nobody is written to at the same odd time.
crons.interval("driver application reminders", { hours: 1 }, internal.driverApplications.remind, {});
// Monday, 05:30 UTC: last week's services become payouts to make.
crons.weekly("drivers payouts", { dayOfWeek: "monday", hourUTC: 5, minuteUTC: 30 }, internal.driverMoney.closeWeek, {});

// 02:20 UTC: the reservation emails of the partners. The past ones leave the
// list to review; those older than 180 days are deleted.
crons.daily("partner reservation emails", { hourUTC: 2, minuteUTC: 20 }, internal.portalInbox.nightly, {});

crons.interval("Alertas de regresso ao navio", { minutes: 5 }, internal.travelOps.scan, {});
crons.hourly("Lisbon Cruise Port", { minuteUTC: 11 }, internal.portSchedule.refresh, {});
crons.daily("Agency monthly invoices", { hourUTC: 5, minuteUTC: 30 }, internal.agencyBilling.closeMonths, {});
export default crons;

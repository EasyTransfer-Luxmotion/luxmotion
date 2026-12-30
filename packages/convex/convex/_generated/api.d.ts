/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as acesso from "../acesso.js";
import type * as addonImages from "../addonImages.js";
import type * as agencyBilling from "../agencyBilling.js";
import type * as agencyClients from "../agencyClients.js";
import type * as agencyFinance from "../agencyFinance.js";
import type * as apollo from "../apollo.js";
import type * as artigos from "../artigos.js";
import type * as assinaturas from "../assinaturas.js";
import type * as automations from "../automations.js";
import type * as avaliacoes from "../avaliacoes.js";
import type * as avisoPedidos from "../avisoPedidos.js";
import type * as blogAutomation from "../blogAutomation.js";
import type * as blogs from "../blogs.js";
import type * as calendarSync from "../calendarSync.js";
import type * as calendly from "../calendly.js";
import type * as candidaturas from "../candidaturas.js";
import type * as catalogoCorporate from "../catalogoCorporate.js";
import type * as catalogoEventos from "../catalogoEventos.js";
import type * as catalogoExtras from "../catalogoExtras.js";
import type * as catalogoTours from "../catalogoTours.js";
import type * as cloudtalk from "../cloudtalk.js";
import type * as contactQuotes from "../contactQuotes.js";
import type * as contactSubmissions from "../contactSubmissions.js";
import type * as contactos from "../contactos.js";
import type * as contadores from "../contadores.js";
import type * as conversations from "../conversations.js";
import type * as convites from "../convites.js";
import type * as corporateExperiences from "../corporateExperiences.js";
import type * as corporateRequests from "../corporateRequests.js";
import type * as crons from "../crons.js";
import type * as definicoes from "../definicoes.js";
import type * as disponibilidade from "../disponibilidade.js";
import type * as documentos from "../documentos.js";
import type * as driverAdmin from "../driverAdmin.js";
import type * as driverApp from "../driverApp.js";
import type * as driverApplications from "../driverApplications.js";
import type * as driverDispatch from "../driverDispatch.js";
import type * as driverGuest from "../driverGuest.js";
import type * as driverMoney from "../driverMoney.js";
import type * as driverPush from "../driverPush.js";
import type * as driverTracking from "../driverTracking.js";
import type * as drivers from "../drivers.js";
import type * as emailInbound from "../emailInbound.js";
import type * as emailVerification from "../emailVerification.js";
import type * as emails from "../emails.js";
import type * as equipa from "../equipa.js";
import type * as estatistica from "../estatistica.js";
import type * as events from "../events.js";
import type * as flights from "../flights.js";
import type * as fotosExtras from "../fotosExtras.js";
import type * as frota from "../frota.js";
import type * as functions from "../functions.js";
import type * as funis from "../funis.js";
import type * as googleAuth from "../googleAuth.js";
import type * as googleReviews from "../googleReviews.js";
import type * as http from "../http.js";
import type * as imagensBunny from "../imagensBunny.js";
import type * as inicio from "../inicio.js";
import type * as instagram from "../instagram.js";
import type * as instagramLogin from "../instagramLogin.js";
import type * as instagramMirror from "../instagramMirror.js";
import type * as integrationHealth from "../integrationHealth.js";
import type * as integrations from "../integrations.js";
import type * as invoicing from "../invoicing.js";
import type * as leadSummaries from "../leadSummaries.js";
import type * as lib_addons from "../lib/addons.js";
import type * as lib_admin from "../lib/admin.js";
import type * as lib_adminAccao from "../lib/adminAccao.js";
import type * as lib_aerodatabox from "../lib/aerodatabox.js";
import type * as lib_aeroportos from "../lib/aeroportos.js";
import type * as lib_agencyClientTables from "../lib/agencyClientTables.js";
import type * as lib_agencyCredit from "../lib/agencyCredit.js";
import type * as lib_agencyResults from "../lib/agencyResults.js";
import type * as lib_agencyTables from "../lib/agencyTables.js";
import type * as lib_apollo from "../lib/apollo.js";
import type * as lib_attach from "../lib/attach.js";
import type * as lib_automations_counts from "../lib/automations/counts.js";
import type * as lib_automations_engine from "../lib/automations/engine.js";
import type * as lib_automations_events from "../lib/automations/events.js";
import type * as lib_automations_format from "../lib/automations/format.js";
import type * as lib_automations_render from "../lib/automations/render.js";
import type * as lib_automations_seeds from "../lib/automations/seeds.js";
import type * as lib_automations_subjects from "../lib/automations/subjects.js";
import type * as lib_automations_validators from "../lib/automations/validators.js";
import type * as lib_avaliacao from "../lib/avaliacao.js";
import type * as lib_avisoPedido from "../lib/avisoPedido.js";
import type * as lib_bibliotecaFotos from "../lib/bibliotecaFotos.js";
import type * as lib_blogPrompts from "../lib/blogPrompts.js";
import type * as lib_boardFilters from "../lib/boardFilters.js";
import type * as lib_bunny from "../lib/bunny.js";
import type * as lib_calendarHooks from "../lib/calendarHooks.js";
import type * as lib_calendly from "../lib/calendly.js";
import type * as lib_candidaturasContactos from "../lib/candidaturasContactos.js";
import type * as lib_catalogTranslations from "../lib/catalogTranslations.js";
import type * as lib_chargedAmount from "../lib/chargedAmount.js";
import type * as lib_cloudtalk from "../lib/cloudtalk.js";
import type * as lib_contactFacts from "../lib/contactFacts.js";
import type * as lib_contactos from "../lib/contactos.js";
import type * as lib_conversations from "../lib/conversations.js";
import type * as lib_convites from "../lib/convites.js";
import type * as lib_corporateExperienceTranslations from "../lib/corporateExperienceTranslations.js";
import type * as lib_crmLink from "../lib/crmLink.js";
import type * as lib_displayedReviewStats from "../lib/displayedReviewStats.js";
import type * as lib_docusign from "../lib/docusign.js";
import type * as lib_domainProvider from "../lib/domainProvider.js";
import type * as lib_driverAccess from "../lib/driverAccess.js";
import type * as lib_driverMatch from "../lib/driverMatch.js";
import type * as lib_driverRules from "../lib/driverRules.js";
import type * as lib_driverSteps from "../lib/driverSteps.js";
import type * as lib_driverTables from "../lib/driverTables.js";
import type * as lib_driverTrips from "../lib/driverTrips.js";
import type * as lib_driverView from "../lib/driverView.js";
import type * as lib_emailTemplates from "../lib/emailTemplates.js";
import type * as lib_evolution from "../lib/evolution.js";
import type * as lib_frota from "../lib/frota.js";
import type * as lib_funilEntrada from "../lib/funilEntrada.js";
import type * as lib_funilEstado from "../lib/funilEstado.js";
import type * as lib_funis from "../lib/funis.js";
import type * as lib_geo from "../lib/geo.js";
import type * as lib_googleAuth from "../lib/googleAuth.js";
import type * as lib_googleCalendar from "../lib/googleCalendar.js";
import type * as lib_googleDrive from "../lib/googleDrive.js";
import type * as lib_googleMaps from "../lib/googleMaps.js";
import type * as lib_guestList from "../lib/guestList.js";
import type * as lib_hotelDesk from "../lib/hotelDesk.js";
import type * as lib_imagens from "../lib/imagens.js";
import type * as lib_instagramLogin from "../lib/instagramLogin.js";
import type * as lib_instagramMessages from "../lib/instagramMessages.js";
import type * as lib_instagramMirror from "../lib/instagramMirror.js";
import type * as lib_instagramOAuth from "../lib/instagramOAuth.js";
import type * as lib_instagramUnified from "../lib/instagramUnified.js";
import type * as lib_installments from "../lib/installments.js";
import type * as lib_integrations from "../lib/integrations.js";
import type * as lib_inviteEmail from "../lib/inviteEmail.js";
import type * as lib_invoicing from "../lib/invoicing.js";
import type * as lib_invoicingProviders from "../lib/invoicingProviders.js";
import type * as lib_invoicingShared from "../lib/invoicingShared.js";
import type * as lib_latePayments from "../lib/latePayments.js";
import type * as lib_leadQueue from "../lib/leadQueue.js";
import type * as lib_leadSummary from "../lib/leadSummary.js";
import type * as lib_lisbonSchedule from "../lib/lisbonSchedule.js";
import type * as lib_list from "../lib/list.js";
import type * as lib_markdownToTiptap from "../lib/markdownToTiptap.js";
import type * as lib_moloni from "../lib/moloni.js";
import type * as lib_moloniOn from "../lib/moloniOn.js";
import type * as lib_networkCatalog from "../lib/networkCatalog.js";
import type * as lib_networkStatsCosts from "../lib/networkStatsCosts.js";
import type * as lib_networkStatsSources from "../lib/networkStatsSources.js";
import type * as lib_networkStatsTables from "../lib/networkStatsTables.js";
import type * as lib_networkTables from "../lib/networkTables.js";
import type * as lib_networkTerms from "../lib/networkTerms.js";
import type * as lib_networkTermsTables from "../lib/networkTermsTables.js";
import type * as lib_notificar from "../lib/notificar.js";
import type * as lib_openai from "../lib/openai.js";
import type * as lib_opsTables from "../lib/opsTables.js";
import type * as lib_orderFacts from "../lib/orderFacts.js";
import type * as lib_orderLabels from "../lib/orderLabels.js";
import type * as lib_orderList from "../lib/orderList.js";
import type * as lib_orderStats from "../lib/orderStats.js";
import type * as lib_organizationAddress from "../lib/organizationAddress.js";
import type * as lib_otaMail from "../lib/otaMail.js";
import type * as lib_ownerProfiles from "../lib/ownerProfiles.js";
import type * as lib_pagination from "../lib/pagination.js";
import type * as lib_parceriaPorSlug from "../lib/parceriaPorSlug.js";
import type * as lib_partnerAccess from "../lib/partnerAccess.js";
import type * as lib_partnerActivity from "../lib/partnerActivity.js";
import type * as lib_partnerChanges from "../lib/partnerChanges.js";
import type * as lib_partnerCommission from "../lib/partnerCommission.js";
import type * as lib_partnerDomains from "../lib/partnerDomains.js";
import type * as lib_partnerDrivers from "../lib/partnerDrivers.js";
import type * as lib_partnerInvites from "../lib/partnerInvites.js";
import type * as lib_partnerPages from "../lib/partnerPages.js";
import type * as lib_partnerProfiles from "../lib/partnerProfiles.js";
import type * as lib_partnerSignup from "../lib/partnerSignup.js";
import type * as lib_partnerTables from "../lib/partnerTables.js";
import type * as lib_partnerWallet from "../lib/partnerWallet.js";
import type * as lib_perfilMotorista from "../lib/perfilMotorista.js";
import type * as lib_permissoes from "../lib/permissoes.js";
import type * as lib_planBooking from "../lib/planBooking.js";
import type * as lib_planTables from "../lib/planTables.js";
import type * as lib_portWindow from "../lib/portWindow.js";
import type * as lib_portalActivityTables from "../lib/portalActivityTables.js";
import type * as lib_portalDrivers from "../lib/portalDrivers.js";
import type * as lib_portalExperience from "../lib/portalExperience.js";
import type * as lib_portalNotices from "../lib/portalNotices.js";
import type * as lib_portalSegments from "../lib/portalSegments.js";
import type * as lib_portalTrips from "../lib/portalTrips.js";
import type * as lib_portalWeddings from "../lib/portalWeddings.js";
import type * as lib_precoTours from "../lib/precoTours.js";
import type * as lib_precoTransfer from "../lib/precoTransfer.js";
import type * as lib_pricing from "../lib/pricing.js";
import type * as lib_pricingSnapshot from "../lib/pricingSnapshot.js";
import type * as lib_quote from "../lib/quote.js";
import type * as lib_quotedText from "../lib/quotedText.js";
import type * as lib_referral from "../lib/referral.js";
import type * as lib_requests from "../lib/requests.js";
import type * as lib_resend from "../lib/resend.js";
import type * as lib_rsaJwt from "../lib/rsaJwt.js";
import type * as lib_saidas from "../lib/saidas.js";
import type * as lib_salesData from "../lib/salesData.js";
import type * as lib_salesTables from "../lib/salesTables.js";
import type * as lib_serviceCars from "../lib/serviceCars.js";
import type * as lib_simulated from "../lib/simulated.js";
import type * as lib_storage from "../lib/storage.js";
import type * as lib_stripeCheckout from "../lib/stripeCheckout.js";
import type * as lib_stripeFee from "../lib/stripeFee.js";
import type * as lib_stripeSessions from "../lib/stripeSessions.js";
import type * as lib_tabelasImagens from "../lib/tabelasImagens.js";
import type * as lib_tipoServico from "../lib/tipoServico.js";
import type * as lib_travelAccess from "../lib/travelAccess.js";
import type * as lib_travelOpsTables from "../lib/travelOpsTables.js";
import type * as lib_triggers from "../lib/triggers.js";
import type * as lib_upsellTranslations from "../lib/upsellTranslations.js";
import type * as lib_utils from "../lib/utils.js";
import type * as lib_vPerna from "../lib/vPerna.js";
import type * as lib_webhookSignatures from "../lib/webhookSignatures.js";
import type * as lib_weddingFrame from "../lib/weddingFrame.js";
import type * as marketingStats from "../marketingStats.js";
import type * as migracaoBunny from "../migracaoBunny.js";
import type * as migracaoTextoBunny from "../migracaoTextoBunny.js";
import type * as moloniAuth from "../moloniAuth.js";
import type * as networkCatalog from "../networkCatalog.js";
import type * as networkEnrollment from "../networkEnrollment.js";
import type * as networkProfile from "../networkProfile.js";
import type * as networkStats from "../networkStats.js";
import type * as networkTerms from "../networkTerms.js";
import type * as newBookings from "../newBookings.js";
import type * as newsletterSubscriptions from "../newsletterSubscriptions.js";
import type * as notificacoes from "../notificacoes.js";
import type * as orderFacts from "../orderFacts.js";
import type * as orders from "../orders.js";
import type * as parceiros from "../parceiros.js";
import type * as partnerAddresses from "../partnerAddresses.js";
import type * as partnerApplications from "../partnerApplications.js";
import type * as partnerLeads from "../partnerLeads.js";
import type * as partnerSignup from "../partnerSignup.js";
import type * as partners from "../partners.js";
import type * as partnerships from "../partnerships.js";
import type * as pastExperiences from "../pastExperiences.js";
import type * as payments from "../payments.js";
import type * as pedidos from "../pedidos.js";
import type * as perfis from "../perfis.js";
import type * as portSchedule from "../portSchedule.js";
import type * as portal from "../portal.js";
import type * as portalActivities from "../portalActivities.js";
import type * as portalActivity from "../portalActivity.js";
import type * as portalAgreements from "../portalAgreements.js";
import type * as portalBooking from "../portalBooking.js";
import type * as portalDesk from "../portalDesk.js";
import type * as portalEmails from "../portalEmails.js";
import type * as portalImages from "../portalImages.js";
import type * as portalInbox from "../portalInbox.js";
import type * as portalLive from "../portalLive.js";
import type * as portalOps from "../portalOps.js";
import type * as portalPlan from "../portalPlan.js";
import type * as portalSales from "../portalSales.js";
import type * as portalWeather from "../portalWeather.js";
import type * as portefolio from "../portefolio.js";
import type * as pricingReport from "../pricingReport.js";
import type * as procurar from "../procurar.js";
import type * as recompressao from "../recompressao.js";
import type * as reservas from "../reservas.js";
import type * as saidas from "../saidas.js";
import type * as schoolQuoteSubmissions from "../schoolQuoteSubmissions.js";
import type * as siteSettings from "../siteSettings.js";
import type * as stripe from "../stripe.js";
import type * as teamMembers from "../teamMembers.js";
import type * as tourAddons from "../tourAddons.js";
import type * as tourBookings from "../tourBookings.js";
import type * as tourInquiries from "../tourInquiries.js";
import type * as tourReviews from "../tourReviews.js";
import type * as tourScarcity from "../tourScarcity.js";
import type * as tourSchedules from "../tourSchedules.js";
import type * as tourStops from "../tourStops.js";
import type * as tours from "../tours.js";
import type * as traducaoAutomatica from "../traducaoAutomatica.js";
import type * as travelBatch from "../travelBatch.js";
import type * as travelOps from "../travelOps.js";
import type * as tripCompletion from "../tripCompletion.js";
import type * as universalAddons from "../universalAddons.js";
import type * as upsells from "../upsells.js";
import type * as vehicleCategories from "../vehicleCategories.js";
import type * as vehicles from "../vehicles.js";
import type * as veiculos from "../veiculos.js";
import type * as vigilancia from "../vigilancia.js";
import type * as weddingLinks from "../weddingLinks.js";
import type * as weddingQuoteSubmissions from "../weddingQuoteSubmissions.js";
import type * as whatsapp from "../whatsapp.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  acesso: typeof acesso;
  addonImages: typeof addonImages;
  agencyBilling: typeof agencyBilling;
  agencyClients: typeof agencyClients;
  agencyFinance: typeof agencyFinance;
  apollo: typeof apollo;
  artigos: typeof artigos;
  assinaturas: typeof assinaturas;
  automations: typeof automations;
  avaliacoes: typeof avaliacoes;
  avisoPedidos: typeof avisoPedidos;
  blogAutomation: typeof blogAutomation;
  blogs: typeof blogs;
  calendarSync: typeof calendarSync;
  calendly: typeof calendly;
  candidaturas: typeof candidaturas;
  catalogoCorporate: typeof catalogoCorporate;
  catalogoEventos: typeof catalogoEventos;
  catalogoExtras: typeof catalogoExtras;
  catalogoTours: typeof catalogoTours;
  cloudtalk: typeof cloudtalk;
  contactQuotes: typeof contactQuotes;
  contactSubmissions: typeof contactSubmissions;
  contactos: typeof contactos;
  contadores: typeof contadores;
  conversations: typeof conversations;
  convites: typeof convites;
  corporateExperiences: typeof corporateExperiences;
  corporateRequests: typeof corporateRequests;
  crons: typeof crons;
  definicoes: typeof definicoes;
  disponibilidade: typeof disponibilidade;
  documentos: typeof documentos;
  driverAdmin: typeof driverAdmin;
  driverApp: typeof driverApp;
  driverApplications: typeof driverApplications;
  driverDispatch: typeof driverDispatch;
  driverGuest: typeof driverGuest;
  driverMoney: typeof driverMoney;
  driverPush: typeof driverPush;
  driverTracking: typeof driverTracking;
  drivers: typeof drivers;
  emailInbound: typeof emailInbound;
  emailVerification: typeof emailVerification;
  emails: typeof emails;
  equipa: typeof equipa;
  estatistica: typeof estatistica;
  events: typeof events;
  flights: typeof flights;
  fotosExtras: typeof fotosExtras;
  frota: typeof frota;
  functions: typeof functions;
  funis: typeof funis;
  googleAuth: typeof googleAuth;
  googleReviews: typeof googleReviews;
  http: typeof http;
  imagensBunny: typeof imagensBunny;
  inicio: typeof inicio;
  instagram: typeof instagram;
  instagramLogin: typeof instagramLogin;
  instagramMirror: typeof instagramMirror;
  integrationHealth: typeof integrationHealth;
  integrations: typeof integrations;
  invoicing: typeof invoicing;
  leadSummaries: typeof leadSummaries;
  "lib/addons": typeof lib_addons;
  "lib/admin": typeof lib_admin;
  "lib/adminAccao": typeof lib_adminAccao;
  "lib/aerodatabox": typeof lib_aerodatabox;
  "lib/aeroportos": typeof lib_aeroportos;
  "lib/agencyClientTables": typeof lib_agencyClientTables;
  "lib/agencyCredit": typeof lib_agencyCredit;
  "lib/agencyResults": typeof lib_agencyResults;
  "lib/agencyTables": typeof lib_agencyTables;
  "lib/apollo": typeof lib_apollo;
  "lib/attach": typeof lib_attach;
  "lib/automations/counts": typeof lib_automations_counts;
  "lib/automations/engine": typeof lib_automations_engine;
  "lib/automations/events": typeof lib_automations_events;
  "lib/automations/format": typeof lib_automations_format;
  "lib/automations/render": typeof lib_automations_render;
  "lib/automations/seeds": typeof lib_automations_seeds;
  "lib/automations/subjects": typeof lib_automations_subjects;
  "lib/automations/validators": typeof lib_automations_validators;
  "lib/avaliacao": typeof lib_avaliacao;
  "lib/avisoPedido": typeof lib_avisoPedido;
  "lib/bibliotecaFotos": typeof lib_bibliotecaFotos;
  "lib/blogPrompts": typeof lib_blogPrompts;
  "lib/boardFilters": typeof lib_boardFilters;
  "lib/bunny": typeof lib_bunny;
  "lib/calendarHooks": typeof lib_calendarHooks;
  "lib/calendly": typeof lib_calendly;
  "lib/candidaturasContactos": typeof lib_candidaturasContactos;
  "lib/catalogTranslations": typeof lib_catalogTranslations;
  "lib/chargedAmount": typeof lib_chargedAmount;
  "lib/cloudtalk": typeof lib_cloudtalk;
  "lib/contactFacts": typeof lib_contactFacts;
  "lib/contactos": typeof lib_contactos;
  "lib/conversations": typeof lib_conversations;
  "lib/convites": typeof lib_convites;
  "lib/corporateExperienceTranslations": typeof lib_corporateExperienceTranslations;
  "lib/crmLink": typeof lib_crmLink;
  "lib/displayedReviewStats": typeof lib_displayedReviewStats;
  "lib/docusign": typeof lib_docusign;
  "lib/domainProvider": typeof lib_domainProvider;
  "lib/driverAccess": typeof lib_driverAccess;
  "lib/driverMatch": typeof lib_driverMatch;
  "lib/driverRules": typeof lib_driverRules;
  "lib/driverSteps": typeof lib_driverSteps;
  "lib/driverTables": typeof lib_driverTables;
  "lib/driverTrips": typeof lib_driverTrips;
  "lib/driverView": typeof lib_driverView;
  "lib/emailTemplates": typeof lib_emailTemplates;
  "lib/evolution": typeof lib_evolution;
  "lib/frota": typeof lib_frota;
  "lib/funilEntrada": typeof lib_funilEntrada;
  "lib/funilEstado": typeof lib_funilEstado;
  "lib/funis": typeof lib_funis;
  "lib/geo": typeof lib_geo;
  "lib/googleAuth": typeof lib_googleAuth;
  "lib/googleCalendar": typeof lib_googleCalendar;
  "lib/googleDrive": typeof lib_googleDrive;
  "lib/googleMaps": typeof lib_googleMaps;
  "lib/guestList": typeof lib_guestList;
  "lib/hotelDesk": typeof lib_hotelDesk;
  "lib/imagens": typeof lib_imagens;
  "lib/instagramLogin": typeof lib_instagramLogin;
  "lib/instagramMessages": typeof lib_instagramMessages;
  "lib/instagramMirror": typeof lib_instagramMirror;
  "lib/instagramOAuth": typeof lib_instagramOAuth;
  "lib/instagramUnified": typeof lib_instagramUnified;
  "lib/installments": typeof lib_installments;
  "lib/integrations": typeof lib_integrations;
  "lib/inviteEmail": typeof lib_inviteEmail;
  "lib/invoicing": typeof lib_invoicing;
  "lib/invoicingProviders": typeof lib_invoicingProviders;
  "lib/invoicingShared": typeof lib_invoicingShared;
  "lib/latePayments": typeof lib_latePayments;
  "lib/leadQueue": typeof lib_leadQueue;
  "lib/leadSummary": typeof lib_leadSummary;
  "lib/lisbonSchedule": typeof lib_lisbonSchedule;
  "lib/list": typeof lib_list;
  "lib/markdownToTiptap": typeof lib_markdownToTiptap;
  "lib/moloni": typeof lib_moloni;
  "lib/moloniOn": typeof lib_moloniOn;
  "lib/networkCatalog": typeof lib_networkCatalog;
  "lib/networkStatsCosts": typeof lib_networkStatsCosts;
  "lib/networkStatsSources": typeof lib_networkStatsSources;
  "lib/networkStatsTables": typeof lib_networkStatsTables;
  "lib/networkTables": typeof lib_networkTables;
  "lib/networkTerms": typeof lib_networkTerms;
  "lib/networkTermsTables": typeof lib_networkTermsTables;
  "lib/notificar": typeof lib_notificar;
  "lib/openai": typeof lib_openai;
  "lib/opsTables": typeof lib_opsTables;
  "lib/orderFacts": typeof lib_orderFacts;
  "lib/orderLabels": typeof lib_orderLabels;
  "lib/orderList": typeof lib_orderList;
  "lib/orderStats": typeof lib_orderStats;
  "lib/organizationAddress": typeof lib_organizationAddress;
  "lib/otaMail": typeof lib_otaMail;
  "lib/ownerProfiles": typeof lib_ownerProfiles;
  "lib/pagination": typeof lib_pagination;
  "lib/parceriaPorSlug": typeof lib_parceriaPorSlug;
  "lib/partnerAccess": typeof lib_partnerAccess;
  "lib/partnerActivity": typeof lib_partnerActivity;
  "lib/partnerChanges": typeof lib_partnerChanges;
  "lib/partnerCommission": typeof lib_partnerCommission;
  "lib/partnerDomains": typeof lib_partnerDomains;
  "lib/partnerDrivers": typeof lib_partnerDrivers;
  "lib/partnerInvites": typeof lib_partnerInvites;
  "lib/partnerPages": typeof lib_partnerPages;
  "lib/partnerProfiles": typeof lib_partnerProfiles;
  "lib/partnerSignup": typeof lib_partnerSignup;
  "lib/partnerTables": typeof lib_partnerTables;
  "lib/partnerWallet": typeof lib_partnerWallet;
  "lib/perfilMotorista": typeof lib_perfilMotorista;
  "lib/permissoes": typeof lib_permissoes;
  "lib/planBooking": typeof lib_planBooking;
  "lib/planTables": typeof lib_planTables;
  "lib/portWindow": typeof lib_portWindow;
  "lib/portalActivityTables": typeof lib_portalActivityTables;
  "lib/portalDrivers": typeof lib_portalDrivers;
  "lib/portalExperience": typeof lib_portalExperience;
  "lib/portalNotices": typeof lib_portalNotices;
  "lib/portalSegments": typeof lib_portalSegments;
  "lib/portalTrips": typeof lib_portalTrips;
  "lib/portalWeddings": typeof lib_portalWeddings;
  "lib/precoTours": typeof lib_precoTours;
  "lib/precoTransfer": typeof lib_precoTransfer;
  "lib/pricing": typeof lib_pricing;
  "lib/pricingSnapshot": typeof lib_pricingSnapshot;
  "lib/quote": typeof lib_quote;
  "lib/quotedText": typeof lib_quotedText;
  "lib/referral": typeof lib_referral;
  "lib/requests": typeof lib_requests;
  "lib/resend": typeof lib_resend;
  "lib/rsaJwt": typeof lib_rsaJwt;
  "lib/saidas": typeof lib_saidas;
  "lib/salesData": typeof lib_salesData;
  "lib/salesTables": typeof lib_salesTables;
  "lib/serviceCars": typeof lib_serviceCars;
  "lib/simulated": typeof lib_simulated;
  "lib/storage": typeof lib_storage;
  "lib/stripeCheckout": typeof lib_stripeCheckout;
  "lib/stripeFee": typeof lib_stripeFee;
  "lib/stripeSessions": typeof lib_stripeSessions;
  "lib/tabelasImagens": typeof lib_tabelasImagens;
  "lib/tipoServico": typeof lib_tipoServico;
  "lib/travelAccess": typeof lib_travelAccess;
  "lib/travelOpsTables": typeof lib_travelOpsTables;
  "lib/triggers": typeof lib_triggers;
  "lib/upsellTranslations": typeof lib_upsellTranslations;
  "lib/utils": typeof lib_utils;
  "lib/vPerna": typeof lib_vPerna;
  "lib/webhookSignatures": typeof lib_webhookSignatures;
  "lib/weddingFrame": typeof lib_weddingFrame;
  marketingStats: typeof marketingStats;
  migracaoBunny: typeof migracaoBunny;
  migracaoTextoBunny: typeof migracaoTextoBunny;
  moloniAuth: typeof moloniAuth;
  networkCatalog: typeof networkCatalog;
  networkEnrollment: typeof networkEnrollment;
  networkProfile: typeof networkProfile;
  networkStats: typeof networkStats;
  networkTerms: typeof networkTerms;
  newBookings: typeof newBookings;
  newsletterSubscriptions: typeof newsletterSubscriptions;
  notificacoes: typeof notificacoes;
  orderFacts: typeof orderFacts;
  orders: typeof orders;
  parceiros: typeof parceiros;
  partnerAddresses: typeof partnerAddresses;
  partnerApplications: typeof partnerApplications;
  partnerLeads: typeof partnerLeads;
  partnerSignup: typeof partnerSignup;
  partners: typeof partners;
  partnerships: typeof partnerships;
  pastExperiences: typeof pastExperiences;
  payments: typeof payments;
  pedidos: typeof pedidos;
  perfis: typeof perfis;
  portSchedule: typeof portSchedule;
  portal: typeof portal;
  portalActivities: typeof portalActivities;
  portalActivity: typeof portalActivity;
  portalAgreements: typeof portalAgreements;
  portalBooking: typeof portalBooking;
  portalDesk: typeof portalDesk;
  portalEmails: typeof portalEmails;
  portalImages: typeof portalImages;
  portalInbox: typeof portalInbox;
  portalLive: typeof portalLive;
  portalOps: typeof portalOps;
  portalPlan: typeof portalPlan;
  portalSales: typeof portalSales;
  portalWeather: typeof portalWeather;
  portefolio: typeof portefolio;
  pricingReport: typeof pricingReport;
  procurar: typeof procurar;
  recompressao: typeof recompressao;
  reservas: typeof reservas;
  saidas: typeof saidas;
  schoolQuoteSubmissions: typeof schoolQuoteSubmissions;
  siteSettings: typeof siteSettings;
  stripe: typeof stripe;
  teamMembers: typeof teamMembers;
  tourAddons: typeof tourAddons;
  tourBookings: typeof tourBookings;
  tourInquiries: typeof tourInquiries;
  tourReviews: typeof tourReviews;
  tourScarcity: typeof tourScarcity;
  tourSchedules: typeof tourSchedules;
  tourStops: typeof tourStops;
  tours: typeof tours;
  traducaoAutomatica: typeof traducaoAutomatica;
  travelBatch: typeof travelBatch;
  travelOps: typeof travelOps;
  tripCompletion: typeof tripCompletion;
  universalAddons: typeof universalAddons;
  upsells: typeof upsells;
  vehicleCategories: typeof vehicleCategories;
  vehicles: typeof vehicles;
  veiculos: typeof veiculos;
  vigilancia: typeof vigilancia;
  weddingLinks: typeof weddingLinks;
  weddingQuoteSubmissions: typeof weddingQuoteSubmissions;
  whatsapp: typeof whatsapp;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  orderFacts: {
    btree: {
      aggregateBetween: FunctionReference<
        "query",
        "internal",
        { k1?: any; k2?: any; namespace?: any },
        { count: number; sum: number }
      >;
      aggregateBetweenBatch: FunctionReference<
        "query",
        "internal",
        { queries: Array<{ k1?: any; k2?: any; namespace?: any }> },
        Array<{ count: number; sum: number }>
      >;
      atNegativeOffset: FunctionReference<
        "query",
        "internal",
        { k1?: any; k2?: any; namespace?: any; offset: number },
        { k: any; s: number; v: any }
      >;
      atOffset: FunctionReference<
        "query",
        "internal",
        { k1?: any; k2?: any; namespace?: any; offset: number },
        { k: any; s: number; v: any }
      >;
      atOffsetBatch: FunctionReference<
        "query",
        "internal",
        {
          queries: Array<{
            k1?: any;
            k2?: any;
            namespace?: any;
            offset: number;
          }>;
        },
        Array<{ k: any; s: number; v: any }>
      >;
      get: FunctionReference<
        "query",
        "internal",
        { key: any; namespace?: any },
        null | { k: any; s: number; v: any }
      >;
      offset: FunctionReference<
        "query",
        "internal",
        { k1?: any; key: any; namespace?: any },
        number
      >;
      offsetUntil: FunctionReference<
        "query",
        "internal",
        { k2?: any; key: any; namespace?: any },
        number
      >;
      paginate: FunctionReference<
        "query",
        "internal",
        {
          cursor?: string;
          k1?: any;
          k2?: any;
          limit: number;
          namespace?: any;
          order: "asc" | "desc";
        },
        {
          cursor: string;
          isDone: boolean;
          page: Array<{ k: any; s: number; v: any }>;
        }
      >;
      paginateNamespaces: FunctionReference<
        "query",
        "internal",
        { cursor?: string; limit: number },
        { cursor: string; isDone: boolean; page: Array<any> }
      >;
      validate: FunctionReference<
        "query",
        "internal",
        { namespace?: any },
        any
      >;
    };
    inspect: {
      display: FunctionReference<"query", "internal", { namespace?: any }, any>;
      dump: FunctionReference<"query", "internal", { namespace?: any }, string>;
      inspectNode: FunctionReference<
        "query",
        "internal",
        { namespace?: any; node?: string },
        null
      >;
      listTreeNodes: FunctionReference<
        "query",
        "internal",
        { take?: number },
        Array<{
          _creationTime: number;
          _id: string;
          aggregate?: { count: number; sum: number };
          items: Array<{ k: any; s: number; v: any }>;
          subtrees: Array<string>;
        }>
      >;
      listTrees: FunctionReference<
        "query",
        "internal",
        { take?: number },
        Array<{
          _creationTime: number;
          _id: string;
          maxNodeSize: number;
          namespace?: any;
          root: string;
        }>
      >;
    };
    public: {
      clear: FunctionReference<
        "mutation",
        "internal",
        { maxNodeSize?: number; namespace?: any; rootLazy?: boolean },
        null
      >;
      delete_: FunctionReference<
        "mutation",
        "internal",
        { key: any; namespace?: any },
        null
      >;
      deleteIfExists: FunctionReference<
        "mutation",
        "internal",
        { key: any; namespace?: any },
        any
      >;
      init: FunctionReference<
        "mutation",
        "internal",
        { maxNodeSize?: number; namespace?: any; rootLazy?: boolean },
        null
      >;
      insert: FunctionReference<
        "mutation",
        "internal",
        { key: any; namespace?: any; summand?: number; value: any },
        null
      >;
      makeRootLazy: FunctionReference<
        "mutation",
        "internal",
        { namespace?: any },
        null
      >;
      replace: FunctionReference<
        "mutation",
        "internal",
        {
          currentKey: any;
          namespace?: any;
          newKey: any;
          newNamespace?: any;
          summand?: number;
          value: any;
        },
        null
      >;
      replaceOrInsert: FunctionReference<
        "mutation",
        "internal",
        {
          currentKey: any;
          namespace?: any;
          newKey: any;
          newNamespace?: any;
          summand?: number;
          value: any;
        },
        any
      >;
    };
  };
};

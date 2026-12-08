import type { AutomationEvent, Channel, Filters, Recipient, Texts, Timing } from "./validators";

/*
 * The starting templates and automations (automations.seedDefaults). The
 * automations start switched off: each one is turned on in the back-office
 * once someone has read it — in production, the booking confirmation only
 * after the n8n one is switched off, or the client gets two.
 *
 * The first three are David's messages (2026-12-07) that the operation used
 * to write by hand; the back-office buttons use them too (`key`).
 */

export type SeedTemplate = {
  key: string;
  name: string;
  channel: Channel;
  audience: "external" | "internal";
  texts: Texts;
};

export type SeedAutomation = {
  seedKey: string;
  name: string;
  event: AutomationEvent;
  recipient: Recipient;
  channel: Channel;
  template: string;
  timing: Timing;
  filters: Filters;
  respectQuietHours: boolean;
};

const now: Timing = { amount: 0, unit: "minutes", direction: "after" };

export const SEED_TEMPLATES: SeedTemplate[] = [
  {
    key: "confirmation",
    name: "Confirmação da reserva (WhatsApp)",
    channel: "whatsapp",
    audience: "external",
    texts: {
      pt: {
        body: `Olá {nome} 👋, o meu nome é {remetente}, da EasyTransfer Ericeira, a empresa responsável pelo seu transfer, e venho informar que a sua reserva está confirmada ✅

Resumo do transfer:

Data: {data_curta} | Hora: {hora}
Passageiros: {pessoas}
Recolha: {recolha}
Destino: {destino}
Regresso: {regresso}

Preço total: {total}
Método de pagamento: {metodo_pagamento}

Motorista: {motorista}
Contacto: {telefone_motorista}

{aviso_contacto}`,
      },
      en: {
        body: `Hiii {nome} 👋, I am {remetente} from EasyTransfer Ericeira, the company handling your transfer, and I want to let you know that your reservation is confirmed ✅

Transfer summary:

Date: {data_curta} | Time: {hora}
Passengers: {pessoas}
Pick-up: {recolha}
Drop-off: {destino}
Return: {regresso}

Total price: {total}
Payment method: {metodo_pagamento}

Driver name: {motorista}
Contact: {telefone_motorista}

{aviso_contacto}`,
      },
      es: {
        body: `¡Hola {nome} 👋! Soy {remetente}, de EasyTransfer Ericeira, la empresa que gestiona su traslado, y le confirmo que su reserva está confirmada ✅

Resumen del traslado:

Fecha: {data_curta} | Hora: {hora}
Pasajeros: {pessoas}
Recogida: {recolha}
Destino: {destino}
Vuelta: {regresso}

Precio total: {total}
Método de pago: {metodo_pagamento}

Conductor: {motorista}
Contacto: {telefone_motorista}

{aviso_contacto}`,
      },
      fr: {
        body: `Bonjour {nome} 👋, je suis {remetente}, d'EasyTransfer Ericeira, la société qui s'occupe de votre transfert, et je vous confirme que votre réservation est confirmée ✅

Résumé du transfert :

Date : {data_curta} | Heure : {hora}
Passagers : {pessoas}
Prise en charge : {recolha}
Destination : {destino}
Retour : {regresso}

Prix total : {total}
Moyen de paiement : {metodo_pagamento}

Chauffeur : {motorista}
Contact : {telefone_motorista}

{aviso_contacto}`,
      },
      de: {
        body: `Hallo {nome} 👋, ich bin {remetente} von EasyTransfer Ericeira, dem Unternehmen, das Ihren Transfer durchführt, und Ihre Buchung ist bestätigt ✅

Ihr Transfer:

Datum: {data_curta} | Uhrzeit: {hora}
Personen: {pessoas}
Abholung: {recolha}
Ziel: {destino}
Rückfahrt: {regresso}

Gesamtpreis: {total}
Zahlungsart: {metodo_pagamento}

Fahrer: {motorista}
Kontakt: {telefone_motorista}

{aviso_contacto}`,
      },
      nl: {
        body: `Hallo {nome} 👋, ik ben {remetente} van EasyTransfer Ericeira, het bedrijf dat uw transfer verzorgt, en uw reservering is bevestigd ✅

Uw transfer:

Datum: {data_curta} | Tijd: {hora}
Passagiers: {pessoas}
Ophalen: {recolha}
Bestemming: {destino}
Terugreis: {regresso}

Totaalprijs: {total}
Betaalmethode: {metodo_pagamento}

Chauffeur: {motorista}
Contact: {telefone_motorista}

{aviso_contacto}`,
      },
    },
  },
  {
    key: "driverIntro",
    name: "Apresentação do motorista (WhatsApp)",
    channel: "whatsapp",
    audience: "external",
    texts: {
      pt: {
        body: `Olá {nome} 👋, o meu nome é {motorista}, da EasyTransfer, e vou fazer o seu transfer.

Se precisar de alguma coisa ou tiver algum problema, é só mandar-me mensagem ou ligar-me, que eu ajudo 😊

Até {data}, às {hora}, em {recolha}.

Traz só bagagem de mão ou também malas de porão?`,
      },
      en: {
        body: `Hiii {nome} 👋, I am {motorista} from EasyTransfer and I will be your driver.

If you need anything or have any problem, just send me a message or call me and I will help 😊

See you on {data} at {hora} at {recolha}.

Do you only have hand luggage or do you have a cabin bag?`,
      },
      es: {
        body: `¡Hola {nome} 👋! Soy {motorista}, de EasyTransfer, y seré su conductor.

Si necesita algo o tiene cualquier problema, envíeme un mensaje o llámeme y le ayudo 😊

Nos vemos el {data} a las {hora} en {recolha}.

¿Lleva solo equipaje de mano o también maletas facturadas?`,
      },
      fr: {
        body: `Bonjour {nome} 👋, je suis {motorista}, d'EasyTransfer, et je serai votre chauffeur.

Si vous avez besoin de quoi que ce soit ou un souci, envoyez-moi un message ou appelez-moi, je vous aiderai 😊

À {data} à {hora}, à {recolha}.

Avez-vous seulement des bagages à main ou aussi des bagages en soute ?`,
      },
      de: {
        body: `Hallo {nome} 👋, ich bin {motorista} von EasyTransfer und werde Ihr Fahrer sein.

Wenn Sie etwas brauchen oder ein Problem haben, schreiben Sie mir einfach oder rufen Sie mich an 😊

Bis {data} um {hora} bei {recolha}.

Haben Sie nur Handgepäck oder auch Koffer?`,
      },
      nl: {
        body: `Hallo {nome} 👋, ik ben {motorista} van EasyTransfer en ik ben uw chauffeur.

Als u iets nodig heeft of een probleem heeft, stuur me gerust een bericht of bel me 😊

Tot {data} om {hora} bij {recolha}.

Heeft u alleen handbagage of ook ruimbagage?`,
      },
    },
  },
  {
    key: "driverIntroAirport",
    name: "Apresentação do motorista, recolha no aeroporto de Lisboa (WhatsApp)",
    channel: "whatsapp",
    audience: "external",
    texts: {
      pt: {
        body: `Olá {nome} 👋, o meu nome é {motorista}, da EasyTransfer, e vou fazer o seu transfer.

Se precisar de alguma coisa ou tiver algum problema, é só mandar-me mensagem ou ligar-me, que eu ajudo 😊

Até {data}, às {hora}, no Aeroporto de Lisboa.

Traz só bagagem de mão ou também malas de porão?

O ponto de encontro é: `,
      },
      en: {
        body: `Hiii {nome} 👋, I am {motorista} from EasyTransfer and I will be your driver.

If you need anything or have any problem, just send me a message or call me and I will help 😊

See you on {data} at {hora} at Lisbon Airport.

Do you only have hand luggage or do you have a cabin bag?

The meeting point is: `,
      },
      es: {
        body: `¡Hola {nome} 👋! Soy {motorista}, de EasyTransfer, y seré su conductor.

Si necesita algo o tiene cualquier problema, envíeme un mensaje o llámeme y le ayudo 😊

Nos vemos el {data} a las {hora} en el Aeropuerto de Lisboa.

¿Lleva solo equipaje de mano o también maletas facturadas?

El punto de encuentro es: `,
      },
      fr: {
        body: `Bonjour {nome} 👋, je suis {motorista}, d'EasyTransfer, et je serai votre chauffeur.

Si vous avez besoin de quoi que ce soit ou un souci, envoyez-moi un message ou appelez-moi, je vous aiderai 😊

À {data} à {hora}, à l'aéroport de Lisbonne.

Avez-vous seulement des bagages à main ou aussi des bagages en soute ?

Le point de rendez-vous est : `,
      },
      de: {
        body: `Hallo {nome} 👋, ich bin {motorista} von EasyTransfer und werde Ihr Fahrer sein.

Wenn Sie etwas brauchen oder ein Problem haben, schreiben Sie mir einfach oder rufen Sie mich an 😊

Bis {data} um {hora} am Flughafen Lissabon.

Haben Sie nur Handgepäck oder auch Koffer?

Der Treffpunkt ist: `,
      },
      nl: {
        body: `Hallo {nome} 👋, ik ben {motorista} van EasyTransfer en ik ben uw chauffeur.

Als u iets nodig heeft of een probleem heeft, stuur me gerust een bericht of bel me 😊

Tot {data} om {hora} op de luchthaven van Lissabon.

Heeft u alleen handbagage of ook ruimbagage?

Het ontmoetingspunt is: `,
      },
    },
  },
  {
    key: "driverService",
    name: "Serviço para o motorista (WhatsApp)",
    channel: "whatsapp",
    audience: "internal",
    texts: {
      pt: {
        body: `*{numero_reserva}*

{tipo_viagem}

Quando: *{data} às {hora}*

Recolha: *{recolha}*

Paragens: *{paragens}*

Destino: *{destino}*

Voo: {voo}

Pessoas: {pessoas_detalhe}

Bagagem: {bagagem}

Carro: {carro}

Cliente: {cliente}
{telefone_cliente}

Notas: {notas}

Regresso: {regresso}

Método de pagamento: {pagamento_motorista}

*Valor viagem para o motorista: … €*`,
      },
    },
  },
  {
    key: "bookingConfirmationEmail",
    name: "Confirmação da reserva (email)",
    channel: "email",
    audience: "external",
    texts: {
      pt: {
        subject: "A sua reserva {numero_reserva} está confirmada",
        body: `Olá {nome},

A sua reserva está confirmada ✅

Data: {data}
Hora: {hora}
Recolha: {recolha}
Destino: {destino}
Regresso: {regresso}
Passageiros: {pessoas}
Carro: {carro}
Total: {total} ({metodo_pagamento})

{aviso_contacto}

Com os melhores cumprimentos,`,
      },
      en: {
        subject: "Your booking {numero_reserva} is confirmed",
        body: `Hello {nome},

Your booking is confirmed ✅

Date: {data}
Time: {hora}
Pick-up: {recolha}
Drop-off: {destino}
Return: {regresso}
Passengers: {pessoas}
Car: {carro}
Total: {total} ({metodo_pagamento})

{aviso_contacto}

Kind regards,`,
      },
      es: {
        subject: "Su reserva {numero_reserva} está confirmada",
        body: `Hola {nome}:

Su reserva está confirmada ✅

Fecha: {data}
Hora: {hora}
Recogida: {recolha}
Destino: {destino}
Vuelta: {regresso}
Pasajeros: {pessoas}
Vehículo: {carro}
Total: {total} ({metodo_pagamento})

{aviso_contacto}

Un saludo,`,
      },
      fr: {
        subject: "Votre réservation {numero_reserva} est confirmée",
        body: `Bonjour {nome},

Votre réservation est confirmée ✅

Date : {data}
Heure : {hora}
Prise en charge : {recolha}
Destination : {destino}
Retour : {regresso}
Passagers : {pessoas}
Véhicule : {carro}
Total : {total} ({metodo_pagamento})

{aviso_contacto}

Bien cordialement,`,
      },
      de: {
        subject: "Ihre Buchung {numero_reserva} ist bestätigt",
        body: `Hallo {nome},

Ihre Buchung ist bestätigt ✅

Datum: {data}
Uhrzeit: {hora}
Abholung: {recolha}
Ziel: {destino}
Rückfahrt: {regresso}
Personen: {pessoas}
Fahrzeug: {carro}
Gesamt: {total} ({metodo_pagamento})

{aviso_contacto}

Mit freundlichen Grüßen`,
      },
      nl: {
        subject: "Uw reservering {numero_reserva} is bevestigd",
        body: `Hallo {nome},

Uw reservering is bevestigd ✅

Datum: {data}
Tijd: {hora}
Ophalen: {recolha}
Bestemming: {destino}
Terugreis: {regresso}
Passagiers: {pessoas}
Auto: {carro}
Totaal: {total} ({metodo_pagamento})

{aviso_contacto}

Met vriendelijke groet,`,
      },
    },
  },
  {
    key: "pickupReminder",
    name: "Lembrete na véspera (WhatsApp)",
    channel: "whatsapp",
    audience: "external",
    texts: {
      pt: { body: `Olá {nome} 👋, lembramos o seu transfer de amanhã, {data}, às {hora}, em {recolha}.\n\nMotorista: {motorista} ({telefone_motorista})\n\nQualquer dúvida, estamos por aqui 😊` },
      en: { body: `Hi {nome} 👋, a reminder of your transfer tomorrow, {data}, at {hora}, from {recolha}.\n\nDriver: {motorista} ({telefone_motorista})\n\nAny questions, we're here 😊` },
      es: { body: `Hola {nome} 👋, le recordamos su traslado de mañana, {data}, a las {hora}, en {recolha}.\n\nConductor: {motorista} ({telefone_motorista})\n\nPara cualquier duda, aquí estamos 😊` },
      fr: { body: `Bonjour {nome} 👋, petit rappel de votre transfert demain, {data}, à {hora}, à {recolha}.\n\nChauffeur : {motorista} ({telefone_motorista})\n\nPour toute question, nous sommes là 😊` },
      de: { body: `Hallo {nome} 👋, eine Erinnerung an Ihren Transfer morgen, {data}, um {hora}, ab {recolha}.\n\nFahrer: {motorista} ({telefone_motorista})\n\nBei Fragen sind wir für Sie da 😊` },
      nl: { body: `Hallo {nome} 👋, een herinnering aan uw transfer morgen, {data}, om {hora}, vanaf {recolha}.\n\nChauffeur: {motorista} ({telefone_motorista})\n\nVragen? Wij zijn er voor u 😊` },
    },
  },
  {
    key: "driverReminder",
    name: "Lembrete ao motorista na véspera (WhatsApp)",
    channel: "whatsapp",
    audience: "internal",
    texts: {
      pt: { body: `Lembrete: amanhã tens o serviço *{numero_reserva}*.\n\nQuando: *{data} às {hora}*\n\nRecolha: *{recolha}*\n\nDestino: *{destino}*\n\nCliente: {cliente}\n{telefone_cliente}` },
    },
  },
  {
    key: "reviewRequest",
    name: "Pedido de avaliação (WhatsApp)",
    channel: "whatsapp",
    audience: "external",
    texts: {
      pt: { body: `Olá {nome} 👋, esperamos que tenha gostado da viagem connosco! Se tiver um minuto, a sua avaliação ajuda-nos muito: {link_avaliacao}\n\nObrigado 😊` },
      en: { body: `Hi {nome} 👋, we hope you enjoyed travelling with us! If you have a minute, your review helps us a lot: {link_avaliacao}\n\nThank you 😊` },
      es: { body: `Hola {nome} 👋, ¡esperamos que haya disfrutado del viaje con nosotros! Si tiene un minuto, su opinión nos ayuda mucho: {link_avaliacao}\n\nGracias 😊` },
      fr: { body: `Bonjour {nome} 👋, nous espérons que vous avez apprécié le trajet avec nous ! Si vous avez une minute, votre avis nous aide beaucoup : {link_avaliacao}\n\nMerci 😊` },
      de: { body: `Hallo {nome} 👋, wir hoffen, die Fahrt mit uns hat Ihnen gefallen! Wenn Sie eine Minute haben, hilft uns Ihre Bewertung sehr: {link_avaliacao}\n\nVielen Dank 😊` },
      nl: { body: `Hallo {nome} 👋, we hopen dat u van de rit met ons heeft genoten! Als u een minuutje heeft, helpt uw beoordeling ons enorm: {link_avaliacao}\n\nBedankt 😊` },
    },
  },
  {
    key: "bookingCancelled",
    name: "Reserva cancelada (email)",
    channel: "email",
    audience: "external",
    texts: {
      pt: { subject: "A sua reserva {numero_reserva} foi cancelada", body: `Olá {nome},\n\nA sua reserva {numero_reserva} de {data} foi cancelada.\n\nSe não pediu este cancelamento ou se precisar de alguma coisa, responda a este email.\n\nCom os melhores cumprimentos,` },
      en: { subject: "Your booking {numero_reserva} was cancelled", body: `Hello {nome},\n\nYour booking {numero_reserva} for {data} has been cancelled.\n\nIf you did not ask for this, or if you need anything, just reply to this email.\n\nKind regards,` },
      es: { subject: "Su reserva {numero_reserva} ha sido cancelada", body: `Hola {nome}:\n\nSu reserva {numero_reserva} del {data} ha sido cancelada.\n\nSi no solicitó esta cancelación o necesita algo, responda a este correo.\n\nUn saludo,` },
      fr: { subject: "Votre réservation {numero_reserva} a été annulée", body: `Bonjour {nome},\n\nVotre réservation {numero_reserva} du {data} a été annulée.\n\nSi vous n'avez pas demandé cette annulation ou si vous avez besoin de quoi que ce soit, répondez à cet e-mail.\n\nBien cordialement,` },
      de: { subject: "Ihre Buchung {numero_reserva} wurde storniert", body: `Hallo {nome},\n\nIhre Buchung {numero_reserva} für {data} wurde storniert.\n\nWenn Sie das nicht veranlasst haben oder etwas brauchen, antworten Sie einfach auf diese E-Mail.\n\nMit freundlichen Grüßen` },
      nl: { subject: "Uw reservering {numero_reserva} is geannuleerd", body: `Hallo {nome},\n\nUw reservering {numero_reserva} voor {data} is geannuleerd.\n\nHeeft u hier niet om gevraagd of heeft u iets nodig, beantwoord dan deze e-mail.\n\nMet vriendelijke groet,` },
    },
  },
  {
    key: "checkoutAbandoned",
    name: "Pagamento não concluído (email)",
    channel: "email",
    audience: "external",
    texts: {
      pt: { subject: "O pagamento da sua reserva não foi concluído", body: `Olá {nome},\n\nO pagamento da reserva de {data} ({recolha} → {destino}) não chegou a ser concluído, por isso a reserva ainda não está feita.\n\nSe quiser ajuda para terminar, responda a este email.\n\nCom os melhores cumprimentos,` },
      en: { subject: "Your booking payment was not completed", body: `Hello {nome},\n\nThe payment for your booking on {data} ({recolha} → {destino}) was not completed, so the booking is not made yet.\n\nIf you would like help to finish it, just reply to this email.\n\nKind regards,` },
      es: { subject: "El pago de su reserva no se completó", body: `Hola {nome}:\n\nEl pago de su reserva del {data} ({recolha} → {destino}) no se completó, así que la reserva aún no está hecha.\n\nSi quiere ayuda para terminarla, responda a este correo.\n\nUn saludo,` },
      fr: { subject: "Le paiement de votre réservation n'a pas abouti", body: `Bonjour {nome},\n\nLe paiement de votre réservation du {data} ({recolha} → {destino}) n'a pas abouti : la réservation n'est donc pas encore faite.\n\nSi vous souhaitez de l'aide pour la terminer, répondez à cet e-mail.\n\nBien cordialement,` },
      de: { subject: "Die Zahlung Ihrer Buchung wurde nicht abgeschlossen", body: `Hallo {nome},\n\nDie Zahlung für Ihre Buchung am {data} ({recolha} → {destino}) wurde nicht abgeschlossen, die Buchung ist also noch nicht erfolgt.\n\nWenn Sie Hilfe beim Abschließen möchten, antworten Sie einfach auf diese E-Mail.\n\nMit freundlichen Grüßen` },
      nl: { subject: "De betaling van uw reservering is niet voltooid", body: `Hallo {nome},\n\nDe betaling voor uw reservering op {data} ({recolha} → {destino}) is niet voltooid, dus de reservering is nog niet gemaakt.\n\nWilt u hulp om deze af te ronden, beantwoord dan deze e-mail.\n\nMet vriendelijke groet,` },
    },
  },
  {
    key: "partnerBookingNotice",
    name: "Aviso ao hotel de uma reserva (email)",
    channel: "email",
    audience: "internal",
    texts: {
      pt: { subject: "Nova reserva pela vossa página: {numero_reserva}", body: `Olá,\n\nEntrou uma reserva pela página {parceiro}:\n\nCliente: {cliente}\nData: {data}, {hora}\nRecolha: {recolha}\nDestino: {destino}\nPessoas: {pessoas}\n\nObrigado pela parceria,` },
    },
  },
  {
    key: "requestReceived",
    name: "Pedido recebido (email)",
    channel: "email",
    audience: "external",
    texts: {
      pt: { subject: "Recebemos o seu pedido", body: `Olá {nome},\n\nObrigado pelo seu pedido. Já o recebemos e vamos responder-lhe com a maior brevidade possível.\n\nCom os melhores cumprimentos,` },
      en: { subject: "We received your request", body: `Hello {nome},\n\nThank you for your request. We have received it and will get back to you as soon as possible.\n\nKind regards,` },
      es: { subject: "Hemos recibido su solicitud", body: `Hola {nome}:\n\nGracias por su solicitud. La hemos recibido y le responderemos lo antes posible.\n\nUn saludo,` },
      fr: { subject: "Nous avons bien reçu votre demande", body: `Bonjour {nome},\n\nMerci pour votre demande. Nous l'avons bien reçue et vous répondrons dans les plus brefs délais.\n\nBien cordialement,` },
      de: { subject: "Wir haben Ihre Anfrage erhalten", body: `Hallo {nome},\n\nvielen Dank für Ihre Anfrage. Wir haben sie erhalten und melden uns so bald wie möglich.\n\nMit freundlichen Grüßen` },
      nl: { subject: "We hebben uw aanvraag ontvangen", body: `Hallo {nome},\n\nBedankt voor uw aanvraag. We hebben deze ontvangen en nemen zo snel mogelijk contact met u op.\n\nMet vriendelijke groet,` },
    },
  },
  {
    key: "partnerLeadReceived",
    name: "Lead de parceiro recebida (email)",
    channel: "email",
    audience: "external",
    texts: {
      pt: { subject: "Obrigado pelo interesse numa parceria", body: `Olá {nome},\n\nObrigado pelo interesse em trabalhar connosco com {empresa}. Recebemos o seu contacto e alguém da equipa vai falar consigo em breve.\n\nCom os melhores cumprimentos,` },
      en: { subject: "Thank you for your interest in a partnership", body: `Hello {nome},\n\nThank you for your interest in working with us with {empresa}. We have your details and someone from the team will be in touch soon.\n\nKind regards,` },
    },
  },
  {
    key: "applicationReceived",
    name: "Candidatura recebida (email)",
    channel: "email",
    audience: "external",
    texts: {
      pt: { subject: "Recebemos a sua candidatura", body: `Olá {nome},\n\nObrigado pela sua candidatura. Vamos analisá-la e entramos em contacto consigo assim que possível.\n\nCom os melhores cumprimentos,` },
      en: { subject: "We received your application", body: `Hello {nome},\n\nThank you for your application. We will review it and get back to you as soon as we can.\n\nKind regards,` },
    },
  },
  {
    key: "applicationApproved",
    name: "Candidatura aprovada (email)",
    channel: "email",
    audience: "external",
    texts: {
      pt: { subject: "A sua candidatura foi aprovada", body: `Olá {nome},\n\nTemos o gosto de lhe dizer que a sua candidatura foi aprovada 🎉 Vamos entrar em contacto para combinar os próximos passos.\n\nCom os melhores cumprimentos,` },
      en: { subject: "Your application was approved", body: `Hello {nome},\n\nWe are happy to let you know that your application was approved 🎉 We will be in touch to arrange the next steps.\n\nKind regards,` },
    },
  },
];

export const SEED_AUTOMATIONS: SeedAutomation[] = [
  { seedKey: "confirmation", name: "Confirmação da reserva ao cliente", event: "booking.paid", recipient: "client", channel: "whatsapp", template: "confirmation", timing: now, filters: {}, respectQuietHours: true },
  { seedKey: "confirmationEmail", name: "Confirmação da reserva por email", event: "booking.paid", recipient: "client", channel: "email", template: "bookingConfirmationEmail", timing: now, filters: {}, respectQuietHours: false },
  { seedKey: "partnerNotice", name: "Aviso ao hotel de uma reserva pela página dele", event: "booking.paid", recipient: "partner", channel: "email", template: "partnerBookingNotice", timing: now, filters: { source: "partner" }, respectQuietHours: false },
  { seedKey: "driverService", name: "Serviço ao motorista quando é atribuído", event: "booking.driverAssigned", recipient: "driver", channel: "whatsapp", template: "driverService", timing: now, filters: {}, respectQuietHours: false },
  { seedKey: "driverIntro", name: "Apresentação do motorista ao cliente", event: "booking.driverAssigned", recipient: "passenger", channel: "whatsapp", template: "driverIntro", timing: now, filters: { pickupAirport: "no" }, respectQuietHours: true },
  { seedKey: "driverIntroAirport", name: "Apresentação do motorista (aeroporto de Lisboa)", event: "booking.driverAssigned", recipient: "passenger", channel: "whatsapp", template: "driverIntroAirport", timing: now, filters: { pickupAirport: "yes" }, respectQuietHours: true },
  { seedKey: "pickupReminder", name: "Lembrete ao cliente na véspera", event: "booking.pickup", recipient: "passenger", channel: "whatsapp", template: "pickupReminder", timing: { amount: 1, unit: "days", direction: "before", at: "18:00" }, filters: { legs: "all" }, respectQuietHours: true },
  { seedKey: "driverReminder", name: "Lembrete ao motorista na véspera", event: "booking.pickup", recipient: "driver", channel: "whatsapp", template: "driverReminder", timing: { amount: 1, unit: "days", direction: "before", at: "19:00" }, filters: { legs: "all" }, respectQuietHours: false },
  { seedKey: "reviewRequest", name: "Pedido de avaliação depois da viagem", event: "booking.pickup", recipient: "client", channel: "whatsapp", template: "reviewRequest", timing: { amount: 1, unit: "days", direction: "after", at: "11:00" }, filters: { legs: "last" }, respectQuietHours: true },
  { seedKey: "bookingCancelled", name: "Reserva cancelada", event: "booking.cancelled", recipient: "client", channel: "email", template: "bookingCancelled", timing: now, filters: {}, respectQuietHours: false },
  { seedKey: "checkoutAbandoned", name: "Pagamento falhado (1 hora depois)", event: "checkout.abandoned", recipient: "client", channel: "email", template: "checkoutAbandoned", timing: { amount: 1, unit: "hours", direction: "after" }, filters: {}, respectQuietHours: false },
  { seedKey: "requestReceived", name: "Pedido de orçamento recebido", event: "request.received", recipient: "client", channel: "email", template: "requestReceived", timing: now, filters: {}, respectQuietHours: false },
  { seedKey: "partnerLeadReceived", name: "Lead da página Hotéis recebida", event: "partnerLead.received", recipient: "client", channel: "email", template: "partnerLeadReceived", timing: now, filters: {}, respectQuietHours: false },
  { seedKey: "applicationReceived", name: "Candidatura recebida", event: "application.received", recipient: "client", channel: "email", template: "applicationReceived", timing: now, filters: { applicationKind: "any" }, respectQuietHours: false },
  { seedKey: "applicationApproved", name: "Candidatura aprovada", event: "application.approved", recipient: "client", channel: "email", template: "applicationApproved", timing: now, filters: { applicationKind: "any" }, respectQuietHours: false },
];

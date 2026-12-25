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
      pt: { subject: "Nova reserva pela vossa página: {numero_reserva}", body: `Olá,\n\nEntrou uma reserva pela página {parceiro}:\n\nCliente: {cliente}\nData: {data}, {hora}\nRecolha: {recolha}\nDestino: {destino}\nPessoas: {pessoas}\nA vossa comissão: {comissao}\n\nObrigado pela parceria,` },
    },
  },
  {
    key: "portalPayLinkEmail",
    name: "Link de pagamento ao hóspede (email)",
    channel: "email",
    audience: "external",
    texts: {
      pt: { subject: "{parceiro} reservou o seu transfer: falta só pagar", body: `Olá {nome},\n\n{parceiro} reservou o seu transfer privado com a EasyTransfer:\n\n{data}, {hora}\n{recolha} → {destino}\nCarro: {carro}\nTotal: {total}\n\nPara confirmar, pague aqui com cartão:\n{link_pagamento}\n\nSe tiver alguma dúvida, responda a este email.\n\nCom os melhores cumprimentos,\n{remetente}` },
      en: { subject: "{parceiro} booked your transfer: just the payment left", body: `Hello {nome},\n\n{parceiro} has booked your private transfer with EasyTransfer:\n\n{data}, {hora}\n{recolha} → {destino}\nCar: {carro}\nTotal: {total}\n\nTo confirm it, pay here by card:\n{link_pagamento}\n\nIf you have any questions, just reply to this email.\n\nKind regards,\n{remetente}` },
      es: { subject: "{parceiro} ha reservado su traslado: solo falta pagar", body: `Hola {nome}:\n\n{parceiro} ha reservado su traslado privado con EasyTransfer:\n\n{data}, {hora}\n{recolha} → {destino}\nCoche: {carro}\nTotal: {total}\n\nPara confirmarlo, pague aquí con tarjeta:\n{link_pagamento}\n\nSi tiene alguna duda, responda a este correo.\n\nUn saludo,\n{remetente}` },
      fr: { subject: "{parceiro} a réservé votre transfert : il ne reste que le paiement", body: `Bonjour {nome},\n\n{parceiro} a réservé votre transfert privé avec EasyTransfer :\n\n{data}, {hora}\n{recolha} → {destino}\nVoiture : {carro}\nTotal : {total}\n\nPour le confirmer, payez ici par carte :\n{link_pagamento}\n\nPour toute question, répondez à cet e-mail.\n\nBien cordialement,\n{remetente}` },
      de: { subject: "{parceiro} hat Ihren Transfer gebucht: nur noch bezahlen", body: `Hallo {nome},\n\n{parceiro} hat Ihren privaten Transfer bei EasyTransfer gebucht:\n\n{data}, {hora}\n{recolha} → {destino}\nAuto: {carro}\nGesamt: {total}\n\nZur Bestätigung bezahlen Sie hier per Karte:\n{link_pagamento}\n\nBei Fragen antworten Sie einfach auf diese E-Mail.\n\nMit freundlichen Grüßen\n{remetente}` },
      nl: { subject: "{parceiro} heeft uw transfer geboekt: alleen nog betalen", body: `Hallo {nome},\n\n{parceiro} heeft uw privétransfer bij EasyTransfer geboekt:\n\n{data}, {hora}\n{recolha} → {destino}\nAuto: {carro}\nTotaal: {total}\n\nBetaal hier met uw kaart om te bevestigen:\n{link_pagamento}\n\nVragen? Beantwoord gewoon deze e-mail.\n\nMet vriendelijke groet,\n{remetente}` },
    },
  },
  {
    key: "portalPayLinkWhatsapp",
    name: "Link de pagamento ao hóspede (WhatsApp)",
    channel: "whatsapp",
    audience: "external",
    texts: {
      pt: { body: `Olá {nome} 👋 {parceiro} reservou o seu transfer privado com a EasyTransfer para {data}, {hora} ({recolha} → {destino}).\n\nPara confirmar, pague aqui: {link_pagamento}` },
      en: { body: `Hi {nome} 👋 {parceiro} has booked your private transfer with EasyTransfer for {data}, {hora} ({recolha} → {destino}).\n\nTo confirm it, pay here: {link_pagamento}` },
      es: { body: `Hola {nome} 👋 {parceiro} ha reservado su traslado privado con EasyTransfer para el {data}, {hora} ({recolha} → {destino}).\n\nPara confirmarlo, pague aquí: {link_pagamento}` },
      fr: { body: `Bonjour {nome} 👋 {parceiro} a réservé votre transfert privé avec EasyTransfer pour le {data}, {hora} ({recolha} → {destino}).\n\nPour le confirmer, payez ici : {link_pagamento}` },
      de: { body: `Hallo {nome} 👋 {parceiro} hat Ihren privaten Transfer bei EasyTransfer für {data}, {hora} gebucht ({recolha} → {destino}).\n\nZur Bestätigung hier bezahlen: {link_pagamento}` },
      nl: { body: `Hallo {nome} 👋 {parceiro} heeft uw privétransfer bij EasyTransfer geboekt voor {data}, {hora} ({recolha} → {destino}).\n\nBetaal hier om te bevestigen: {link_pagamento}` },
    },
  },
  {
    key: "portalPayReminderEmail",
    name: "Lembrete de pagamento ao hóspede (email)",
    channel: "email",
    audience: "external",
    texts: {
      pt: { subject: "O seu transfer de amanhã ainda não está pago", body: `Olá {nome},\n\nO transfer que {parceiro} reservou para si ({data}, {hora}, {recolha} → {destino}) ainda não está pago, por isso ainda não está confirmado.\n\nPague aqui com cartão, leva um minuto:\n{link_pagamento}\n\nCom os melhores cumprimentos,\n{remetente}` },
      en: { subject: "Your transfer tomorrow is not paid yet", body: `Hello {nome},\n\nThe transfer {parceiro} booked for you ({data}, {hora}, {recolha} → {destino}) is not paid yet, so it is not confirmed.\n\nPay here by card, it takes a minute:\n{link_pagamento}\n\nKind regards,\n{remetente}` },
      es: { subject: "Su traslado de mañana aún no está pagado", body: `Hola {nome}:\n\nEl traslado que {parceiro} reservó para usted ({data}, {hora}, {recolha} → {destino}) aún no está pagado, así que no está confirmado.\n\nPague aquí con tarjeta, es un minuto:\n{link_pagamento}\n\nUn saludo,\n{remetente}` },
      fr: { subject: "Votre transfert de demain n'est pas encore payé", body: `Bonjour {nome},\n\nLe transfert que {parceiro} a réservé pour vous ({data}, {hora}, {recolha} → {destino}) n'est pas encore payé : il n'est donc pas confirmé.\n\nPayez ici par carte, cela prend une minute :\n{link_pagamento}\n\nBien cordialement,\n{remetente}` },
      de: { subject: "Ihr Transfer morgen ist noch nicht bezahlt", body: `Hallo {nome},\n\nDer Transfer, den {parceiro} für Sie gebucht hat ({data}, {hora}, {recolha} → {destino}), ist noch nicht bezahlt und daher nicht bestätigt.\n\nHier per Karte bezahlen, es dauert nur eine Minute:\n{link_pagamento}\n\nMit freundlichen Grüßen\n{remetente}` },
      nl: { subject: "Uw transfer van morgen is nog niet betaald", body: `Hallo {nome},\n\nDe transfer die {parceiro} voor u heeft geboekt ({data}, {hora}, {recolha} → {destino}) is nog niet betaald en dus niet bevestigd.\n\nBetaal hier met uw kaart, het duurt een minuut:\n{link_pagamento}\n\nMet vriendelijke groet,\n{remetente}` },
    },
  },
  {
    key: "partnerUnpaidNotice",
    name: "Aviso ao parceiro: o hóspede ainda não pagou (email)",
    channel: "email",
    audience: "internal",
    texts: {
      pt: { subject: "{cliente} ainda não pagou o transfer de {data}", body: `Olá {nome},\n\nA reserva {numero_reserva} que fez no portal para {cliente} ({data}, {hora}, {recolha} → {destino}) ainda não está paga, por isso ainda não está confirmada.\n\nPode lembrar o hóspede na receção ou reenviar-lhe o link:\n{link_pagamento}\n\nObrigado,\n{remetente}` },
    },
  },
  {
    key: "partnerPayoutPaid",
    name: "Comissão paga ao parceiro (email)",
    channel: "email",
    audience: "internal",
    texts: {
      pt: { subject: "Pagámos a vossa comissão: {valor}", body: `Olá {nome},\n\nTransferimos {valor} para a conta de {empresa}: a comissão das viagens até {periodo}.\nReferência: {referencia}\n\nO extrato está no portal, em Comissões.\n\nObrigado pela parceria,\n{remetente}` },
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
  /* Tours, events and experiences (the tour checkout): what they are, not
     a pickup and a destination. */
  {
    key: "tourConfirmation",
    name: "Confirmação de tour, evento ou experiência (WhatsApp)",
    channel: "whatsapp",
    audience: "external",
    texts: {
      pt: { body: "Olá {nome} 👋, a sua reserva de *{produto}* está confirmada ✅\n\nDia: {data}\nHora: {hora}\nPessoas: {pessoas}\nPonto de encontro: {ponto_encontro}\nExtras: {extras}\n\nTotal: {total}\n\nNa véspera mandamos-lhe um lembrete. Qualquer dúvida, estamos por aqui 😊\n{remetente}, EasyTransfer" },
      en: { body: "Hi {nome} 👋, your booking for *{produto}* is confirmed ✅\n\nDate: {data}\nTime: {hora}\nPeople: {pessoas}\nMeeting point: {ponto_encontro}\nExtras: {extras}\n\nTotal: {total}\n\nWe'll send you a reminder the day before. Any questions, we're here 😊\n{remetente}, EasyTransfer" },
      es: { body: "Hola {nome} 👋, su reserva de *{produto}* está confirmada ✅\n\nDía: {data}\nHora: {hora}\nPersonas: {pessoas}\nPunto de encuentro: {ponto_encontro}\nExtras: {extras}\n\nTotal: {total}\n\nLe enviaremos un recordatorio la víspera. Para cualquier duda, aquí estamos 😊\n{remetente}, EasyTransfer" },
      fr: { body: "Bonjour {nome} 👋, votre réservation pour *{produto}* est confirmée ✅\n\nDate : {data}\nHeure : {hora}\nPersonnes : {pessoas}\nPoint de rendez-vous : {ponto_encontro}\nExtras : {extras}\n\nTotal : {total}\n\nNous vous enverrons un rappel la veille. Pour toute question, nous sommes là 😊\n{remetente}, EasyTransfer" },
      de: { body: "Hallo {nome} 👋, Ihre Buchung für *{produto}* ist bestätigt ✅\n\nDatum: {data}\nUhrzeit: {hora}\nPersonen: {pessoas}\nTreffpunkt: {ponto_encontro}\nExtras: {extras}\n\nGesamt: {total}\n\nAm Vortag schicken wir Ihnen eine Erinnerung. Bei Fragen sind wir für Sie da 😊\n{remetente}, EasyTransfer" },
      nl: { body: "Hallo {nome} 👋, uw reservering voor *{produto}* is bevestigd ✅\n\nDatum: {data}\nTijd: {hora}\nPersonen: {pessoas}\nOntmoetingspunt: {ponto_encontro}\nExtra's: {extras}\n\nTotaal: {total}\n\nDe dag ervoor sturen we u een herinnering. Vragen? Wij zijn er voor u 😊\n{remetente}, EasyTransfer" },
    },
  },
  {
    key: "tourConfirmationEmail",
    name: "Confirmação de tour, evento ou experiência (email)",
    channel: "email",
    audience: "external",
    texts: {
      pt: { subject: "Reserva confirmada: {produto}", body: "Olá {nome} 👋, a sua reserva de {produto} está confirmada ✅\n\nDia: {data}\nHora: {hora}\nPessoas: {pessoas}\nPonto de encontro: {ponto_encontro}\nExtras: {extras}\n\nTotal: {total}\n\nNa véspera mandamos-lhe um lembrete. Qualquer dúvida, estamos por aqui 😊\n{remetente}, EasyTransfer" },
      en: { subject: "Booking confirmed: {produto}", body: "Hi {nome} 👋, your booking for {produto} is confirmed ✅\n\nDate: {data}\nTime: {hora}\nPeople: {pessoas}\nMeeting point: {ponto_encontro}\nExtras: {extras}\n\nTotal: {total}\n\nWe'll send you a reminder the day before. Any questions, we're here 😊\n{remetente}, EasyTransfer" },
      es: { subject: "Reserva confirmada: {produto}", body: "Hola {nome} 👋, su reserva de {produto} está confirmada ✅\n\nDía: {data}\nHora: {hora}\nPersonas: {pessoas}\nPunto de encuentro: {ponto_encontro}\nExtras: {extras}\n\nTotal: {total}\n\nLe enviaremos un recordatorio la víspera. Para cualquier duda, aquí estamos 😊\n{remetente}, EasyTransfer" },
      fr: { subject: "Réservation confirmée : {produto}", body: "Bonjour {nome} 👋, votre réservation pour {produto} est confirmée ✅\n\nDate : {data}\nHeure : {hora}\nPersonnes : {pessoas}\nPoint de rendez-vous : {ponto_encontro}\nExtras : {extras}\n\nTotal : {total}\n\nNous vous enverrons un rappel la veille. Pour toute question, nous sommes là 😊\n{remetente}, EasyTransfer" },
      de: { subject: "Buchung bestätigt: {produto}", body: "Hallo {nome} 👋, Ihre Buchung für {produto} ist bestätigt ✅\n\nDatum: {data}\nUhrzeit: {hora}\nPersonen: {pessoas}\nTreffpunkt: {ponto_encontro}\nExtras: {extras}\n\nGesamt: {total}\n\nAm Vortag schicken wir Ihnen eine Erinnerung. Bei Fragen sind wir für Sie da 😊\n{remetente}, EasyTransfer" },
      nl: { subject: "Reservering bevestigd: {produto}", body: "Hallo {nome} 👋, uw reservering voor {produto} is bevestigd ✅\n\nDatum: {data}\nTijd: {hora}\nPersonen: {pessoas}\nOntmoetingspunt: {ponto_encontro}\nExtra's: {extras}\n\nTotaal: {total}\n\nDe dag ervoor sturen we u een herinnering. Vragen? Wij zijn er voor u 😊\n{remetente}, EasyTransfer" },
    },
  },
  {
    key: "tourReminder",
    name: "Lembrete de tour ou evento na véspera (WhatsApp)",
    channel: "whatsapp",
    audience: "external",
    texts: {
      pt: { body: "Olá {nome} 👋, lembramos que amanhã, {data}, às {hora}, é o seu {servico}: *{produto}*.\n\nPonto de encontro: {ponto_encontro}\n\nQualquer dúvida, estamos por aqui 😊" },
      en: { body: "Hi {nome} 👋, a reminder that tomorrow, {data}, at {hora}, is your {servico}: *{produto}*.\n\nMeeting point: {ponto_encontro}\n\nAny questions, we're here 😊" },
      es: { body: "Hola {nome} 👋, le recordamos que mañana, {data}, a las {hora}, es su {servico}: *{produto}*.\n\nPunto de encuentro: {ponto_encontro}\n\nPara cualquier duda, aquí estamos 😊" },
      fr: { body: "Bonjour {nome} 👋, petit rappel : demain, {data}, à {hora}, c'est votre {servico} : *{produto}*.\n\nPoint de rendez-vous : {ponto_encontro}\n\nPour toute question, nous sommes là 😊" },
      de: { body: "Hallo {nome} 👋, eine Erinnerung: Morgen, {data}, um {hora}, ist Ihre {servico}: *{produto}*.\n\nTreffpunkt: {ponto_encontro}\n\nBei Fragen sind wir für Sie da 😊" },
      nl: { body: "Hallo {nome} 👋, een herinnering: morgen, {data}, om {hora}, is uw {servico}: *{produto}*.\n\nOntmoetingspunt: {ponto_encontro}\n\nVragen? Wij zijn er voor u 😊" },
    },
  },
  {
    key: "tourReview",
    name: "Pedido de avaliação depois do tour ou evento (WhatsApp)",
    channel: "whatsapp",
    audience: "external",
    texts: {
      pt: { body: "Olá {nome} 👋, esperamos que tenha gostado de *{produto}*! Se tiver um minuto, a sua avaliação ajuda-nos muito: {link_avaliacao}\n\nObrigado 😊" },
      en: { body: "Hi {nome} 👋, we hope you enjoyed *{produto}*! If you have a minute, your review helps us a lot: {link_avaliacao}\n\nThank you 😊" },
      es: { body: "Hola {nome} 👋, ¡esperamos que haya disfrutado de *{produto}*! Si tiene un minuto, su opinión nos ayuda mucho: {link_avaliacao}\n\nGracias 😊" },
      fr: { body: "Bonjour {nome} 👋, nous espérons que vous avez apprécié *{produto}* ! Si vous avez une minute, votre avis nous aide beaucoup : {link_avaliacao}\n\nMerci 😊" },
      de: { body: "Hallo {nome} 👋, wir hoffen, *{produto}* hat Ihnen gefallen! Wenn Sie eine Minute haben, hilft uns Ihre Bewertung sehr: {link_avaliacao}\n\nVielen Dank 😊" },
      nl: { body: "Hallo {nome} 👋, we hopen dat u genoten heeft van *{produto}*! Als u een minuutje heeft, helpt uw beoordeling ons enorm: {link_avaliacao}\n\nBedankt 😊" },
    },
  },
  {
    key: "applicationRejected",
    name: "Candidatura recusada (email)",
    channel: "email",
    audience: "external",
    texts: {
      pt: { subject: "A sua candidatura", body: "Olá {nome},\n\nObrigado pelo interesse em trabalhar connosco. Analisámos a sua candidatura e, de momento, não vamos avançar.\n\nGuardamos o seu contacto e voltamos a falar se surgir uma oportunidade que se ajuste.\n\nCom os melhores cumprimentos," },
      en: { subject: "Your application", body: "Hello {nome},\n\nThank you for your interest in working with us. We have reviewed your application and will not be moving forward at this time.\n\nWe will keep your details and get in touch if a suitable opportunity comes up.\n\nKind regards," },
    },
  },
  /* The quotes funnel (Operação → Orçamentos): the follow-up while the
     client hasn't answered, and the thanks when they accept. */
  {
    key: "quoteFollowUp",
    name: "Seguimento do orçamento (email)",
    channel: "email",
    audience: "external",
    texts: {
      pt: { subject: "O seu orçamento: {formulario}", body: "Olá {nome},\n\nEnviámos-lhe há uns dias o orçamento que nos pediu. Conseguiu ver? Se tiver alguma dúvida ou quiser ajustar alguma coisa, basta responder a este email.\n\nCom os melhores cumprimentos,\n{remetente}" },
      en: { subject: "Your quote: {formulario}", body: "Hello {nome},\n\nA few days ago we sent you the quote you asked for. Have you had a chance to look at it? If you have any questions or would like to change anything, just reply to this email.\n\nKind regards,\n{remetente}" },
    },
  },
  {
    key: "quoteAccepted",
    name: "Orçamento aceite (email)",
    channel: "email",
    audience: "external",
    texts: {
      pt: { subject: "Obrigado pela confirmação", body: "Olá {nome},\n\nObrigado por confirmar! Está tudo registado e vamos tratar de cada detalhe. Antes do dia entramos em contacto consigo para acertar o que faltar.\n\nCom os melhores cumprimentos,\n{remetente}" },
      en: { subject: "Thank you for confirming", body: "Hello {nome},\n\nThank you for confirming! Everything is booked in and we will take care of every detail. Before the day we will be in touch to sort out anything left.\n\nKind regards,\n{remetente}" },
    },
  },
  /* The trip itself, step by step, from the drivers' app. */
  {
    key: "tripEnRoute",
    name: "Motorista a caminho (WhatsApp)",
    channel: "whatsapp",
    audience: "external",
    texts: {
      pt: { body: `Olá {nome} 👋 O seu motorista, {motorista}, já vai a caminho.\n\nRecolha: {recolha}, {hora}\nViatura: {viatura}\n\nVeja o carro no mapa em direto: {link_viagem}` },
      en: { body: `Hi {nome} 👋 Your driver, {motorista}, is on the way.\n\nPickup: {recolha}, {hora}\nCar: {viatura}\n\nFollow the car live on the map: {link_viagem}` },
      es: { body: `Hola {nome} 👋 Su conductor, {motorista}, ya está en camino.\n\nRecogida: {recolha}, {hora}\nVehículo: {viatura}\n\nSiga el coche en directo en el mapa: {link_viagem}` },
      fr: { body: `Bonjour {nome} 👋 Votre chauffeur, {motorista}, est en route.\n\nPrise en charge : {recolha}, {hora}\nVéhicule : {viatura}\n\nSuivez la voiture en direct sur la carte : {link_viagem}` },
      de: { body: `Hallo {nome} 👋 Ihr Fahrer, {motorista}, ist unterwegs.\n\nAbholung: {recolha}, {hora}\nFahrzeug: {viatura}\n\nVerfolgen Sie das Auto live auf der Karte: {link_viagem}` },
      nl: { body: `Hallo {nome} 👋 Uw chauffeur, {motorista}, is onderweg.\n\nOphalen: {recolha}, {hora}\nAuto: {viatura}\n\nVolg de auto live op de kaart: {link_viagem}` },
    },
  },
  {
    key: "tripArriving",
    name: "Motorista quase a chegar (WhatsApp)",
    channel: "whatsapp",
    audience: "external",
    texts: {
      pt: { body: `{motorista} chega dentro de {chegada} a {recolha}. Viatura: {viatura}\n\nMapa em direto: {link_viagem}` },
      en: { body: `{motorista} will be at {recolha} in {chegada}. Car: {viatura}\n\nLive map: {link_viagem}` },
      es: { body: `{motorista} llegará a {recolha} en {chegada}. Vehículo: {viatura}\n\nMapa en directo: {link_viagem}` },
      fr: { body: `{motorista} arrive dans {chegada} à {recolha}. Véhicule : {viatura}\n\nCarte en direct : {link_viagem}` },
      de: { body: `{motorista} ist in {chegada} bei {recolha}. Fahrzeug: {viatura}\n\nLive-Karte: {link_viagem}` },
      nl: { body: `{motorista} is over {chegada} bij {recolha}. Auto: {viatura}\n\nLive kaart: {link_viagem}` },
    },
  },
  {
    key: "tripArrived",
    name: "Motorista na recolha (WhatsApp)",
    channel: "whatsapp",
    audience: "external",
    texts: {
      pt: { body: `{motorista} já está à sua espera em {recolha}. Viatura: {viatura}\n\nFalar com o motorista: {link_viagem}` },
      en: { body: `{motorista} is waiting for you at {recolha}. Car: {viatura}\n\nMessage your driver: {link_viagem}` },
      es: { body: `{motorista} ya le espera en {recolha}. Vehículo: {viatura}\n\nHablar con el conductor: {link_viagem}` },
      fr: { body: `{motorista} vous attend à {recolha}. Véhicule : {viatura}\n\nÉcrire au chauffeur : {link_viagem}` },
      de: { body: `{motorista} wartet bei {recolha} auf Sie. Fahrzeug: {viatura}\n\nDem Fahrer schreiben: {link_viagem}` },
      nl: { body: `{motorista} wacht op u bij {recolha}. Auto: {viatura}\n\nStuur de chauffeur een bericht: {link_viagem}` },
    },
  },
  {
    key: "tripRating",
    name: "Avaliar o motorista (WhatsApp)",
    channel: "whatsapp",
    audience: "external",
    texts: {
      pt: { body: `Olá {nome}, obrigado por viajar connosco. Como correu com {motorista}? Demora 10 segundos: {link_viagem}` },
      en: { body: `Hi {nome}, thank you for travelling with us. How was your ride with {motorista}? It takes 10 seconds: {link_viagem}` },
      es: { body: `Hola {nome}, gracias por viajar con nosotros. ¿Qué tal con {motorista}? Son 10 segundos: {link_viagem}` },
      fr: { body: `Bonjour {nome}, merci d'avoir voyagé avec nous. Comment s'est passé le trajet avec {motorista} ? Cela prend 10 secondes : {link_viagem}` },
      de: { body: `Hallo {nome}, danke, dass Sie mit uns gefahren sind. Wie war die Fahrt mit {motorista}? Es dauert 10 Sekunden: {link_viagem}` },
      nl: { body: `Hallo {nome}, bedankt dat u met ons hebt gereisd. Hoe was de rit met {motorista}? Het duurt 10 seconden: {link_viagem}` },
    },
  },
  {
    key: "partnerArriving",
    name: "Aviso ao hotel: carro quase a chegar (email)",
    channel: "email",
    audience: "internal",
    texts: {
      pt: { subject: "Carro a {chegada}: {cliente}", body: `Olá,\n\nO carro de {cliente} chega a {recolha} dentro de {chegada}.\n\nMotorista: {motorista}\nViatura: {viatura}\nReserva: {numero_reserva}\n\nMapa em direto: {link_viagem}` },
    },
  },
];

export const SEED_AUTOMATIONS: SeedAutomation[] = [
  { seedKey: "confirmation", name: "Confirmação da reserva ao cliente", event: "booking.paid", recipient: "client", channel: "whatsapp", template: "confirmation", timing: now, filters: { services: ["transfer"] }, respectQuietHours: true },
  { seedKey: "confirmationEmail", name: "Confirmação da reserva por email", event: "booking.paid", recipient: "client", channel: "email", template: "bookingConfirmationEmail", timing: now, filters: { services: ["transfer"] }, respectQuietHours: false },
  { seedKey: "partnerNotice", name: "Aviso ao hotel de uma reserva pela página dele", event: "booking.paid", recipient: "partner", channel: "email", template: "partnerBookingNotice", timing: now, filters: { source: "partner", services: ["transfer"] }, respectQuietHours: false },
  { seedKey: "driverService", name: "Serviço ao motorista quando é atribuído", event: "booking.driverAssigned", recipient: "driver", channel: "whatsapp", template: "driverService", timing: now, filters: { services: ["transfer"] }, respectQuietHours: false },
  { seedKey: "driverIntro", name: "Apresentação do motorista ao cliente", event: "booking.driverAssigned", recipient: "passenger", channel: "whatsapp", template: "driverIntro", timing: now, filters: { pickupAirport: "no", services: ["transfer"] }, respectQuietHours: true },
  { seedKey: "driverIntroAirport", name: "Apresentação do motorista (aeroporto de Lisboa)", event: "booking.driverAssigned", recipient: "passenger", channel: "whatsapp", template: "driverIntroAirport", timing: now, filters: { pickupAirport: "yes", services: ["transfer"] }, respectQuietHours: true },
  { seedKey: "pickupReminder", name: "Lembrete ao cliente na véspera", event: "booking.pickup", recipient: "passenger", channel: "whatsapp", template: "pickupReminder", timing: { amount: 1, unit: "days", direction: "before", at: "18:00" }, filters: { legs: "all", services: ["transfer"] }, respectQuietHours: true },
  { seedKey: "driverReminder", name: "Lembrete ao motorista na véspera", event: "booking.pickup", recipient: "driver", channel: "whatsapp", template: "driverReminder", timing: { amount: 1, unit: "days", direction: "before", at: "19:00" }, filters: { legs: "all", services: ["transfer"] }, respectQuietHours: false },
  { seedKey: "reviewRequest", name: "Pedido de avaliação depois da viagem", event: "booking.pickup", recipient: "client", channel: "whatsapp", template: "reviewRequest", timing: { amount: 1, unit: "days", direction: "after", at: "11:00" }, filters: { legs: "last", services: ["transfer"] }, respectQuietHours: true },
  { seedKey: "bookingCancelled", name: "Reserva cancelada", event: "booking.cancelled", recipient: "client", channel: "email", template: "bookingCancelled", timing: now, filters: {}, respectQuietHours: false },
  { seedKey: "checkoutAbandoned", name: "Pagamento falhado (1 hora depois)", event: "checkout.abandoned", recipient: "client", channel: "email", template: "checkoutAbandoned", timing: { amount: 1, unit: "hours", direction: "after" }, filters: { services: ["transfer"] }, respectQuietHours: false },
  { seedKey: "portalPayLink", name: "Link de pagamento ao hóspede (reserva do portal)", event: "booking.awaitingPayment", recipient: "client", channel: "email", template: "portalPayLinkEmail", timing: now, filters: {}, respectQuietHours: false },
  { seedKey: "portalPayLinkWhatsapp", name: "Link de pagamento ao hóspede por WhatsApp", event: "booking.awaitingPayment", recipient: "client", channel: "whatsapp", template: "portalPayLinkWhatsapp", timing: now, filters: {}, respectQuietHours: true },
  { seedKey: "portalPayReminder", name: "Lembrete de pagamento ao hóspede (24 h antes)", event: "booking.awaitingPayment", recipient: "client", channel: "email", template: "portalPayReminderEmail", timing: { amount: 24, unit: "hours", direction: "before" }, filters: {}, respectQuietHours: false },
  { seedKey: "partnerUnpaid", name: "Aviso ao parceiro: hóspede por pagar (24 h antes)", event: "booking.awaitingPayment", recipient: "partner", channel: "email", template: "partnerUnpaidNotice", timing: { amount: 24, unit: "hours", direction: "before" }, filters: {}, respectQuietHours: false },
  { seedKey: "partnerPayoutPaid", name: "Comissão paga ao parceiro", event: "payout.paid", recipient: "partner", channel: "email", template: "partnerPayoutPaid", timing: now, filters: {}, respectQuietHours: false },
  { seedKey: "requestReceived", name: "Pedido de orçamento recebido", event: "request.received", recipient: "client", channel: "email", template: "requestReceived", timing: now, filters: {}, respectQuietHours: false },
  { seedKey: "partnerLeadReceived", name: "Lead da página Hotéis recebida", event: "partnerLead.received", recipient: "client", channel: "email", template: "partnerLeadReceived", timing: now, filters: {}, respectQuietHours: false },
  { seedKey: "applicationReceived", name: "Candidatura recebida", event: "application.received", recipient: "client", channel: "email", template: "applicationReceived", timing: now, filters: { applicationKind: "any" }, respectQuietHours: false },
  { seedKey: "applicationApproved", name: "Candidatura aprovada", event: "application.approved", recipient: "client", channel: "email", template: "applicationApproved", timing: now, filters: { applicationKind: "any" }, respectQuietHours: false },
  { seedKey: "applicationRejected", name: "Candidatura recusada", event: "application.rejected", recipient: "client", channel: "email", template: "applicationRejected", timing: { amount: 1, unit: "days", direction: "after", at: "10:00" }, filters: { applicationKind: "any" }, respectQuietHours: false },
  { seedKey: "tourConfirmation", name: "Confirmação de tour, evento ou experiência", event: "booking.paid", recipient: "client", channel: "whatsapp", template: "tourConfirmation", timing: now, filters: { services: ["tour", "event", "experience"] }, respectQuietHours: true },
  { seedKey: "tourConfirmationEmail", name: "Confirmação de tour, evento ou experiência por email", event: "booking.paid", recipient: "client", channel: "email", template: "tourConfirmationEmail", timing: now, filters: { services: ["tour", "event", "experience"] }, respectQuietHours: false },
  { seedKey: "tourReminder", name: "Lembrete de tour ou evento na véspera", event: "booking.pickup", recipient: "client", channel: "whatsapp", template: "tourReminder", timing: { amount: 1, unit: "days", direction: "before", at: "18:00" }, filters: { legs: "all", services: ["tour", "event", "experience"] }, respectQuietHours: true },
  { seedKey: "tourReview", name: "Pedido de avaliação depois do tour ou evento", event: "booking.pickup", recipient: "client", channel: "whatsapp", template: "tourReview", timing: { amount: 1, unit: "days", direction: "after", at: "11:00" }, filters: { legs: "last", services: ["tour", "event", "experience"] }, respectQuietHours: true },
  { seedKey: "quoteFollowUp", name: "Orçamento sem resposta há 3 dias", event: "card.stageEntered", recipient: "client", channel: "email", template: "quoteFollowUp", timing: { amount: 3, unit: "days", direction: "after", at: "10:00" }, filters: { funnel: "medida", stages: ["aguardar"] }, respectQuietHours: false },
  { seedKey: "quoteAccepted", name: "Orçamento aceite", event: "card.stageEntered", recipient: "client", channel: "email", template: "quoteAccepted", timing: now, filters: { funnel: "medida", stages: ["confirmada"] }, respectQuietHours: false },
  { seedKey: "tripEnRoute", name: "Motorista a caminho, com o mapa em direto", event: "trip.enRoute", recipient: "passenger", channel: "whatsapp", template: "tripEnRoute", timing: now, filters: { services: ["transfer"] }, respectQuietHours: false },
  { seedKey: "tripArriving", name: "Motorista quase a chegar", event: "trip.arriving", recipient: "passenger", channel: "whatsapp", template: "tripArriving", timing: now, filters: { services: ["transfer"] }, respectQuietHours: false },
  { seedKey: "tripArrived", name: "Motorista na recolha", event: "trip.arrived", recipient: "passenger", channel: "whatsapp", template: "tripArrived", timing: now, filters: { services: ["transfer"] }, respectQuietHours: false },
  { seedKey: "tripRating", name: "Avaliar o motorista no fim da viagem", event: "trip.completed", recipient: "passenger", channel: "whatsapp", template: "tripRating", timing: { amount: 30, unit: "minutes", direction: "after" }, filters: { services: ["transfer"] }, respectQuietHours: true },
  { seedKey: "partnerArriving", name: "Aviso ao hotel: carro quase a chegar", event: "trip.arriving", recipient: "partner", channel: "email", template: "partnerArriving", timing: now, filters: { source: "partner", services: ["transfer"] }, respectQuietHours: false },
];

import { describe, expect, test } from "vitest";
import { fingerprint, htmlToText, missingFrom, parseOtaMail, readDate, readFlight, readTime } from "../convex/lib/otaMail";

/*
 * Reservation emails as Booking.com, Expedia, Airbnb and hotel systems lay
 * them out. Every name, number and address here is invented.
 */

const receivedDay = "2026-12-27";
const parse = (m: { subject?: string; from?: string; text?: string; html?: string }) => parseOtaMail({ ...m, receivedDay });

describe("the samples", () => {
  test("Booking.com, HTML table, English", () => {
    const m = parse({
      subject: "New booking! 4482190377, Friday, 8 January 2027",
      from: "Booking.com <noreply@booking.com>",
      html: `<html><head><title>x</title><style>.a{color:red}</style></head><body><!-- Guest name: Nobody -->
        <h1>You have a new reservation</h1>
        <table><tr><td><b>Booking number</b></td><td>4482190377</td></tr>
        <tr><td>Guest name:</td><td>Emma&nbsp;Clarke</td></tr>
        <tr><td>Check&#8203;-in</td><td>Fri 8 Jan 2027</td></tr>
        <tr><td>Check-out</td><td>Tue 12 Jan 2027</td></tr>
        <tr><td>Total guests</td><td>3 guests (2 adults, 1 child)</td></tr>
        <tr><td>Approximate time of arrival</td><td>between 14:00 and 15:00</td></tr>
        <tr><td>Preferred language</td><td>English (UK)</td></tr>
        <tr><td>Special requests</td><td>We land with flight BA 500, is a transfer possible?</td></tr></table>
        <p>Free cancellation until 5 January.</p></body></html>`,
    });
    expect(m).toMatchObject({ source: "booking", action: "new", understood: true });
    expect(m.fields).toMatchObject({ guest: "Emma Clarke", reservation: "4482190377", checkIn: "2027-01-08", checkOut: "2027-01-12", arrivalTime: "14:00", flight: "BA500", adults: 2, children: 1, language: "en" });
    expect(m.fields.notes).toContain("BA 500");
    expect(missingFrom(m.fields)).toEqual(["phone", "email"]);
  });

  test("Booking.com, plain text, Portuguese, forwarded from Gmail", () => {
    const m = parse({
      subject: "Fwd: Nova reserva! 3917720456",
      from: "Receção <rececao@hotel-miradouro.example>",
      text: `---------- Forwarded message ---------
De: Booking.com <noreply@booking.com>
Data: domingo, 27/12/2026 à(s) 09:14
Assunto: Nova reserva! 3917720456
Para: <rececao@hotel-miradouro.example>

Tem uma nova reserva.

Número da reserva: 3917720456
Nome do hóspede: João Exemplo da Costa
Data de chegada: sexta-feira, 8 de janeiro de 2027
Data de partida: terça-feira, 12 de janeiro de 2027
Hora prevista de chegada: 18h30
Número de hóspedes: 2
Telefone: +351 910 000 111
Email: jexemplo.482@guest.booking.example
Idioma preferido: Português`,
    });
    expect(m).toMatchObject({ source: "booking", action: "new", understood: true, subject: "Nova reserva! 3917720456" });
    expect(m.fields).toEqual({ guest: "João Exemplo da Costa", reservation: "3917720456", checkIn: "2027-01-08", checkOut: "2027-01-12", arrivalTime: "18:30", adults: 2, phone: "+351910000111", email: "jexemplo.482@guest.booking.example", language: "pt" });
  });

  test("Expedia: month first, surname first", () => {
    const m = parse({
      subject: "Expedia Group: New Reservation - Hotel Miradouro",
      from: "expediapartnercentral@expediagroup.com",
      text: `Expedia Partner Central
New Reservation

Reservation ID: 2093341187
Guest: Weber, Lukas
Check-In: Jan 9, 2027
Check-Out: Jan 11, 2027
Adults: 2
Kids/Ages: 0
Special Request: Non-smoking`,
    });
    expect(m).toMatchObject({ source: "expedia", action: "new", understood: true });
    expect(m.fields).toMatchObject({ guest: "Lukas Weber", reservation: "2093341187", checkIn: "2027-01-09", checkOut: "2027-01-11", adults: 2 });
  });

  test("Airbnb-like: dates without a year, the name in the subject", () => {
    const m = parse({
      subject: "Reservation confirmed - Chloé Martin arrives Jan 15",
      from: "Airbnb <automated@airbnb.com>",
      html: `<div><h2>New booking confirmed! Chloé arrives Jan 15.</h2><table>
        <tr><td><p>Check-in</p><p>Fri, Jan 15</p><p>3:00 PM</p></td><td><p>Checkout</p><p>Mon, Jan 18</p><p>11:00 AM</p></td></tr></table>
        <p>Guests</p><p>4 adults</p><p>Confirmation code</p><p>HMXK4T9QZB</p></div>`,
    });
    expect(m).toMatchObject({ source: "airbnb", understood: true });
    expect(m.fields).toMatchObject({ guest: "Chloé Martin", reservation: "HMXK4T9QZB", checkIn: "2027-01-15", checkOut: "2027-01-18", adults: 4 });
    /* The hour of the check-in rule is not when the guest arrives. */
    expect(m.fields.arrivalTime).toBeUndefined();
  });

  test("a hotel system, Portuguese, quoted with «>» by the mail client", () => {
    const m = parse({
      subject: "Enc: Confirmação de reserva nº 88-2041",
      from: "reservas@hotel.example",
      text: `Segue para o transfer.

Início da mensagem reencaminhada:

> De: Sistema de Reservas <pms@exemplo.example>
> Assunto: Confirmação de reserva nº 88-2041
> Data: 27 de dezembro de 2026
>
> Cliente: Família Rossi
> Entrada: 08/01/2027
> Saída: 10/01/2027
> Adultos: 4
> Crianças: 2
> Voo: TP 1351
> Observações: Chegam pelas 23:40`,
    });
    expect(m).toMatchObject({ source: "other", action: "new", understood: true });
    expect(m.fields).toMatchObject({ guest: "Família Rossi", reservation: "88-2041", checkIn: "2027-01-08", checkOut: "2027-01-10", adults: 4, children: 2, flight: "TP1351", arrivalTime: "23:40" });
  });

  test("labels in a row and the values under them", () => {
    const m = parse({ subject: "Booking 771203", text: "Reservation confirmed for your property today, see below.\nGuest name\nCheck-in\nCheck-out\nOliver Smith\n2027-02-03\n2027-02-06\nBooking reference: AB771203" });
    expect(m.fields).toMatchObject({ guest: "Oliver Smith", checkIn: "2027-02-03", checkOut: "2027-02-06", reservation: "AB771203" });
  });
});

describe("updates and cancellations", () => {
  test("a change and a cancellation are told apart from a policy", () => {
    expect(parse({ subject: "Modified booking! 4482190377", from: "noreply@booking.com", text: "The guest changed the dates.\nBooking number: 4482190377\nGuest name: Emma Clarke\nCheck-in: 9 January 2027" })).toMatchObject({ action: "change", understood: true });
    expect(parse({ subject: "Reserva cancelada 3917720456", from: "noreply@booking.com", text: "A reserva 3917720456 foi cancelada pelo hóspede." })).toMatchObject({ action: "cancel", understood: true, fields: { reservation: "3917720456" } });
    expect(parse({ subject: "New booking 4482190377", text: "Free cancellation until 5 January\nCancellation policy: the guest can cancel\nGuest name: Emma Clarke\nCheck-in: 9 January 2027" }).action).toBe("new");
  });
});

describe("what it does not know, it says", () => {
  test("a newsletter and a Gmail code are not reservations", () => {
    const code = parse({ subject: "Gmail Forwarding Confirmation - Receive Mail from rececao@hotel.example", from: "forwarding-noreply@google.com", text: "rececao@hotel.example has requested to automatically forward mail to your email address.\nConfirmation code: 482190377\nTo allow it, click the link below." });
    expect(code.understood).toBe(false);
    expect(code.text).toContain("482190377");
    expect(parse({ subject: "Ofertas de janeiro", text: "Descontos em toallhas e lençóis. Fale connosco." }).understood).toBe(false);
    expect(parse({}).understood).toBe(false);
  });
});

describe("the HTML never gets through", () => {
  test("scripts, comments, hidden parts and broken tags", () => {
    const t = htmlToText(`<p onclick="x()">Olá <b>Ana</b></p><script>alert("<b>1</b>")</script><style>p{}</style><!-- <p>segredo</p> --><img src=x onerror=alert(1)><p>2 &lt; 3 &amp; 4 &#x1F600;</p><SCRIPT src=//x></SCRIPT >fim <a href="javascript:x">aqui</a><p`);
    expect(t).toBe("Olá Ana\n\n2 < 3 & 4 😀\nfim aqui");
    expect(htmlToText("<script>".repeat(20_000))).toBe("");
    expect(htmlToText("<".repeat(50_000)).length).toBe(50_000);
  });
  test("a huge or hostile message takes no time", () => {
    const start = Date.now();
    parse({ subject: "re:".repeat(5000), text: `${"check-in ".repeat(20_000)}\n${"a ".repeat(50_000)}` });
    parse({ html: "<td>Guest name</td>".repeat(12_000) });
    expect(Date.now() - start).toBeLessThan(3000);
  });
});

describe("values", () => {
  test("dates", () => {
    expect(readDate("Sat, 9 January 2027", receivedDay)).toBe("2027-01-09");
    expect(readDate("January 9th, 2027", receivedDay)).toBe("2027-01-09");
    expect(readDate("sáb., 9 de jan. de 2027", receivedDay)).toBe("2027-01-09");
    expect(readDate("09/01/2027", receivedDay)).toBe("2027-01-09");
    expect(readDate("01/25/2027", receivedDay)).toBe("2027-01-25");
    expect(readDate("31/02/2027", receivedDay)).toBeNull();
    expect(readDate("Dec 28", receivedDay)).toBe("2026-12-28");
    expect(readDate("Fri, Jan 8", receivedDay)).toBe("2027-01-08");
  });
  test("hours and flights", () => {
    expect(["14:30", "14h30", "2:30 PM", "3 pm", "12:15 a.m.", "25:00", "amanhã"].map(readTime)).toEqual(["14:30", "14:30", "14:30", "15:00", "00:15", null, null]);
    expect(["TP 1351", "FR-1882", "U2 8541", "room 214"].map(readFlight)).toEqual(["TP1351", "FR1882", "U28541", null]);
  });
  test("the same words are the same email", () => {
    expect(fingerprint("Olá,  ANA")).toBe(fingerprint("> ola ana"));
    expect(fingerprint("a")).not.toBe(fingerprint("b"));
  });
});

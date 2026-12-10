import { type LegalText, list, p } from './document.ts';

/**
 * Terms of use (A-218). DRAFT, EXTERNAL VALIDATION REQUIRED: what the service
 * does, in plain words; what only a lawyer can decide is named as open.
 */
export const terms: LegalText = () => ({
  hr: {
    title: 'Uvjeti korištenja',
    intro:
      'Ova stranica opisuje kako se aplikacija TableFlow koristi za naručivanje u kafiću, što ona jest i što nije.',
    sections: [
      {
        id: 'usluga',
        title: 'Što je TableFlow',
        blocks: [
          p(
            'TableFlow prikazuje meni kafića i prenosi vašu narudžbu osoblju. Skenirate QR kod na stolu, odaberete i pošaljete. Korisnički račun ne trebate, a korištenje se gostima ne naplaćuje.',
          ),
          { kind: 'operator' },
        ],
      },
      {
        id: 'narudzba',
        title: 'Narudžba',
        blocks: [
          list(
            'Naručujete od kafića, ne od platforme TableFlow. Kafić priprema i poslužuje narudžbu.',
            'Nakon slanja na ekranu vidite je li narudžba poslana, prihvaćena ili otkazana.',
            'Kafić može narudžbu otkazati, na primjer kada nečega više nema.',
            'Poslanu narudžbu ne možete sami promijeniti ni otkazati u aplikaciji. Obratite se konobaru.',
          ),
        ],
      },
      {
        id: 'placanje',
        title: 'Plaćanje i račun',
        blocks: [
          p(
            'Plaćate konobaru. Aplikacija ne prima plaćanja. Pregled narudžbe nije račun ni fiskalni dokument; račun dobivate od kafića.',
          ),
        ],
      },
      {
        id: 'meni',
        title: 'Meni, cijene i slike',
        blocks: [
          p(
            'Nazive, opise, cijene i dostupnost određuje kafić. Iznos koji potvrđujete vidite prije slanja. Slike su ilustracija: posluženo piće ili jelo može izgledati drukčije.',
          ),
        ],
      },
      {
        id: 'alergije',
        title: 'Alergije i alkohol',
        blocks: [
          p(
            'O alergijama i sastojcima uvijek razgovarajte s osobljem. Napomena u narudžbi nije zamjena za razgovor. Alkohol poslužuje kafić prema propisima i može tražiti dokaz o dobi.',
          ),
        ],
      },
      {
        id: 'koristenje',
        title: 'Pošteno korištenje',
        blocks: [
          list(
            'Naručujte samo za stol za kojim sjedite.',
            'Ne šaljite lažne narudžbe i ne upisujte uvredljiv sadržaj ni tuđe osobne podatke u napomene.',
            'Ne pokušavajte ometati rad aplikacije.',
          ),
          p('Kafić može pauzirati naručivanje za stol ili završiti vašu sesiju.'),
        ],
      },
      {
        id: 'dostupnost',
        title: 'Dostupnost',
        blocks: [
          p(
            'Aplikacija ponekad može biti nedostupna, na primjer zbog održavanja ili prekida interneta. Tada naručite kod konobara.',
          ),
        ],
      },
      {
        id: 'privatnost',
        title: 'Privatnost',
        blocks: [p('Koje podatke obrađujemo opisuje stranica „Privatnost“.')],
      },
      {
        id: 'otvoreno',
        title: 'Što još nije određeno',
        blocks: [
          p(
            'Odredbe o odgovornosti, mjerodavnom pravu, rješavanju sporova i prigovorima potrošača upisuje pravnik. U ovom nacrtu ih nema.',
          ),
        ],
      },
    ],
  },
  en: {
    title: 'Terms of use',
    intro:
      'This page describes how the TableFlow app is used to order in a café, what it is and what it is not.',
    sections: [
      {
        id: 'usluga',
        title: 'What TableFlow is',
        blocks: [
          p(
            'TableFlow shows the menu of a café and passes your order to its staff. You scan the QR code on the table, choose and send. You need no account and guests are not charged for using it.',
          ),
          { kind: 'operator' },
        ],
      },
      {
        id: 'narudzba',
        title: 'Your order',
        blocks: [
          list(
            'You order from the café, not from the TableFlow platform. The café prepares and serves the order.',
            'After sending, the screen shows whether the order has been sent, accepted or cancelled.',
            'The café can cancel an order, for example when something has run out.',
            'You cannot change or cancel an order in the app once it is sent. Please speak to the waiter.',
          ),
        ],
      },
      {
        id: 'placanje',
        title: 'Payment and receipt',
        blocks: [
          p(
            'You pay the waiter. The app takes no payments. The order overview is not a receipt or a fiscal document; the café gives you the receipt.',
          ),
        ],
      },
      {
        id: 'meni',
        title: 'Menu, prices and pictures',
        blocks: [
          p(
            'The café sets names, descriptions, prices and availability. You see the amount before you send the order. Pictures are illustrations: what is served may look different.',
          ),
        ],
      },
      {
        id: 'alergije',
        title: 'Allergies and alcohol',
        blocks: [
          p(
            'Always talk to the staff about allergies and ingredients. A note on the order does not replace that. The café serves alcohol according to the law and may ask for proof of age.',
          ),
        ],
      },
      {
        id: 'koristenje',
        title: 'Fair use',
        blocks: [
          list(
            'Order only for the table you are sitting at.',
            "Do not send false orders, and do not write offensive content or other people's personal data in notes.",
            'Do not try to disrupt the app.',
          ),
          p('The café can pause ordering for a table or end your session.'),
        ],
      },
      {
        id: 'dostupnost',
        title: 'Availability',
        blocks: [
          p(
            'The app may be unavailable at times, for example during maintenance or an internet outage. Please order from the waiter then.',
          ),
        ],
      },
      {
        id: 'privatnost',
        title: 'Privacy',
        blocks: [p('The “Privacy” page describes the data we process.')],
      },
      {
        id: 'otvoreno',
        title: 'What is still open',
        blocks: [
          p(
            'Provisions on liability, governing law, disputes and consumer complaints are to be written by a lawyer. This draft does not contain them.',
          ),
        ],
      },
    ],
  },
});

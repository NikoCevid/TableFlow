import { type LegalText, UNDETERMINED, list, p } from './document.ts';

/**
 * Privacy policy for guests (A-218). DRAFT, EXTERNAL VALIDATION REQUIRED: it
 * describes what the software does (docs/PRIVACY.md) and claims no compliance.
 * Change it together with docs/PRIVACY.md and the code it describes.
 */
export const privacy: LegalText = ({ noteRetentionDays, sessionRetentionDays }) => {
  const notes = String(noteRetentionDays);
  const sessions = String(sessionRetentionDays);
  return {
    hr: {
      title: 'Politika privatnosti',
      intro:
        'Ova stranica opisuje koje podatke aplikacija TableFlow obrađuje kada u kafiću skenirate QR kod i naručite s mobitela.',
      sections: [
        {
          id: 'ukratko',
          title: 'Ukratko',
          blocks: [
            list(
              'Za naručivanje ne trebate korisnički račun, ime, e-mail ni broj telefona.',
              'Nema praćenja, nema oglasa i nema alata za analitiku drugih tvrtki.',
              'Vašu IP adresu ne spremamo u izvornom obliku.',
              'Vašu lokaciju ne spremamo.',
              `Napomene uz narudžbu brišu se automatski. Rok je ${notes} dana od narudžbe.`,
              'Plaćate konobaru. Kroz aplikaciju ne upisujete podatke o kartici.',
            ),
          ],
        },
        {
          id: 'tko',
          title: 'Tko je odgovoran za podatke',
          blocks: [
            p(
              'Voditelj obrade je kafić u kojem naručujete. On odlučuje zašto i kako se vaši podaci koriste.',
            ),
            { kind: 'venue' },
            p(
              'Izvršitelj obrade je pružatelj platforme TableFlow. On podatke obrađuje za kafić i po njegovu nalogu.',
            ),
            { kind: 'operator' },
          ],
        },
        {
          id: 'podaci',
          title: 'Koje podatke obrađujemo, zašto i koliko dugo',
          blocks: [
            {
              kind: 'table',
              head: ['Podatak', 'Zašto', 'Koliko dugo'],
              rows: [
                [
                  'Sesija za stolom: slučajna oznaka vašeg preglednika, stol i vrijeme. Oznaku u bazi čuvamo samo kao otisak.',
                  'Da možete naručiti bez korisničkog računa i pratiti svoju narudžbu.',
                  `Sesija vrijedi ograničeno vrijeme koje određuje kafić. Zapis se briše nakon isteka, u roku od ${sessions} dana, osim ako je iz sesije nešto naručeno. Tada ostaje uz narudžbu, bez otiska IP adrese. ${UNDETERMINED.hr}`,
                ],
                [
                  'IP adresa, spremljena samo kao otisak izračunat tajnim ključem (HMAC). Izvornu adresu ne spremamo.',
                  'Zaštita od zlouporabe, na primjer od previše zahtjeva s jednog mjesta.',
                  `Otisak se briše nakon isteka sesije, u roku od ${sessions} dana.`,
                ],
                [
                  'Narudžba: proizvodi, količine, cijene, stol, vrijeme i stanje narudžbe.',
                  'Da je kafić može pripremiti, poslužiti i voditi pregled svojih narudžbi.',
                  `Ostaje u povijesti narudžbi kafića. ${UNDETERMINED.hr}`,
                ],
                [
                  'Napomene koje sami upišete uz narudžbu ili proizvod.',
                  'Da osoblje zna što želite.',
                  `Brišu se automatski nakon ${notes} dana, a na vaš zahtjev i prije.`,
                ],
                [
                  'Provjera lokacije, samo u kafićima koji je uključe. Mobitel jednom pošalje položaj, poslužitelj izračuna jeste li u kafiću i položaj odmah odbacuje.',
                  'Da narudžbe dolaze samo od gostiju koji su u kafiću.',
                  'Položaj se ne sprema. Sprema se samo ishod (na primjer „u kafiću“) i vrijeme provjere, jednako dugo kao i sesija.',
                ],
              ],
            },
            p(
              'Napomena je slobodan tekst. Ako u nju upišete podatke o zdravlju, na primjer alergiju, vidjet će ih osoblje kafića. Umjesto toga možete se obratiti konobaru.',
            ),
          ],
        },
        {
          id: 'kolacici',
          title: 'Kolačići i pohrana u pregledniku',
          blocks: [
            {
              kind: 'table',
              head: ['Naziv', 'Čemu služi', 'Trajanje'],
              rows: [
                [
                  '__Host-tf_guest',
                  'Povezuje vaš preglednik sa stolom. Bez njega naručivanje ne radi.',
                  'Do isteka sesije.',
                ],
                [
                  'tf_lang',
                  'Pamti jezik koji ste odabrali. Sadrži samo „hr“ ili „en“.',
                  'Godinu dana.',
                ],
                [
                  'tf_theme',
                  'Pamti izgled koji ste odabrali. Sadrži samo „auto“, „light“ ili „dark“.',
                  'Godinu dana.',
                ],
                [
                  'Pohrana kartice preglednika',
                  'Čuva vašu košaricu dok je stranica otvorena.',
                  'Dok ne zatvorite karticu.',
                ],
              ],
            },
            p('Ne koristimo kolačiće za praćenje ni za oglašavanje.'),
          ],
        },
        {
          id: 'primatelji',
          title: 'Tko još sudjeluje u obradi',
          blocks: [
            p(
              'Vaše podatke ne prodajemo. Narudžbu i napomene vidi osoblje kafića u kojem naručujete. Platforma koristi ove podizvršitelje:',
            ),
            {
              kind: 'table',
              head: ['Tvrtka', 'Za što', 'Gdje su podaci'],
              rows: [
                ['Supabase', 'baza podataka i slike menija', 'EU (Frankfurt)'],
                ['Hetzner', 'poslužitelj na kojem aplikacija radi', 'EU (Njemačka)'],
                ['Backblaze', 'šifrirane sigurnosne kopije', 'EU (Amsterdam)'],
                [
                  'Sentry',
                  'dojave o greškama, ako su uključene, bez sadržaja narudžbe i bez IP adrese gosta',
                  'EU (Frankfurt)',
                ],
                ['Brevo', 'e-mail osoblju (ne gostima)', 'EU'],
              ],
            },
            p(
              'Neke od ovih tvrtki imaju sjedište u SAD-u, a podatke čuvaju u EU. Pravila za takav prijenos još treba potvrditi pravnik.',
            ),
          ],
        },
        {
          id: 'kopije',
          title: 'Sigurnosne kopije',
          blocks: [
            p(
              `Obrisani podaci mogu još neko vrijeme ostati u šifriranim sigurnosnim kopijama baze. ${UNDETERMINED.hr}`,
            ),
          ],
        },
        {
          id: 'prava',
          title: 'Vaša prava',
          blocks: [
            p(
              'Od voditelja obrade možete tražiti pristup svojim podacima, ispravak, brisanje ili ograničenje obrade, a možete i uložiti prigovor.',
            ),
            p(
              'Obratite se kafiću ili na e-mail za privatnost naveden gore. Budući da nemate korisnički račun, ne možemo sami prepoznati koje su narudžbe vaše: navedite kafić, stol i približno vrijeme.',
            ),
            p('Pritužbu možete podnijeti Agenciji za zaštitu osobnih podataka (AZOP), azop.hr.'),
          ],
        },
        {
          id: 'osnova',
          title: 'Pravna osnova',
          blocks: [
            p(
              'Pravnu osnovu za svaku obradu upisuje voditelj obrade nakon savjeta pravnika. U ovom nacrtu još nije određena.',
            ),
          ],
        },
        {
          id: 'osoblje',
          title: 'Za osoblje kafića',
          blocks: [
            p(
              `Za korisnički račun osoblja obrađuju se ime, e-mail, odabrani jezik, otisak lozinke, prijave i zapisi o radnjama u sustavu. ${UNDETERMINED.hr}`,
            ),
            p('Za svoja prava obratite se kafiću u kojem radite ili na e-mail za privatnost.'),
          ],
        },
        {
          id: 'promjene',
          title: 'Promjene',
          blocks: [
            p('Ako se obrada promijeni, promijenit ćemo ovu stranicu i datum na njezinu vrhu.'),
          ],
        },
      ],
    },
    en: {
      title: 'Privacy policy',
      intro:
        'This page describes the data the TableFlow app processes when you scan a QR code in a café and order from your phone.',
      sections: [
        {
          id: 'ukratko',
          title: 'In short',
          blocks: [
            list(
              'You need no account, name, e-mail or phone number to order.',
              'There is no tracking, no advertising and no analytics tool of another company.',
              'We do not store your IP address in its original form.',
              'We do not store your location.',
              `Notes on an order are deleted automatically. The period is ${notes} days from the order.`,
              'You pay the waiter. You never enter card details in the app.',
            ),
          ],
        },
        {
          id: 'tko',
          title: 'Who is responsible for the data',
          blocks: [
            p(
              'The controller is the café where you order. It decides why and how your data is used.',
            ),
            { kind: 'venue' },
            p(
              'The processor is the provider of the TableFlow platform. It processes the data for the café and on its instructions.',
            ),
            { kind: 'operator' },
          ],
        },
        {
          id: 'podaci',
          title: 'What data we process, why and for how long',
          blocks: [
            {
              kind: 'table',
              head: ['Data', 'Why', 'For how long'],
              rows: [
                [
                  'Your session at the table: a random identifier of your browser, the table and the time. The database holds only a fingerprint of the identifier.',
                  'So that you can order without an account and follow your order.',
                  `The session lasts for a limited time set by the café. Its record is deleted after it ends, within ${sessions} days, unless something was ordered from it. Then it stays with the order, without the fingerprint of the IP address. ${UNDETERMINED.en}`,
                ],
                [
                  'Your IP address, stored only as a fingerprint made with a secret key (HMAC). We do not store the original address.',
                  'Protection against abuse, such as too many requests from one place.',
                  `The fingerprint is deleted after the session ends, within ${sessions} days.`,
                ],
                [
                  'The order: products, quantities, prices, table, time and status.',
                  'So that the café can prepare it, serve it and keep an overview of its orders.',
                  `It stays in the order history of the café. ${UNDETERMINED.en}`,
                ],
                [
                  'Notes you write yourself on an order or a product.',
                  'So that the staff know what you want.',
                  `Deleted automatically after ${notes} days, or earlier if you ask.`,
                ],
                [
                  'The location check, only in cafés that switch it on. Your phone sends its position once, the server works out whether you are in the café and discards the position at once.',
                  'So that orders come only from guests who are in the café.',
                  'The position is not stored. Only the outcome (for example “in the café”) and the time of the check are, for as long as the session.',
                ],
              ],
            },
            p(
              'A note is free text. If you write health data in it, such as an allergy, the staff of the café will see it. You can talk to the waiter instead.',
            ),
          ],
        },
        {
          id: 'kolacici',
          title: 'Cookies and browser storage',
          blocks: [
            {
              kind: 'table',
              head: ['Name', 'What it is for', 'Duration'],
              rows: [
                [
                  '__Host-tf_guest',
                  'Connects your browser with the table. Ordering does not work without it.',
                  'Until the session ends.',
                ],
                [
                  'tf_lang',
                  'Remembers the language you chose. It holds only “hr” or “en”.',
                  'One year.',
                ],
                [
                  'tf_theme',
                  'Remembers the appearance you chose. It holds only “auto”, “light” or “dark”.',
                  'One year.',
                ],
                [
                  'Storage of the browser tab',
                  'Keeps your basket while the page is open.',
                  'Until you close the tab.',
                ],
              ],
            },
            p('We use no cookies for tracking or advertising.'),
          ],
        },
        {
          id: 'primatelji',
          title: 'Who else takes part',
          blocks: [
            p(
              'We do not sell your data. The staff of the café where you order see the order and its notes. The platform uses these sub-processors:',
            ),
            {
              kind: 'table',
              head: ['Company', 'For what', 'Where the data is'],
              rows: [
                ['Supabase', 'database and menu pictures', 'EU (Frankfurt)'],
                ['Hetzner', 'the server the app runs on', 'EU (Germany)'],
                ['Backblaze', 'encrypted backups', 'EU (Amsterdam)'],
                [
                  'Sentry',
                  "error reports, if switched on, without the contents of an order and without a guest's IP address",
                  'EU (Frankfurt)',
                ],
                ['Brevo', 'e-mail to staff (not to guests)', 'EU'],
              ],
            },
            p(
              'Some of these companies are based in the USA and keep the data in the EU. A lawyer still has to confirm the rules for such a transfer.',
            ),
          ],
        },
        {
          id: 'kopije',
          title: 'Backups',
          blocks: [
            p(
              `Deleted data can remain in encrypted backups of the database for some time. ${UNDETERMINED.en}`,
            ),
          ],
        },
        {
          id: 'prava',
          title: 'Your rights',
          blocks: [
            p(
              'You can ask the controller for access to your data, for its correction, deletion or restriction, and you can object to the processing.',
            ),
            p(
              'Contact the café or write to the privacy e-mail given above. Since you have no account, we cannot tell which orders are yours: name the café, the table and the approximate time.',
            ),
            p(
              'You can lodge a complaint with the Croatian Personal Data Protection Agency (AZOP), azop.hr.',
            ),
          ],
        },
        {
          id: 'osnova',
          title: 'Legal basis',
          blocks: [
            p(
              'The controller enters the legal basis of each processing after legal advice. It has not been set in this draft.',
            ),
          ],
        },
        {
          id: 'osoblje',
          title: 'For the staff of the café',
          blocks: [
            p(
              `For a staff account we process the name, e-mail, chosen language, a fingerprint of the password, sign-ins and records of actions in the system. ${UNDETERMINED.en}`,
            ),
            p('For your rights, contact the café you work for or the privacy e-mail.'),
          ],
        },
        {
          id: 'promjene',
          title: 'Changes',
          blocks: [
            p('If the processing changes, we will change this page and the date at its top.'),
          ],
        },
      ],
    },
  };
};

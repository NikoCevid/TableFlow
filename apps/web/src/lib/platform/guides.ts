/**
 * The printed instructions a café gets (A-218): one page for waiters, one for
 * the owner, in Croatian whatever language the platform reads. What stands in
 * „quotes“ is a word of the screen; a test compares it with messages/hr.json,
 * so a renamed button cannot stay wrong on paper.
 *
 * The pictures are taken from the real app with invented data:
 *   GUIDE_SHOTS=1 pnpm exec playwright test --project=shots --no-deps guide-shots
 */
export interface GuideStep {
  readonly title: string;
  readonly text: string;
  /** public/guides/<shot>.jpg */
  readonly shot: string;
  readonly alt: string;
}

export interface Guide {
  readonly title: string;
  readonly intro: string;
  readonly steps: readonly GuideStep[];
  readonly footer: string;
}

/** Every picture has this size, so a page never moves while they load. */
export const GUIDE_SHOT = { width: 960, height: 540 } as const;

export const GUIDES = {
  waiter: {
    title: 'Upute za konobara',
    intro: 'Gost skenira QR kod na stolu i naruči. Narudžba stiže na tablet, a vi je poslužite.',
    steps: [
      {
        title: 'Prijava',
        text: 'Na tabletu otvorite adresu s dna stranice. Upišite svoj e-mail i lozinku pa dodirnite „Prijava“. Otvara se ploča s narudžbama.',
        shot: 'waiter-1-login',
        alt: 'Stranica za prijavu s poljima za e-mail i lozinku',
      },
      {
        title: 'Uključite zvuk',
        text: 'Na početku smjene dodirnite traku „Zvuk isključen — dodirnite za uključivanje“. Pojačajte i glasnoću tableta.',
        shot: 'waiter-2-sound',
        alt: 'Žuta traka za uključivanje zvuka na vrhu ploče',
      },
      {
        title: 'Prihvatite narudžbu',
        text: 'Nova narudžba zazvoni i istakne se. Pročitajte stavke i napomenu pa dodirnite „Prihvati“. Ako je ne možete poslužiti, dodirnite „Odbij“ i odaberite razlog.',
        shot: 'waiter-3-accept',
        alt: 'Nova narudžba stola s gumbom Prihvati',
      },
      {
        title: 'Naplatite i dovršite',
        text: 'Gost plaća vama, a račun izdajete na blagajni kao i dosad. Kad je stol gotov, dodirnite „Dovršeno“. Ako ste pogriješili, imate 5 sekundi za „Poništi“.',
        shot: 'waiter-4-finish',
        alt: 'Prihvaćena narudžba stola s gumbom Dovršeno',
      },
      {
        title: 'Pauza u gužvi',
        text: 'Dodirnite „Zaustavi naručivanje“ i potvrdite. Gosti tada naručuju kod vas. Kad stignete, dodirnite „Uključi naručivanje“.',
        shot: 'waiter-5-pause',
        alt: 'Pitanje prije zaustavljanja naručivanja za cijeli lokal',
      },
      {
        title: 'Nečega je nestalo',
        text: 'Otvorite „Ponuda“, pronađite proizvod i isključite ga: postaje „Rasprodano“ i gosti ga ne mogu naručiti. Kad ga opet ima, uključite ga.',
        shot: 'waiter-6-sold-out',
        alt: 'Ponuda s jednim rasprodanim proizvodom',
      },
    ],
    footer:
      'Nema interneta ili aplikacija ne radi? Uzmite narudžbu usmeno, kao i dosad. Zaboravljena lozinka ili novi tablet: javite vlasniku.',
  },
  owner: {
    title: 'Upute za vlasnika',
    intro:
      'U administraciji pratite rad kafića i mijenjate cijene. Sve ostalo postavlja administrator platforme.',
    steps: [
      {
        title: 'Prijava',
        text: 'Otvorite adresu s dna stranice na računalu ili mobitelu. Upišite svoj e-mail i lozinku pa dodirnite „Prijava“.',
        shot: 'owner-1-login',
        alt: 'Stranica za prijavu s poljima za e-mail i lozinku',
      },
      {
        title: 'Pregled',
        text: 'Na stranici „Pregled“ vidite koliko narudžbi čeka, koliko ih je u radu i što je rasprodano. Odavde možete i zaustaviti naručivanje.',
        shot: 'owner-2-overview',
        alt: 'Pregled s brojem narudžbi i proizvoda',
      },
      {
        title: 'Cijene i rasprodano',
        text: 'Otvorite „Meni“, upišite novu cijenu pored proizvoda i pritisnite Enter. Gosti je vide odmah. Ako nečega nema, dodirnite „Označi rasprodano“.',
        shot: 'owner-3-prices',
        alt: 'Meni s poljem za cijenu pored svakog proizvoda',
      },
      {
        title: 'Osoblje',
        text: 'Na stranici „Zaposlenici“ vidite tko ima pristup. Novog konobara dodaje administrator platforme: javite mu ime i e-mail. Javite mu i kada netko ode.',
        shot: 'owner-4-staff',
        alt: 'Popis zaposlenika s ulogama',
      },
      {
        title: 'Analitika',
        text: 'Stranica „Analitika“ pokazuje broj narudžbi, najprodavanije artikle i najprometnije sate. Iznosi su informativni i ne zamjenjuju blagajnu.',
        shot: 'owner-5-analytics',
        alt: 'Analitika s brojem narudžbi i najprodavanijim artiklima',
      },
    ],
    footer:
      'Novi proizvod, novi stol, drugi naziv ili zaboravljena lozinka: javite se administratoru platforme.',
  },
} as const satisfies Record<string, Guide>;

export type GuideName = keyof typeof GUIDES;

/** On the table stand both languages are printed, whoever prints it. */
export const STAND_TEXTS = {
  table: { hr: 'Stol', en: 'Table' },
  scan: { hr: 'Skenirajte i naručite', en: 'Scan to order' },
  pay: { hr: 'Plaća se konobaru', en: 'Pay your waiter' },
} as const;

/** A6 stands on an A4 sheet: two by two. */
export const STANDS_PER_SHEET = 4;

/** "2" before "10": the order in which the stands are cut and carried out. */
export const byNumber = (a: { readonly number: string }, b: { readonly number: string }): number =>
  a.number.localeCompare(b.number, 'hr', { numeric: true });

/** The tables that get a stand (in use, with a code), four to a sheet; the rest are named. */
export function standSheets<
  T extends {
    readonly number: string;
    readonly active: boolean;
    readonly hasActiveQrCode: boolean;
  },
>(tables: readonly T[]): { readonly sheets: readonly (readonly T[])[]; readonly without: T[] } {
  const inUse = tables.filter((table) => table.active).sort(byNumber);
  const ready = inUse.filter((table) => table.hasActiveQrCode);
  const sheets: T[][] = [];
  for (let at = 0; at < ready.length; at += STANDS_PER_SHEET) {
    sheets.push(ready.slice(at, at + STANDS_PER_SHEET));
  }
  return { sheets, without: inUse.filter((table) => !table.hasActiveQrCode) };
}

import { fold } from '../guest/search.ts';

/**
 * English names proposed for the platform's catalogue (A-218): what a Croatian
 * café writes on the menu it hands to a tourist. Our own dictionary, in the
 * browser: no name leaves the platform, and nothing is ever saved from here.
 * The administrator sees "Prijedlog: ..." and confirms or corrects it.
 *
 * Names of their own (Coca-Cola, Jana, Ožujsko) stay as they are written. A
 * word that is neither in the dictionary nor a name we know stays too, and the
 * proposal says that it needs a look (`sure: false`).
 */
export interface EnglishSuggestion {
  readonly text: string;
  /** False: at least one word was not recognised and was left as it is. */
  readonly sure: boolean;
}

/** Never translated, and written as the catalogue writes them. */
const NAMES = `
7up|absolut|aperol|aperol spritz|badel|bacardi|baileys|ballantine's|bombay|bounty|budweiser|
cabernet sauvignon|campari|cappy|carlsberg|cedevita|chardonnay|coca-cola|coca cola|cockta|corona|
cosmopolitan|cuba libre|daiquiri|dona|erdinger|fanta|finlandia|franck|garden|gordon's|graševina|guinness|
heineken|hidra|hugo|illy|jack daniel's|jägermeister|jameson|jamnica|jana|johnnie walker|juicy|jupi|
kala|karlovačko|kilkenny|kinder|kraš|laško|lavazza|leffe|lero|long island|malvazija|margarita|martini|
medvedgrad|merlot|mirinda|mojito|monin|moscow mule|negroni|nescafe|nestea|nutella|orangina|oreo|ožujsko|
pago|pan|paulaner|pelinkovac|pepsi|pina colada|pipi|plavac mali|pošip|prosecco|radenska|rauch|red bull|
romerquelle|schweppes|sky cola|smirnoff|snickers|somersby|spritz|sprite|staropramen|stella artois|stock|
studena|teran|tomislav|tuborg|twix|velebitsko|zero|light|žuja
`;

/**
 * Croatian -> English, without diacritics. A trailing `*` stands for a case
 * ending of up to three letters ("mlijek*": mlijeko, mlijeka, mlijekom). The
 * longest phrase that fits wins, and a word as written goes before an ending.
 */
const WORDS: Readonly<Record<string, string>> = {
  // Headings
  'topl* napi*': 'hot drinks',
  'topl* pic*': 'hot drinks',
  'hladn* napi*': 'cold drinks',
  'hladn* pic*': 'cold drinks',
  'bezalkoholn* pic*': 'soft drinks',
  'bezalkoholn* napi*': 'soft drinks',
  'alkoholn* pic*': 'alcoholic drinks',
  'alkoholn* napi*': 'alcoholic drinks',
  'zestok* pic*': 'spirits',
  'energetsk* pic*': 'energy drinks',
  'energetsk* napi*': 'energy drinks',
  'gaziran* sokov*': 'fizzy drinks',
  'gaziran* pic*': 'fizzy drinks',
  'gaziran* sok': 'fizzy drink',
  'negaziran* sokov*': 'still soft drinks',
  'vocn* sokov*': 'fruit juices',
  'prirodn* sokov*': 'natural juices',
  'cijeden* sokov*': 'freshly squeezed juices',
  'svjeze cijeden* sokov*': 'freshly squeezed juices',
  'svjeze cijeden* sok': 'freshly squeezed juice',
  'cijeden* sok': 'freshly squeezed juice',
  'dnevn* ponud*': "today's specials",
  'ponud* dana': "today's specials",
  'mijesan* pic*': 'mixed drinks',
  zestice: 'spirits',
  pica: 'drinks',
  pice: 'drink',
  napitci: 'drinks',
  napici: 'drinks',
  napitak: 'drink',
  kokteli: 'cocktails',
  koktel: 'cocktail',
  aperitivi: 'aperitifs',
  aperitiv: 'aperitif',
  likeri: 'liqueurs',
  dorucak: 'breakfast',
  dorucci: 'breakfast',
  hrana: 'food',
  jela: 'dishes',
  grickalice: 'snacks',
  zalogaji: 'bites',
  slastice: 'desserts',
  deserti: 'desserts',
  desert: 'dessert',
  dodaci: 'extras',
  dodatak: 'extra',
  ostalo: 'other',
  ponuda: 'menu',

  // Coffee, tea, chocolate
  'kav* bez kofeina': 'decaf coffee',
  'bezkofeinsk* kav*': 'decaf coffee',
  'led* kav*': 'iced coffee',
  'ledn* caj*': 'iced tea',
  'leden* caj*': 'iced tea',
  'topl* cokolad*': 'hot chocolate',
  'vruc* cokolad*': 'hot chocolate',
  'produzen* kav*': 'long coffee',
  'produljen* kav*': 'long coffee',
  'produzen* espresso': 'long espresso',
  'bijel* kav*': 'white coffee',
  kava: 'coffee',
  kave: 'coffee',
  kavu: 'coffee',
  espresso: 'espresso',
  ristretto: 'ristretto',
  cappuccino: 'cappuccino',
  kapucino: 'cappuccino',
  macchiato: 'macchiato',
  makijato: 'macchiato',
  latte: 'latte',
  americano: 'americano',
  instant: 'instant',
  'instant cappuccino': 'instant cappuccino',
  cajevi: 'teas',
  caj: 'tea',
  caja: 'tea',
  kakao: 'cocoa',
  'kamilic*': 'chamomile',
  'ment*': 'mint',
  'metvic*': 'mint',
  sipak: 'rosehip',
  sipka: 'rosehip',
  'sumsk* voc*': 'forest fruit',
  'juzn* voc*': 'tropical fruit',

  // Water and soft drinks
  'gaziran* vod*': 'sparkling water',
  'mineraln* vod*': 'sparkling water',
  'negaziran* vod*': 'still water',
  'prirodn* vod*': 'still water',
  'izvorsk* vod*': 'spring water',
  'mineraln*': 'sparkling water',
  voda: 'water',
  vode: 'water',
  vodom: 'water',
  vodu: 'water',
  'cijeden* naranc*': 'fresh orange juice',
  'cijeden* limun*': 'fresh lemon juice',
  'cijeden* grejp*': 'fresh grapefruit juice',
  'prirodn* limunad*': 'homemade lemonade',
  'limunad*': 'lemonade',
  sokovi: 'juices',
  sok: 'juice',
  sokom: 'juice',
  'gust* sok': 'nectar',
  tonik: 'tonic',
  tonikom: 'tonic',
  tonic: 'tonic',
  cola: 'cola',
  kola: 'cola',
  smoothie: 'smoothie',
  smoothiji: 'smoothies',
  milkshake: 'milkshake',
  frape: 'milkshake',
  frappe: 'frappe',

  // Beer and wine
  'bezalkoholn* pivo': 'alcohol-free beer',
  'bezalkoholn* piva': 'alcohol-free beers',
  'pivo bez alkohola': 'alcohol-free beer',
  'pivo u boci': 'bottled beer',
  'piva u boci': 'bottled beers',
  'crn* pivo': 'dark beer',
  'psenicn* pivo': 'wheat beer',
  'svijetl* pivo': 'lager',
  'mal* pivo': 'beer, small',
  'velik* pivo': 'beer, large',
  'toceno pivo': 'draught beer',
  'tocena piva': 'draught beers',
  pivo: 'beer',
  piva: 'beers',
  radler: 'radler',
  cider: 'cider',
  'jabukovac*': 'cider',
  'crn* vino': 'red wine',
  'crn* vina': 'red wines',
  'domac* vino': 'house wine',
  'domac* vina': 'house wines',
  'domac* bijel* vino': 'house white wine',
  'domac* crn* vino': 'house red wine',
  'pjenusav* vino': 'sparkling wine',
  'pjenusav* vina': 'sparkling wines',
  'kuhan* vino': 'mulled wine',
  'vino na casu': 'wine by the glass',
  'vina na casu': 'wines by the glass',
  'cas* vina': 'glass of wine',
  vino: 'wine',
  vina: 'wines',
  pjenusac: 'sparkling wine',
  pjenusci: 'sparkling wines',
  sampanjac: 'champagne',
  sampanjci: 'champagne',
  rose: 'rosé',
  roze: 'rosé',
  gemist: 'white wine spritzer',
  bevanda: 'red wine with water',
  bambus: 'red wine with cola',
  'mjehuric*': 'bubbles',

  // Spirits
  'rakij*': 'rakija (fruit brandy)',
  sljivovica: 'plum brandy',
  sljiva: 'plum brandy',
  travarica: 'herb brandy',
  loza: 'grape brandy',
  lozovaca: 'grape brandy',
  medica: 'honey brandy',
  medovaca: 'honey brandy',
  viljamovka: 'pear brandy',
  visnjevac: 'sour cherry liqueur',
  orahovac: 'walnut liqueur',
  orahovica: 'walnut liqueur',
  liker: 'liqueur',
  viski: 'whisky',
  whisky: 'whisky',
  whiskey: 'whiskey',
  vodka: 'vodka',
  votka: 'vodka',
  dzin: 'gin',
  gin: 'gin',
  'gin tonic': 'gin and tonic',
  'dzin tonik': 'gin and tonic',
  rum: 'rum',
  konjak: 'cognac',
  cognac: 'cognac',
  brandy: 'brandy',
  tekila: 'tequila',
  tequila: 'tequila',
  bitter: 'bitter',

  // Fruit and flavours
  'naranc*': 'orange',
  'limun*': 'lemon',
  'limet*': 'lime',
  'jabuk*': 'apple',
  'jagod*': 'strawberry',
  'borovnic*': 'blueberry',
  'malin*': 'raspberry',
  'kupin*': 'blackberry',
  'breskv*': 'peach',
  'marelic*': 'apricot',
  'krusk*': 'pear',
  'visnj*': 'sour cherry',
  'tresnj*': 'cherry',
  'ananas*': 'pineapple',
  'banan*': 'banana',
  'grejp*': 'grapefruit',
  'grozd*': 'grape',
  'crn* ribiz*': 'blackcurrant',
  'rajcic*': 'tomato',
  'mrkv*': 'carrot',
  'cikl*': 'beetroot',
  'bazg*': 'elderflower',
  'dumbir*': 'ginger',
  'cimet*': 'cinnamon',
  'vanilij*': 'vanilla',
  'cokolad*': 'chocolate',
  'karamel*': 'caramel',
  'kokos*': 'coconut',
  'badem*': 'almond',
  'ljesnjak*': 'hazelnut',
  'orah*': 'walnut',
  orasi: 'walnuts',
  'nutell*': 'Nutella',
  'pistacij*': 'pistachio',
  'lavand*': 'lavender',
  'vocn*': 'fruit',
  voce: 'fruit',
  med: 'honey',
  meda: 'honey',
  medom: 'honey',
  'secer*': 'sugar',
  led: 'ice',
  leda: 'ice',
  ledom: 'ice',
  'slag*': 'whipped cream',
  'vrhnj*': 'cream',
  'sirup*': 'syrup',
  'zoben* mlijek*': 'oat milk',
  'bademov* mlijek*': 'almond milk',
  'sojin* mlijek*': 'soy milk',
  'kokosov* mlijek*': 'coconut milk',
  'biljn* mlijek*': 'plant-based milk',
  'mlijek*': 'milk',
  'jogurt*': 'yoghurt',

  // Food
  'sendvic*': 'sandwich',
  sendvici: 'sandwiches',
  tost: 'toasted sandwich',
  tostovi: 'toasted sandwiches',
  toast: 'toasted sandwich',
  kroasan: 'croissant',
  kroasani: 'croissants',
  croissant: 'croissant',
  pecivo: 'pastry',
  peciva: 'pastries',
  burek: 'burek',
  'strudl*': 'strudel',
  'palacink*': 'pancakes',
  'omlet*': 'omelette',
  jaja: 'eggs',
  jajima: 'eggs',
  jaje: 'egg',
  jajem: 'egg',
  'sunk*': 'ham',
  sir: 'cheese',
  sira: 'cheese',
  sirom: 'cheese',
  'prsut*': 'prosciutto',
  'tunjevin*': 'tuna',
  tuna: 'tuna',
  tunom: 'tuna',
  tune: 'tuna',
  'piletin*': 'chicken',
  'pilec*': 'chicken',
  'slanin*': 'bacon',
  'voc* salat*': 'fruit salad',
  'vocn* salat*': 'fruit salad',
  'salat*': 'salad',
  'povrc*': 'vegetables',
  'juh*': 'soup',
  pizza: 'pizza',
  burger: 'burger',
  hamburger: 'hamburger',
  pomfrit: 'fries',
  'maslin*': 'olives',
  kikiriki: 'peanuts',
  cips: 'crisps',
  kolaci: 'cakes',
  kolac: 'cake',
  torte: 'cakes',
  torta: 'cake',
  kremsnita: 'custard slice',
  kremsnite: 'custard slice',
  krafna: 'doughnut',
  krafne: 'doughnuts',
  pita: 'pie',
  'savijac*': 'strudel',
  kuglof: 'marble cake',
  cheesecake: 'cheesecake',
  brownie: 'brownie',
  muffin: 'muffin',
  keks: 'biscuit',
  keksi: 'biscuits',
  'kugl* sladoled*': 'scoop of ice cream',
  sladoledi: 'ice cream',
  'sladoled*': 'ice cream',

  // How it comes
  'topl*': 'hot',
  'vruc*': 'hot',
  'hladn*': 'cold',
  'leden*': 'iced',
  'bijel*': 'white',
  'crn*': 'black',
  'zelen*': 'green',
  'crven*': 'red',
  'zut*': 'yellow',
  'tamn*': 'dark',
  'svijetl*': 'light',
  'velik*': 'large',
  'mal*': 'small',
  'duz*': 'long',
  'dug*': 'long',
  'kratk*': 'short',
  'dupl*': 'double',
  'dvostruk*': 'double',
  'domac*': 'homemade',
  'svjez*': 'fresh',
  svjeze: 'freshly',
  'cijeden*': 'squeezed',
  'prirodn*': 'natural',
  'gaziran*': 'sparkling',
  'negaziran*': 'still',
  'bezalkoholn*': 'alcohol-free',
  'tocen*': 'draught',
  'mijesan*': 'mixed',
  'kuhan*': 'cooked',
  'tursk*': 'Turkish',
  'irsk*': 'Irish',
  'grck*': 'Greek',
  'slatk*': 'sweet',
  'slan*': 'savoury',
  'suh*': 'dry',
  'polusuh*': 'semi-dry',
  'posebn*': 'special',
  craft: 'craft',
  'u boci': '(bottle)',
  'u limenci': '(can)',
  'na casu': 'by the glass',
  'za van': 'to go',
  'za ponijeti': 'to go',
  boca: 'bottle',
  casa: 'glass',
  salica: 'cup',
  porcija: 'portion',
  komad: 'piece',
  kom: 'pc',
  i: 'and',
  ili: 'or',
};

/** Units, the same in both languages. */
const UNITS = new Set(['l', 'dl', 'cl', 'ml', 'g', 'kg']);
/** "čaj od mente" is "mint tea": what comes after "od" goes before these. */
const MADE_OF =
  /^(.*?)(juice|tea|cake|pie|ice cream|syrup|salad|soup|liqueur|nectar|strudel|smoothie)$/;
/** "sendvič sa šunkom" is "ham sandwich". */
const FILLED = /^(toasted )?sandwich$/;
const LONGEST = 4;

const words = new Map<string, string>();
/** Entries with an ending, the longest stems first ("malin*" before "mal*"). */
const stems: { readonly parts: readonly string[]; readonly english: string }[] = [];
for (const [croatian, english] of Object.entries(WORDS)) {
  if (croatian.includes('*')) stems.push({ parts: croatian.split(' '), english });
  else words.set(croatian, english);
}
const letters = (parts: readonly string[]) => parts.join('').length;
stems.sort((a, b) => letters(b.parts) - letters(a.parts));
const names = new Set(
  NAMES.split('|')
    .map((name) => fold(name))
    .filter(Boolean),
);

const fitsStem = (part: string, word: string) => {
  if (!part.endsWith('*')) return part === word;
  const stem = part.slice(0, -1);
  return word.startsWith(stem) && word.length - stem.length <= 3;
};

/** The English of these words together, if the dictionary has them. */
function lookUp(phrase: readonly string[]): string | undefined {
  const exact = words.get(phrase.join(' '));
  if (exact !== undefined) return exact;
  return stems.find(
    ({ parts }) =>
      parts.length === phrase.length && parts.every((part, i) => fitsStem(part, phrase[i] ?? '')),
  )?.english;
}

interface Translated {
  readonly text: string;
  readonly sure: boolean;
}

/** Word by word, the longest known phrase first; no word is ever dropped. */
function translateWords(tokens: readonly string[]): Translated {
  const out: string[] = [];
  let sure = true;
  for (let at = 0; at < tokens.length;) {
    const token = tokens[at] ?? '';
    if (/^[^\p{L}\p{N}]+$/u.test(token)) {
      out.push(token);
      at += 1;
      continue;
    }
    if (/^\d/.test(token) && !names.has(fold(token))) {
      out.push(token.replace(/(\d),(\d)/g, '$1.$2'));
      at += 1;
      continue;
    }
    let taken = 0;
    for (let length = Math.min(LONGEST, tokens.length - at); length > 0 && taken === 0; length--) {
      const written = tokens.slice(at, at + length);
      const phrase = written.map(fold);
      if (names.has(phrase.join(' '))) out.push(written.join(' '));
      else if (length === 1 && UNITS.has(phrase[0] ?? '')) out.push(token);
      else {
        const english = lookUp(phrase);
        if (english === undefined) continue;
        out.push(english);
      }
      taken = length;
    }
    if (taken === 0) {
      sure = false;
      out.push(token);
      taken = 1;
    }
    at += taken;
  }
  return { text: out.join(' '), sure };
}

const join = (left: Translated, right: Translated, text: string): Translated => ({
  text,
  sure: left.sure && right.sure,
});

/** "čaj od mente s medom": first what it comes with, then what it is made of. */
function translate(tokens: readonly string[]): Translated {
  const whole = tokens.map(fold);
  if (lookUp(whole) !== undefined || names.has(whole.join(' '))) return translateWords(tokens);
  const at = (found: readonly string[]) =>
    whole.findIndex((word, i) => i > 0 && i < whole.length - 1 && found.includes(word));

  const company = at(['s', 'sa', 'bez']);
  if (company > 0) {
    const without = whole[company] === 'bez';
    const left = translate(tokens.slice(0, company));
    const right = translate(tokens.slice(company + 1));
    const filled = without ? null : FILLED.exec(left.text);
    if (filled !== null) {
      return join(left, right, `${filled[1] ?? ''}${right.text} sandwich`);
    }
    return join(left, right, `${left.text} ${without ? 'without' : 'with'} ${right.text}`);
  }
  const of = at(['od']);
  if (of > 0) {
    const left = translate(tokens.slice(0, of));
    const right = translate(tokens.slice(of + 1));
    const made = MADE_OF.exec(left.text);
    // A size after it stays last: "sok od naranče 0,2 l" is "orange juice 0.2 l".
    const size = /^(.*?)((?: \d.*)?)$/.exec(right.text);
    return made === null
      ? join(left, { ...right, sure: false }, `${left.text} of ${right.text}`)
      : join(left, right, `${made[1] ?? ''}${size?.[1] ?? ''} ${made[2] ?? ''}${size?.[2] ?? ''}`);
  }
  return translateWords(tokens);
}

/** Numbers with a comma, words (with an apostrophe or a hyphen inside), any other sign. */
const TOKENS = /\d+[.,]\d+\p{L}*|[\p{L}\p{N}][\p{L}\p{N}'’]*(?:-[\p{L}\p{N}]+)*|[^\s]/gu;

/** The English name to propose for a Croatian one; null when there is nothing to read. */
export function suggestEnglishName(croatian: string): EnglishSuggestion | null {
  const tokens = croatian.match(TOKENS);
  if (tokens === null || !/\p{L}/u.test(croatian)) return null;
  const { text, sure } = translate(tokens);
  const tidy = text
    .replace(/\s+([,.;:!?)%])/g, '$1')
    .replace(/(\()\s+/g, '$1')
    .trim();
  return { text: tidy.charAt(0).toLocaleUpperCase('en') + tidy.slice(1), sure };
}

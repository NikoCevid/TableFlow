import type { IconName } from '@tableflow/ui';
import { fold } from './guest/search.ts';

/**
 * The icon in place of a picture a product does not have (A-218): what it is,
 * as its name says, else as its category does. Croatian and English, since the
 * platform writes both. The order matters: "ledeni čaj" is tea before it is
 * something cold, "pivo" goes before the bottle it comes in.
 */
const KINDS: readonly (readonly [IconName, RegExp])[] = [
  ['ice-cream', /\b(sladoled|ice cream|gelato)/],
  ['cake', /\b(kolac|tort[ae]|cheesecake|brownie|muffin|slastic|desert|dessert|cake|pita\b|pie\b)/],
  [
    'croissant',
    /\b(kroasan|croissant|peciv|krafn|burek|strudl|savijac|dorucak|palacink|breakfast|pancake)/,
  ],
  [
    'sandwich',
    /\b(sendvic|sandwich|tost|toast|burger|hamburger|panini|hran[ae]|food|grickalic|snack)/,
  ],
  ['leaf', /\b(caj|tea\b|teas\b|kamilic|matcha)/],
  ['beer', /\b(piv[oa]|pivsk|beer|radler|lager|ale\b|ozujsk|karlovack|heineken|stout|cider)/],
  [
    'wine',
    /\b(vin[oa]\b|wine|gemist|bevanda|bambus|pjenus|prosecco|sampanj|champagne|grasevin|malvazij|merlot)/,
  ],
  [
    'cocktail',
    /\b(koktel|cocktail|spritz|mojito|aperol|martini|gin\b|dzin|vodka|votka|rum\b|whisk|viski|rakij|liker|liqueur|zestok|spirits|sljivovic|travaric|pelinkovac|tekil|tequil|konjak|cognac|aperitiv)/,
  ],
  [
    'coffee',
    /\b(kav[aeu]\b|coffee|espresso|cappuccin|kapucin|macchiat|makijat|latte|nescafe|americano|cokolad|chocolate|kakao|cocoa|topl|hot drinks)/,
  ],
  ['milk', /\b(mlijek|milk|jogurt|yoghurt|frape|frappe|smoothie)/],
  ['citrus', /\b(limunad|lemonade|cijeden|squeezed|naranc|orange|juice|vocni sok|sok od)/],
  ['water', /\b(vod[ae]\b|water|jana\b|jamnic|mineraln|radensk|studen)/],
  [
    'soda',
    /\b(sok|cola\b|kola\b|fanta|sprite|cockta|schweppes|tonic|tonik|gaziran|bezalkoholn|soft drinks|red bull|energetsk|energy|cedevit|hladn|cold drinks)/,
  ],
];

const kindOf = (text: string): IconName | undefined =>
  KINDS.find(([, words]) => words.test(text))?.[0];

/** Anything the words do not tell is something to eat or drink: the plate and fork. */
export function productIcon(name: string, category: string | undefined): IconName {
  return kindOf(fold(name)) ?? kindOf(fold(category ?? '')) ?? 'offer';
}

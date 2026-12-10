import { describe, expect, it } from 'vitest';
import { suggestEnglishName } from './english-names.ts';

describe('suggestEnglishName (A-218)', () => {
  it.each([
    // Headings of a café's menu
    ['Topli napitci', 'Hot drinks'],
    ['Topli napici', 'Hot drinks'],
    ['Kave', 'Coffee'],
    ['Kave i čajevi', 'Coffee and teas'],
    ['Bezalkoholna pića', 'Soft drinks'],
    ['Gazirani sokovi', 'Fizzy drinks'],
    ['Negazirani sokovi', 'Still soft drinks'],
    ['Svježe cijeđeni sokovi', 'Freshly squeezed juices'],
    ['Vode', 'Water'],
    ['Piva', 'Beers'],
    ['Točena piva', 'Draught beers'],
    ['Craft piva', 'Craft beers'],
    ['Vina', 'Wines'],
    ['Žestoka pića', 'Spirits'],
    ['Kokteli', 'Cocktails'],
    ['Energetska pića', 'Energy drinks'],
    ['Slastice', 'Desserts'],
    ['Doručak', 'Breakfast'],
    ['Dodaci', 'Extras'],
    // Coffee and tea
    ['Espresso', 'Espresso'],
    ['Kava s mlijekom', 'Coffee with milk'],
    ['Velika kava s mlijekom', 'Large coffee with milk'],
    ['Kava sa šlagom', 'Coffee with whipped cream'],
    ['Bijela kava', 'White coffee'],
    ['Kava bez kofeina', 'Decaf coffee'],
    ['Produžena kava', 'Long coffee'],
    ['Ledena kava', 'Iced coffee'],
    ['Turska kava', 'Turkish coffee'],
    ['Topla čokolada', 'Hot chocolate'],
    ['Topla čokolada sa šlagom', 'Hot chocolate with whipped cream'],
    ['Čaj', 'Tea'],
    ['Zeleni čaj', 'Green tea'],
    ['Čaj od kamilice', 'Chamomile tea'],
    ['Čaj od mente s medom', 'Mint tea with honey'],
    ['Ledeni čaj', 'Iced tea'],
    ['Kava sa zobenim mlijekom', 'Coffee with oat milk'],
    // Water and juice
    ['Mineralna voda 0,25 l', 'Sparkling water 0.25 l'],
    ['Negazirana voda', 'Still water'],
    ['Sok od naranče', 'Orange juice'],
    ['Sok od naranče 0,2 l', 'Orange juice 0.2 l'],
    ['Cijeđena naranča', 'Fresh orange juice'],
    ['Gusti sok od breskve', 'Peach nectar'],
    ['Limunada', 'Lemonade'],
    ['Limunada s medom i đumbirom', 'Lemonade with honey and ginger'],
    // Beer, wine, spirits
    ['Točeno pivo 0,5 l', 'Draught beer 0.5 l'],
    ['Bezalkoholno pivo', 'Alcohol-free beer'],
    ['Tamno pivo', 'Dark beer'],
    ['Crno vino', 'Red wine'],
    ['Bijelo vino', 'White wine'],
    ['Domaće crno vino', 'House red wine'],
    ['Kuhano vino', 'Mulled wine'],
    ['Gemišt', 'White wine spritzer'],
    ['Bambus', 'Red wine with cola'],
    ['Šljivovica', 'Plum brandy'],
    ['Džin tonik', 'Gin and tonic'],
    // Food
    ['Sendvič sa šunkom i sirom', 'Ham and cheese sandwich'],
    ['Tost sa sirom', 'Toasted cheese sandwich'],
    ['Palačinke s Nutellom', 'Pancakes with Nutella'],
    ['Voćna salata', 'Fruit salad'],
    ['Kolač od jabuka', 'Apple cake'],
    ['Sladoled od vanilije', 'Vanilla ice cream'],
    ['Kava (velika)', 'Coffee (large)'],
  ])('%s -> %s', (croatian, english) => {
    expect(suggestEnglishName(croatian)?.text).toBe(english);
  });

  it.each([
    'Coca-Cola',
    'Coca Cola',
    'Coca-Cola Zero',
    'Fanta',
    'Jana',
    'Ožujsko',
    'Karlovačko',
    'Red Bull',
    "Jack Daniel's",
    'Plavac mali',
    'Cedevita',
  ])('%s is a name of its own and stays', (name) => {
    expect(suggestEnglishName(name)).toEqual({ text: name, sure: true });
  });

  it('a name with a size, or with a word of the menu', () => {
    expect(suggestEnglishName('Coca-Cola 0,33 l')).toEqual({
      text: 'Coca-Cola 0.33 l',
      sure: true,
    });
    expect(suggestEnglishName('Ožujsko točeno 0,5 l')?.text).toBe('Ožujsko draught 0.5 l');
    expect(suggestEnglishName('Cedevita limun')?.text).toBe('Cedevita lemon');
    expect(suggestEnglishName('Jana negazirana 0,33 l')?.text).toBe('Jana still 0.33 l');
  });

  it('a word it does not know stays as it is, and the proposal says so', () => {
    expect(suggestEnglishName('Fritule')).toEqual({ text: 'Fritule', sure: false });
    expect(suggestEnglishName('Kava s Krmpotićem')).toEqual({
      text: 'Coffee with Krmpotićem',
      sure: false,
    });
    expect(suggestEnglishName('Kava s mlijekom')?.sure).toBe(true);
  });

  it('case and missing diacritics do not matter', () => {
    expect(suggestEnglishName('KAVA S MLIJEKOM')?.text).toBe('Coffee with milk');
    expect(suggestEnglishName('caj od sipka')?.text).toBe('Rosehip tea');
  });

  it('nothing to read: no proposal', () => {
    for (const text of ['', '   ', '123', '!!!']) expect(suggestEnglishName(text)).toBeNull();
  });

  it('a long name keeps its order', () => {
    expect(suggestEnglishName('Velika kava sa zobenim mlijekom i šlagom')?.text).toBe(
      'Large coffee with oat milk and whipped cream',
    );
  });
});

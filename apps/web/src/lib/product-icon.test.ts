import { describe, expect, it } from 'vitest';
import { productIcon } from './product-icon.ts';

describe('productIcon (A-218)', () => {
  it.each([
    ['Kava s mlijekom', 'Topli napitci', 'coffee'],
    ['Espresso', undefined, 'coffee'],
    ['Topla čokolada', 'Topli napitci', 'coffee'],
    ['Čaj od mente', 'Topli napitci', 'leaf'],
    ['Ledeni čaj', 'Bezalkoholna pića', 'leaf'],
    ['Ožujsko 0,5 l', 'Piva', 'beer'],
    ['Točeno pivo', undefined, 'beer'],
    ['Gemišt', 'Ostalo', 'wine'],
    ['Crno vino', 'Vina', 'wine'],
    ['Aperol Spritz', 'Kokteli', 'cocktail'],
    ['Šljivovica', 'Žestoka pića', 'cocktail'],
    ['Jana 0,33 l', 'Vode', 'water'],
    ['Mineralna voda', undefined, 'water'],
    ['Coca-Cola', 'Gazirani sokovi', 'soda'],
    ['Limunada', 'Bezalkoholna pića', 'citrus'],
    ['Sok od naranče', 'Sokovi', 'citrus'],
    ['Sendvič sa šunkom', 'Hrana', 'sandwich'],
    ['Kroasan', 'Doručak', 'croissant'],
    ['Kolač od jabuka', 'Slastice', 'cake'],
    ['Sladoled od vanilije', 'Slastice', 'ice-cream'],
    // The name says nothing: the category does.
    ['Pan', 'Piva', 'beer'],
    ['Kuća časti', 'Kokteli', 'cocktail'],
    // English too (a guest who reads English sees the same icon).
    ['Coffee with milk', 'Hot drinks', 'coffee'],
    ['Sparkling water', 'Cold drinks', 'water'],
  ])('%s (%s) -> %s', (name, category, icon) => {
    expect(productIcon(name, category)).toBe(icon);
  });

  it('nothing to go by: the plate and fork, never an empty box', () => {
    expect(productIcon('Iznenađenje', 'Ponuda dana')).toBe('offer');
    expect(productIcon('', undefined)).toBe('offer');
  });
});

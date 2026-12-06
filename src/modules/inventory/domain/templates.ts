import type { CatalogueTemplate } from './contract.js';

/**
 * Preloaded afro-food catalogue (FE-07): common products with their usual units, so an owner can
 * add them in bulk and only type prices. Same list the PWA's demo shop uses.
 * Unit tuple: [name, factor-to-base, isDefaultSale, allowFraction]; the base unit has factor 1.
 */
type U = [name: string, factor: number, isDefaultSale?: boolean, allowFraction?: boolean];
interface Spec {
  key: string;
  name: string;
  category: string;
  base: string;
  units: U[];
}

const SPECS: Spec[] = [
  {
    key: 'garri-white',
    name: 'Garri (white)',
    category: 'Grains & flour',
    base: 'kg',
    units: [
      ['kg', 1, false, true],
      ['cup', 0.25, true],
      ['paint bucket', 4],
      ['50 kg bag', 50, false, true],
    ],
  },
  {
    key: 'rice-local',
    name: 'Rice (local)',
    category: 'Grains & flour',
    base: 'kg',
    units: [
      ['kg', 1, false, true],
      ['derica', 0.5, true],
      ['50 kg bag', 50],
    ],
  },
  {
    key: 'beans-honey',
    name: 'Honey beans (oloyin)',
    category: 'Grains & flour',
    base: 'kg',
    units: [
      ['kg', 1, false, true],
      ['derica', 0.5, true],
      ['50 kg bag', 50],
    ],
  },
  {
    key: 'egusi',
    name: 'Egusi (ground)',
    category: 'Soup ingredients',
    base: 'kg',
    units: [
      ['kg', 1, false, true],
      ['cup', 0.2, true],
    ],
  },
  {
    key: 'ogbono',
    name: 'Ogbono (ground)',
    category: 'Soup ingredients',
    base: 'kg',
    units: [
      ['kg', 1, false, true],
      ['cup', 0.2, true],
    ],
  },
  {
    key: 'crayfish',
    name: 'Crayfish (ground)',
    category: 'Soup ingredients',
    base: 'kg',
    units: [
      ['kg', 1, false, true],
      ['cup', 0.15, true],
    ],
  },
  {
    key: 'stockfish',
    name: 'Stockfish (medium)',
    category: 'Fish & meat',
    base: 'piece',
    units: [['piece', 1, true]],
  },
  {
    key: 'catfish-dried',
    name: 'Dried catfish',
    category: 'Fish & meat',
    base: 'piece',
    units: [['piece', 1, true]],
  },
  {
    key: 'palm-oil',
    name: 'Palm oil',
    category: 'Oils',
    base: 'litre',
    units: [
      ['litre', 1, false, true],
      ['75 cl bottle', 0.75, true],
      ['25 L keg', 25],
    ],
  },
  {
    key: 'yam',
    name: 'Yam (tuber)',
    category: 'Fresh produce',
    base: 'tuber',
    units: [['tuber', 1, true]],
  },
  {
    key: 'plantain',
    name: 'Plantain',
    category: 'Fresh produce',
    base: 'finger',
    units: [
      ['finger', 1, true],
      ['bunch', 20],
    ],
  },
  {
    key: 'ugu',
    name: 'Ugu leaves',
    category: 'Fresh produce',
    base: 'bunch',
    units: [['bunch', 1, true]],
  },
  {
    key: 'pepper-fresh',
    name: 'Fresh pepper (ata rodo)',
    category: 'Fresh produce',
    base: 'kg',
    units: [
      ['kg', 1, false, true],
      ['cup', 0.1, true],
    ],
  },
  {
    key: 'iru',
    name: 'Locust beans (iru)',
    category: 'Soup ingredients',
    base: 'wrap',
    units: [['wrap', 1, true]],
  },
  {
    key: 'seasoning',
    name: 'Seasoning cubes',
    category: 'Packaged',
    base: 'cube',
    units: [
      ['cube', 1],
      ['pack (100)', 100, true],
      ['carton (24 packs)', 2400],
    ],
  },
  {
    key: 'noodles',
    name: 'Instant noodles 70 g',
    category: 'Packaged',
    base: 'pack',
    units: [
      ['pack', 1, true],
      ['carton (40)', 40],
    ],
  },
  {
    key: 'semolina',
    name: 'Semolina 1 kg',
    category: 'Packaged',
    base: 'pack',
    units: [['pack', 1, true]],
  },
  {
    key: 'tomato-paste',
    name: 'Tomato paste 210 g',
    category: 'Packaged',
    base: 'tin',
    units: [
      ['tin', 1, true],
      ['carton (50)', 50],
    ],
  },
];

export function catalogueTemplates(): CatalogueTemplate[] {
  return SPECS.map((s) => ({
    key: s.key,
    name: s.name,
    category: s.category,
    units: s.units.map(([name, factor, isDefault, allowFraction]) => ({
      name,
      factor,
      isBase: name === s.base,
      isDefaultSale: isDefault === true,
      allowFraction: allowFraction === true,
    })),
  }));
}

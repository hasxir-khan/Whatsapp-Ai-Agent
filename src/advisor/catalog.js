// Keep owner-only cost and stock inputs OUT of effectiveCatalog, quotes, content
// prompts and customer tools. Join to the normalized view only at this boundary.
import { profile, business, normalizeItem, catalogItems } from '../services/profile.js';
import { fixedCatalogPrice } from '../core/pricing.js';
import { minor } from './math.js';
import { promotions } from '../playbooks/library.js';
import { detectInjection } from '../core/injection.js';
export const baseCurrency = () => business().currency || profile().currency?.base || 'PKR';
export const safeName = (s) =>
  typeof s === 'string' &&
  s.length <= 96 &&
  s.trim() &&
  !/[\n\r{}<>@|]|(?:\d[ +()-]*){7}|https?:|(?:sk-|gsk_|AIza)[A-Za-z0-9_-]{8}/i.test(s) &&
  !promotions.test(s) &&
  !detectInjection(s).found;
export function ownerCatalog() {
  return catalogItems().flatMap((raw, i) => {
    const n = normalizeItem(raw, i),
      currency = n.currency || baseCurrency();
    if (!safeName(raw.name ?? raw.title)) return [];
    const fixed = fixedCatalogPrice(raw);
    return [
      {
        name: n.name,
        id: n.id,
        currency,
        price: minor(fixed, currency),
        cost: minor(raw.cost, currency),
        stock: n.stock,
        stockInputs: raw.restock || {},
        group: raw.pricingGroup || null,
      },
    ];
  });
}
export function findItem(hint, items = ownerCatalog()) {
  const word = String(hint || '')
    .trim()
    .toLowerCase();
  // No substituting the first product for a different/missing item.
  const matches = items.filter((i) => [i.name, i.id].some((v) => String(v).toLowerCase() === word));
  return matches.length === 1 ? matches[0] : !word && items.length === 1 ? items[0] : null;
}

// Edit the actual row, never join private costs or stock back by name or by
// position in a textarea. Two services can have the same display name. Keep
// untouched price aliases/ranges (including a one-sided quote) byte-for-byte.
const priceKeys = ['price', 'amount', 'fee', 'min', 'max', 'priceMin', 'priceMax', 'from', 'to'];
function priceLabel(item) {
  const fixed = item.price ?? item.amount ?? item.fee;
  if (fixed != null) return String(fixed);
  const lo = item.min ?? item.priceMin ?? item.from,
    hi = item.max ?? item.priceMax ?? item.to;
  return lo == null && hi == null ? '' : `${lo ?? ''}–${hi ?? ''}`;
}
export function catalogEditor(items, { editable, el }) {
  const root = el('div', { id: 'wizard-catalog' });
  const list = el('div');
  root.append(list);
  const readers = new WeakMap();
  const add = (original = {}) => {
    const row = el('fieldset'),
      fields = {};
    list.append(row);
    row.append(el('legend', { text: original.name || 'New item' }));
    const field = (key, label, initial = '') => {
      const input = el('input', { type: 'text', disabled: !editable });
      input.value = initial ?? '';
      fields[key] = input;
      row.append(el('label', {}, [label, input]));
    };
    field('name', 'Item name', original.name);
    field('price', 'List price or range', priceLabel(original));
    fields.price.oninput = () => {
      const value = fields.price.value.trim();
      const decimalOrRange = /^(?:\d+(?:\.\d+)?(?:\s*[-–]\s*(?:\d+(?:\.\d+)?)?)?|[-–]\s*\d+(?:\.\d+)?)$/;
      fields.price.setCustomValidity(
        !value || value === priceLabel(original) || decimalOrRange.test(value)
          ? ''
          : 'Enter a decimal list price or a range, e.g. 12.50–15.00.',
      );
    };
    field('currency', 'Currency (blank uses business currency)', original.currency);
    field('note', 'Note', original.note);
    if (editable) {
      field('cost', 'Unit cost (owner only, optional)', original.cost);
      const btn = (text, onclick) => el('button', { type: 'button', text, onclick });
      row.append(
        el('div', { class: 'row' }, [
          btn('Move up', () => {
            if (row.previousElementSibling) list.insertBefore(row, row.previousElementSibling);
          }),
          btn('Remove item', () => row.remove()),
        ]),
      );
    }
    readers.set(row, () => {
      const item = { ...original };
      for (const k of ['name', 'currency', 'note', 'cost']) {
        if (!fields[k]) continue;
        const value = fields[k].value.trim();
        if (value !== String(original[k] ?? '')) {
          if (value) item[k] = k === 'currency' ? value.toUpperCase() : value;
          else delete item[k];
        }
      }
      const price = fields.price.value.trim();
      if (price !== priceLabel(original)) {
        for (const k of priceKeys) delete item[k];
        const range = /^(\d+(?:\.\d+)?)?\s*[-–]\s*(\d+(?:\.\d+)?)?$/.exec(price);
        if (range) {
          if (range[1]) item.min = range[1];
          if (range[2]) item.max = range[2];
        } else if (price) item.price = price;
      }
      return item;
    });
  };
  items.forEach(add);
  if (editable)
    root.append(el('button', { type: 'button', text: 'Add product or service', onclick: () => add() }));
  return { root, read: () => Array.from(list.children, (row) => readers.get(row)()) };
}

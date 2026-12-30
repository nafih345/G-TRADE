// Colours for Add Multiple Items → Product information → Color.
//
// There is no colour table: a product stores its colour as text, and the list to pick from is the
// same local list Add New Product maintains (LS_KEYS.color). Colours already used by products come
// from the server, so one added on another PC is offered here too. Taking a colour off the list only
// archives it (it can be restored); products and past purchases keep their colour text.
//
// The colours picked for the product live in the generator's `axes` as the 'color' axis, so variant
// generation, SKUs, templates and drafts work exactly as they do for every other attribute.
import { LS_KEYS, readList, writeList, DEFAULT_COLORS } from '../productAttributeOptions';
import { uniqueValues } from './variantUtils';

export const COLOUR = 'color';
export const MAX_COLOUR_LENGTH = 100; // Product.color

const same = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
const has = (list, name) => list.some(x => same(x, name));

export const cleanColour = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_COLOUR_LENGTH);

// { options, archived }. `used` = [{ name, count }] from the server ([] until it answers).
export const readColours = (used = []) => {
  const list = readList(LS_KEYS.color, DEFAULT_COLORS);
  const hidden = readList(LS_KEYS.hiddenColors, []);
  const options = uniqueValues([...list, ...used.map(u => u.name).filter(n => !has(hidden, n))]);
  return { options, archived: uniqueValues(hidden).filter(n => !has(options, n)) };
};

// The spelling to use for a typed colour: "black" → the existing "Black". A new one is saved to the
// list; an archived one comes back.
export const addColour = (typed, used = []) => {
  const name = cleanColour(typed);
  if (!name) return '';
  const { options, archived } = readColours(used);
  const known = options.find(o => same(o, name));
  if (known) return known;
  const back = archived.find(o => same(o, name)) || name;
  writeList(LS_KEYS.color, [back, ...readList(LS_KEYS.color, DEFAULT_COLORS)]);
  writeList(LS_KEYS.hiddenColors, readList(LS_KEYS.hiddenColors, []).filter(x => !same(x, back)));
  return back;
};

export const archiveColour = (name) => {
  writeList(LS_KEYS.color, readList(LS_KEYS.color, DEFAULT_COLORS).filter(x => !same(x, name)));
  writeList(LS_KEYS.hiddenColors, uniqueValues([...readList(LS_KEYS.hiddenColors, []), name]));
};

// ---------------------------------------------------------------- the colour axis

export const colourValues = (axes) => axes.find(a => a.key === COLOUR)?.values || [];
export const otherAxes = (axes) => axes.filter(a => a.key !== COLOUR);

// Colour leads on a new product (BASE-BLK-M); on a saved one it goes last, so the SKU order of the
// variants it already has does not change.
export const withColours = (axes, values, { append = false } = {}) => {
  const axis = { key: COLOUR, values: uniqueValues(values) };
  if (axes.some(a => a.key === COLOUR)) return axes.map(a => (a.key === COLOUR ? { ...a, values: axis.values } : a));
  return append ? [...axes, axis] : [axis, ...axes];
};

// Replace the generator's own attributes, leaving colour where it stands.
export const withOtherAxes = (axes, others) => {
  const at = axes.findIndex(a => a.key === COLOUR);
  if (at < 0) return others;
  const next = [...others];
  next.splice(Math.min(at, next.length), 0, axes[at]);
  return next;
};

// What variants are generated from: colour only counts while its field is shown.
export const generationAxes = (axes, colourShown) => (colourShown ? axes : otherAxes(axes));

// Forget the colours picked on screen; those of the product's saved variants stay.
export const withoutPickedColours = (axes, rows) => (axes.some(a => a.key === COLOUR)
  ? withColours(axes, rows.filter(r => r.id).map(r => r.attributes?.color || '')) : axes);

// Generated, unsaved rows whose colour is no longer selected (or the Color field is hidden).
export const staleColourRows = (rows, axes, colourShown) => {
  const wanted = colourShown ? colourValues(axes) : [];
  return rows.filter(r => !r.id && r._generated && r.attributes?.color && !has(wanted, r.attributes.color)).length;
};

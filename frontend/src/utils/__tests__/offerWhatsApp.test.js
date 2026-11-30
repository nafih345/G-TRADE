// Run: npm run test:offer-whatsapp   (Node's built-in test runner)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildOfferMessage, discountPercent, displayPhone, normaliseTypedPhone, personalise, shareableOffers, whatsappLink,
} from '../offerWhatsApp.js';

const frame = {
  id: 'a', scope: 'PRODUCT', product_name: 'RB2140 Black', retail_price: 8990, offer_price: 6743,
  tag: 'Festival Offer', state: 'RUNNING', end_date: '2026-12-15',
};
const category = { id: 'b', scope: 'CATEGORY', category_name: 'Sunglasses', offer_price: null, tag: 'Festival Offer', state: 'RUNNING' };

test('discount percent rounds down and ignores non-discounts', () => {
  assert.equal(discountPercent(8990, 6743), 24);
  assert.equal(discountPercent(1000, 500), 50);
  assert.equal(discountPercent(1000, 1200), null);
  assert.equal(discountPercent(0, 100), null);
  assert.equal(discountPercent(1000, null), null);
});

test('only running and upcoming offers are shareable', () => {
  const rows = [frame, { ...frame, id: 'x', state: 'EXPIRED' }, { ...frame, id: 'y', state: 'PAUSED' }, { ...frame, id: 'z', state: 'SCHEDULED' }];
  assert.deepEqual(shareableOffers(rows).map((o) => o.id), ['a', 'z']);
});

test('the message shows MRP, offer price, discount and validity', () => {
  const msg = buildOfferMessage([frame, category], { name: 'G Opticals', phone: '0484 123456' });
  assert.match(msg, /G Opticals – Festival Offer/);
  assert.match(msg, /RB2140 Black/);
  assert.match(msg, /~.*8,990.*~/);
  assert.match(msg, /Offer .*6,743/);
  assert.match(msg, /24% OFF/);
  assert.match(msg, /15-12-2026/);
  assert.match(msg, /Offer on all Sunglasses/);
  assert.match(msg, /0484 123456/);
  assert.match(msg, /\{name\}/);
  assert.doesNotMatch(msg, /\n\n\n/);
});

test('personalise uses the first name, or a neutral greeting', () => {
  assert.equal(personalise('Hi {name},', 'ANIL kumar'), 'Hi Anil,');
  assert.equal(personalise('Hi {name},', ''), 'Hi there,');
});

test('wa.me link carries the number and encoded text', () => {
  assert.equal(whatsappLink('919847012345', 'Hi & bye'), 'https://wa.me/919847012345?text=Hi%20%26%20bye');
  assert.equal(whatsappLink('', 'x'), 'https://wa.me/?text=x');
});

test('typed numbers follow the store calling code, same as the server', () => {
  assert.equal(normaliseTypedPhone('98470 12345', '91'), '919847012345');
  assert.equal(normaliseTypedPhone('098470 12345', '91'), '919847012345');
  assert.equal(normaliseTypedPhone('+971 50 123 4567', '91'), '971501234567');
  assert.equal(normaliseTypedPhone('919847012345', '91'), '919847012345');
  assert.equal(normaliseTypedPhone('123', '91'), '');
  assert.equal(displayPhone('919847012345', '91'), '+91 98470 12345');
});

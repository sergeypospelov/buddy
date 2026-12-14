import assert from 'node:assert/strict';
import test from 'node:test';

import { partnerById, partners } from '../app/partners.ts';

test('offers distinct characters with names, descriptions and avatars', () => {
  assert.ok(partners.length >= 2);
  assert.equal(new Set(partners.map((partner) => partner.name)).size, partners.length);
  assert.equal(new Set(partners.map((partner) => partner.description)).size, partners.length);
  assert.equal(new Set(partners.map((partner) => partner.avatar)).size, partners.length);
});

test('falls back to the default partner for an unknown id', () => {
  assert.equal(partnerById('buddy').name, 'Buddy');
});

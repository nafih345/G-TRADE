import test from 'node:test';
import assert from 'node:assert/strict';
import { canClientOp, canOpenClientManagement, clientAccess, isDifferentUser, toggleOperation } from '../clientAccess.js';

const cm = (operations, extra = {}) => ({ role: 'CASHIER', client_management: { operations, owner: false, main_pc: true, manage_subscription: false, open_workspace: false, ...extra } });

test('Client Management shows only with an operation from the server', () => {
  assert.equal(canOpenClientManagement(null), false);
  assert.equal(canOpenClientManagement({ role: 'SUPER_ADMIN' }), false);   // the role alone is not enough
  assert.equal(canOpenClientManagement(cm([])), false);
  assert.equal(canOpenClientManagement(cm(['view'])), true);
  assert.equal(canClientOp(cm(['view']), 'users'), false);
  assert.equal(canClientOp(cm(['view', 'users']), 'users'), true);
});

test('a profile cached by an older version: platform owner keeps the console', () => {
  const a = clientAccess({ is_platform_admin: true });
  assert.equal(a.operations.length, 4);
  assert.equal(a.manageSubscription, true);
});

test('subscription management needs the main PC as well as the owner', () => {
  assert.equal(clientAccess(cm(['view'], { owner: true, main_pc: false })).manageSubscription, false);
  assert.equal(clientAccess(cm(['view'], { owner: true, manage_subscription: true })).manageSubscription, true);
});

test('view comes with every operation and removing it removes all', () => {
  assert.deepEqual(toggleOperation([], 'users', true), ['view', 'users']);
  assert.deepEqual(toggleOperation(['view', 'users'], 'users', false), ['view']);
  assert.deepEqual(toggleOperation(['view', 'users', 'data'], 'view', false), []);
});

test('switching users is noticed; the same user or a first sign-in is not a switch', () => {
  assert.equal(isDifferentUser('a', { id: 'b' }), true);
  assert.equal(isDifferentUser('a', { id: 'a' }), false);
  assert.equal(isDifferentUser(null, { id: 'b' }), false);
});

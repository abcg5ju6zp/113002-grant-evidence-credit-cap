'use strict';

const assert = require('node:assert/strict');
const { join } = require('node:path');
const { test } = require('node:test');
const { SettlementRegistry, loadRegistry } = require('./settlement.cjs');

const directory = join(__dirname, 'records');

function registry() {
  return loadRegistry(directory);
}

test('shared window sees only occupancy, never amounts or names', () => {
  const settlement = registry();
  assert.deepEqual(settlement.inspectSharedWindow({ alias: 'west-42' }), {
    available: true,
    status: 'open',
  });
  const serialised = JSON.stringify(settlement.inspectSharedWindow({ alias: 'east-52' }));
  assert.ok(!/g-b|b2|37|amount|person/.test(serialised));
});

test('two applications for the same contribution: only the qualified one wins', () => {
  const settlement = registry();
  const first = settlement.submit({ claim: 'cost-a', requestId: 'req-1', party: 'uni-a', amount: 120 });
  assert.equal(first.outcome, 'submitted');

  // Both applicants are qualified on their own side, but the same
  // contribution certificate may only be settled once.
  const second = settlement.submit({ claim: 'cost-b', requestId: 'req-2', party: 'uni-b', amount: 90 });
  assert.equal(second.outcome, 'blocked');
  assert.equal(second.reason, 'occupied-by-valid-claim');

  // The losing applicant cannot see the other side's amount or receipt.
  assert.deepEqual(settlement.getReceipt(first.receipt, { party: 'uni-b' }), { found: false });

  assert.deepEqual(settlement.inspectSharedWindow({ alias: 'east-42' }), {
    available: false,
    status: 'occupied',
  });
});

test('a retransmitted request returns the original result', () => {
  const settlement = registry();
  const first = settlement.submit({ claim: 'cost-a', requestId: 'same', party: 'uni-a' });
  const again = settlement.submit({ claim: 'cost-a', requestId: 'same', party: 'uni-a' });
  assert.deepEqual(again, first);
  assert.equal(first.receipt, again.receipt);

  // Even without a request id the claim's own live receipt is returned.
  const retried = settlement.submit({ claim: 'cost-a', party: 'uni-a' });
  assert.equal(retried.receipt, first.receipt);
});

test('authority is checked through verified person mapping and per-fund grants', () => {
  const settlement = registry();
  // b2 belongs to uni-b but is not linked to the authorised person s2? It is
  // linked: b-rep links b2/s2, so g-b is allowed.
  assert.equal(settlement.submit({ claim: 'cost-b', requestId: 'req-b', party: 'uni-b' }).outcome, 'submitted');

  // A party cannot report a fund it holds no grant for.
  const other = registry();
  const wrong = other.submit({ claim: 'cost-a', requestId: 'req-x', party: 'uni-b', at: 10 });
  assert.equal(wrong.outcome, 'rejected');
  assert.equal(wrong.reason, 'representative-not-valid');
});

test('expired authority does not settle', () => {
  const settlement = registry();
  settlement.advanceTo(80);
  const result = settlement.submit({ claim: 'cost-a', requestId: 'late', party: 'uni-a' });
  assert.equal(result.outcome, 'rejected');
  assert.equal(result.reason, 'representative-not-valid');
});

test('a revoked unpaid item releases the certificate to the other channel', () => {
  const settlement = registry();
  const claimed = settlement.submit({ claim: 'cost-a', requestId: 'a1', party: 'uni-a' });
  assert.equal(claimed.outcome, 'submitted');

  const receipt = settlement.getReceipt(claimed.receipt, { party: 'uni-a' });
  assert.equal(receipt.receipt.status, 'submitted');
  // Another party cannot read it.
  assert.deepEqual(settlement.getReceipt(claimed.receipt, { party: 'uni-b' }), { found: false });

  settlement.revoke(claimed.receipt, { party: 'uni-a' });

  // The other party still needs its own qualified authority for its own claim.
  const takeover = settlement.submit({ claim: 'cost-b', requestId: 'b1', party: 'uni-b' });
  assert.equal(takeover.outcome, 'submitted');
  assert.deepEqual(settlement.inspectSharedWindow({ alias: 'west-42' }), {
    available: false,
    status: 'occupied',
  });
});

test('a paid item cannot be revoked and stays on its original basis', () => {
  const settlement = registry();
  const claimed = settlement.submit({ claim: 'cost-a', requestId: 'p', party: 'uni-a' });
  settlement.markPaid(claimed.receipt, { party: 'uni-a', amount: 55 });
  assert.throws(() => settlement.revoke(claimed.receipt, { party: 'uni-a' }), /not-revocable/);
  const receipt = settlement.getReceipt(claimed.receipt, { party: 'uni-a' }).receipt;
  assert.equal(receipt.status, 'paid');
  assert.equal(receipt.amount, 55);
});

test('a corrected alias re-points submissions and opens review on paid items', () => {
  const settlement = registry();
  // Independent paid item east-52 exists from the fixture.
  assert.deepEqual(settlement.inspectSharedWindow({ alias: 'east-52' }), {
    available: false,
    status: 'settled',
  });

  const correction = settlement.correctMapping({
    alias: 'east-42',
    prior: 'evt-42',
    current: 'evt-52',
    at: 70,
    issuer: 'reg-7',
  });
  assert.ok(correction.affected.length > 0);

  // Both the original and corrected certificates are disputed.
  assert.equal(settlement.inspectSharedWindow({ alias: 'west-42' }).status, 'needs_review');
  assert.equal(settlement.inspectSharedWindow({ alias: 'east-52' }).status, 'needs_review');

  // A new application for either certificate is blocked while disputed.
  const blocked = settlement.submit({ claim: 'cost-a', requestId: 'after-correction', party: 'uni-a' });
  assert.equal(blocked.outcome, 'blocked');
  assert.equal(blocked.reason, 'disputed');
});

test('review of a correction restores or moves the paid basis', () => {
  const settlement = registry();
  // The fixture correction (east-42 -> evt-52 at minute 65) comes due; the
  // paid independent item keeps its original basis and opens review.
  settlement.advanceTo(65);
  const paid = settlement.getReceipt('seed-paid-independent', { party: 'uni-b' });
  assert.equal(paid.receipt.status, 'pending_review');
  assert.equal(paid.receipt.correction.status, 'open');
  assert.equal(paid.receipt.amount, undefined);
  assert.equal(settlement.inspectSharedWindow({ alias: 'east-52' }).status, 'needs_review');

  settlement.resolveReview('seed-paid-independent', { decision: 'upheld' });
  const upheld = settlement.getReceipt('seed-paid-independent', { party: 'uni-b' }).receipt;
  assert.equal(upheld.status, 'paid');
  assert.match(upheld.outcome, /paid_/);
  // The review no longer disputes the corrected certificate.
  assert.notEqual(settlement.inspectSharedWindow({ alias: 'east-52' }).status, 'needs_review');
});

test('a rejected correction puts the paid item back on its original basis', () => {
  const settlement = registry();
  settlement.advanceTo(65);
  assert.equal(settlement.getReceipt('seed-paid-independent', { party: 'uni-b' }).receipt.status,
    'pending_review');
  settlement.resolveReview('seed-paid-independent', { decision: 'reinstated' });
  const receipt = settlement.getReceipt('seed-paid-independent', { party: 'uni-b' }).receipt;
  assert.equal(receipt.status, 'paid');
  assert.equal(receipt.outcome, 'paid');
  assert.equal(receipt.certificate, 'reg-7:cert-b');
});

test('the applicant view reports what is missing and what blocks a retry', () => {
  const settlement = registry();
  const openView = settlement.describeClaim('cost-a', { party: 'a1' });
  assert.equal(openView.retryable, true);
  assert.deepEqual(openView.missing, []);

  settlement.submit({ claim: 'cost-a', requestId: 'v1', party: 'uni-a' });
  settlement.submit({ claim: 'cost-b', requestId: 'v2', party: 'uni-b' });
  const blockedView = settlement.describeClaim('cost-b', { party: 'b2' });
  assert.equal(blockedView.blockedBy, 'valid-claim');
  assert.equal(blockedView.retryable, false);
  assert.equal(blockedView.releasedBy, 'revocation');
  assert.deepEqual(blockedView.reasons, ['occupied-by-valid-claim']);

  // Another party cannot see this application.
  assert.throws(() => settlement.describeClaim('cost-b', { party: 'a1' }), /unknown-claim/);
});

test('the applicant view names the missing proof when the certificate is gone', () => {
  const settlement = new SettlementRegistry({
    representatives: [
      { id: 'r-a', issuer: 'uni-a', subject: 'a1', person: 's1', fund: 'g-a', until: 80 },
    ],
    evidence: [],
    claims: [
      { id: 'cost-a', fund: 'g-a', evidence: 'lost-42', state: 'draft', submitted_by: 'a1' },
    ],
  });
  const view = settlement.describeClaim('cost-a', { party: 'a1' });
  assert.deepEqual(view.missing, ['valid-certificate']);
  assert.equal(view.retryable, false);
  assert.deepEqual(view.reasons, ['unknown-certificate']);
});

test('one campus alias confirmed by two issuers is ambiguous until the application names its issuer', () => {
  const settlement = new SettlementRegistry({
    representatives: [
      { id: 'r-a', issuer: 'uni-a', subject: 'a1', person: 's1', fund: 'g-a', until: 80 },
      { id: 'r-b', issuer: 'uni-b', subject: 'b2', person: 's2', fund: 'g-b', until: 85 },
    ],
    evidence: [
      { id: 'cert-a', issuer: 'uni-a', original: 'evt-42', aliases: ['shared-42'], max_claims: 1 },
      { id: 'cert-b', issuer: 'uni-b', original: 'evt-52', aliases: ['shared-42'], max_claims: 1 },
    ],
    claims: [
      { id: 'cost-a', fund: 'g-a', evidence: 'shared-42', state: 'draft', submitted_by: 'a1' },
      { id: 'cost-b', fund: 'g-b', evidence: 'shared-42', state: 'draft', submitted_by: 'b2' },
    ],
  });

  const ambiguous = settlement.submit({ claim: 'cost-a', requestId: 'amb', party: 'uni-a' });
  assert.equal(ambiguous.outcome, 'ambiguous');

  const resolved = settlement.submit({
    claim: 'cost-a', requestId: 'amb-2', party: 'uni-a', certificateIssuer: 'uni-a',
  });
  assert.equal(resolved.outcome, 'submitted');

  // Same alias, different issuer: a different contribution, still usable.
  assert.deepEqual(
    settlement.inspectSharedWindow({ alias: 'shared-42', certificateIssuer: 'uni-b' }),
    { available: true, status: 'open' },
  );
  const other = settlement.submit({
    claim: 'cost-b', requestId: 'amb-3', party: 'uni-b', certificateIssuer: 'uni-b',
  });
  assert.equal(other.outcome, 'submitted');

  // Without the issuer the shared window cannot tell which one is meant.
  assert.deepEqual(settlement.inspectSharedWindow({ alias: 'shared-42' }), {
    available: false,
    reason: 'issuer-ambiguous',
  });
});

test('the applicant view clears once the blocking item is revoked', () => {
  const settlement = registry();
  const claimed = settlement.submit({ claim: 'cost-a', requestId: 'hold', party: 'uni-a' });
  const blocked = settlement.describeClaim('cost-b', { party: 'b2' });
  assert.equal(blocked.blockedBy, 'valid-claim');
  assert.equal(blocked.retryable, false);

  settlement.revoke(claimed.receipt, { party: 'uni-a' });

  const open = settlement.describeClaim('cost-b', { party: 'b2' });
  assert.equal(open.blockedBy, undefined);
  assert.equal(open.retryable, true);

  const takeover = settlement.submit({ claim: 'cost-b', requestId: 'after-revoke', party: 'uni-b' });
  assert.equal(takeover.outcome, 'submitted');
});

test('a paid item is not silently released while its correction is under review', () => {
  const settlement = registry();
  const claimed = settlement.submit({ claim: 'cost-a', requestId: 'pay', party: 'uni-a' });
  settlement.markPaid(claimed.receipt, { party: 'uni-a', amount: 70 });

  settlement.correctMapping({ alias: 'east-42', prior: 'evt-42', current: 'evt-52', at: 70, issuer: 'reg-7' });

  const view = settlement.describeClaim('cost-a', { party: 'a1' });
  assert.equal(view.blockedBy, 'disputed');
  assert.equal(view.retryable, false);
  assert.equal(view.correction.status, 'open');

  // Neither certificate can be picked up by another application.
  const blocked = settlement.submit({ claim: 'cost-b', requestId: 'sneak', party: 'uni-b' });
  assert.equal(blocked.outcome, 'blocked');
  assert.equal(blocked.reason, 'disputed');

  settlement.resolveReview(claimed.receipt, { decision: 'upheld' });
  const moved = settlement.getReceipt(claimed.receipt, { party: 'uni-a' }).receipt;
  // The corrected certificate (evt-52) already carries the independent paid
  // item, so it stays under review rather than double-booking it.
  assert.equal(moved.status, 'pending_review');
  assert.equal(moved.correction.status, 'open');
  assert.equal(moved.disputed, undefined);
});

test('an upheld correction moves a paid item to a free corrected certificate', () => {
  const settlement = new SettlementRegistry({
    representatives: [
      { id: 'r-a', issuer: 'uni-a', subject: 'a1', person: 's1', fund: 'g-a', until: 80 },
    ],
    evidence: [
      { id: 'cert-a', issuer: 'reg-7', original: 'evt-42', aliases: ['west-42'], max_claims: 1 },
      { id: 'cert-c', issuer: 'reg-7', original: 'evt-62', aliases: ['south-62'], max_claims: 1 },
    ],
    claims: [
      { id: 'cost-a', fund: 'g-a', evidence: 'west-42', state: 'draft', submitted_by: 'a1' },
    ],
  });
  const claimed = settlement.submit({ claim: 'cost-a', requestId: 'move', party: 'uni-a' });
  settlement.markPaid(claimed.receipt, { party: 'uni-a', amount: 70 });

  settlement.correctMapping({ alias: 'west-42', prior: 'evt-42', current: 'evt-62', at: 70, issuer: 'reg-7' });
  assert.equal(settlement.getReceipt(claimed.receipt, { party: 'uni-a' }).receipt.status, 'pending_review');
  // Both the prior and corrected certificates are disputed until review ends.
  assert.equal(settlement.inspectSharedWindow({ alias: 'west-42' }).status, 'needs_review');
  assert.equal(settlement.inspectSharedWindow({ alias: 'south-62' }).status, 'needs_review');

  settlement.resolveReview(claimed.receipt, { decision: 'upheld' });
  const moved = settlement.getReceipt(claimed.receipt, { party: 'uni-a' }).receipt;
  assert.equal(moved.status, 'paid');
  assert.equal(moved.outcome, 'paid_amended');
  assert.equal(moved.original_certificate, 'reg-7:cert-a');
  assert.equal(moved.certificate, 'reg-7:cert-c');
  assert.equal(settlement.inspectSharedWindow({ alias: 'south-62' }).status, 'settled');
});

test('a context-only certificate never settles a contribution', () => {
  const settlement = new SettlementRegistry({
    representatives: [
      { id: 'r-a', issuer: 'uni-a', subject: 'a1', person: 's1', fund: 'g-a', until: 80 },
    ],
    evidence: [
      { id: 'cert-a', issuer: 'reg-7', original: 'evt-42', aliases: ['ctx-42'], max_claims: 0 },
    ],
    claims: [
      { id: 'cost-a', fund: 'g-a', evidence: 'ctx-42', state: 'draft', submitted_by: 'a1' },
    ],
  });
  const result = settlement.submit({ claim: 'cost-a', requestId: 'ctx', party: 'uni-a' });
  assert.equal(result.outcome, 'blocked');
  assert.equal(result.reason, 'context-only');
});

test('the fixture shipment is read from the record directory', () => {
  const settlement = new SettlementRegistry();
  assert.deepEqual(settlement.checkAvailability('never-seen'), {
    available: false,
    reason: 'unknown-certificate',
  });
});

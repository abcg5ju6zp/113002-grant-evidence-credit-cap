'use strict';

const { readSource } = require('./inventory.cjs');

const SUBMITTED = 'submitted';
const PAID = 'paid';
const REVOKED = 'revoked';
const REJECTED = 'rejected';
const BLOCKED = 'blocked';
const PENDING_REVIEW = 'pending_review';

const OUTCOME_SUBMITTED = 'submitted';
const OUTCOME_PAID = 'paid';
const OUTCOME_BLOCKED = 'blocked';
const OUTCOME_REJECTED = 'rejected';
const OUTCOME_AMBIGUOUS = 'ambiguous';
const OUTCOME_NEEDS_REVIEW = 'needs_review';

const WINDOW_OPEN = 'open';
const WINDOW_SETTLED = 'settled';
const WINDOW_OCCUPIED = 'occupied';
const WINDOW_REVIEW = 'needs_review';

/** Which institution settles which funding channel. */
const FUND_CHANNELS = {
  'g-a': 'uni-a',
  'g-b': 'uni-b',
};

function text(value) {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function minute(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function refOf(certificate) {
  return `${certificate.issuer}:${certificate.id}`;
}

function sorted(records) {
  return [...records].sort((left, right) => left.at - right.at || left.seq - right.seq);
}

/**
 * Cross-institution settlement registry.
 *
 * Party-scoped reads only return the caller's own applications. The shared
 * window answers whether a contribution certificate is already taken and
 * whether it is still usable, and never exposes amounts, person names or
 * unpublished settlement content.
 */
class SettlementRegistry {
  #certificates = new Map(); // certificate id -> evidence record
  #aliasIndex = new Map(); // alias/original -> Map(issuer -> Set(certificate id))
  #amendments = [];
  #representatives = [];
  #claims = new Map();
  #receipts = new Map();
  #dedupe = new Map();
  #seq = 0;
  #events = [];

  constructor({ representatives = [], evidence = [], claims = [] } = {}) {
    for (const representative of representatives) {
      if (text(representative?.id) === undefined) continue;
      this.#representatives.push({
        ...representative,
        until: minute(representative.until),
      });
    }

    for (const record of evidence) {
      if (text(record?.alias) !== undefined) {
        this.#amendments.push({
          id: text(record.id) ?? `amend-${this.#amendments.length + 1}`,
          issuer: text(record.issuer),
          alias: record.alias,
          prior: text(record.prior),
          current: text(record.current),
          at: minute(record.at) ?? 0,
          seq: this.#amendments.length,
          applied: false,
          decision: undefined,
        });
      } else if (text(record?.id) !== undefined) {
        this.#certificates.set(record.id, {
          ...record,
          aliases: [...new Set(Array.isArray(record.aliases)
            ? record.aliases.filter((alias) => text(alias) !== undefined)
            : [])],
        });
      }
    }
    this.#amendments.sort((left, right) => left.at - right.at || left.seq - right.seq);
    this.#buildIndex();

    let seedClock = 0;
    for (const claim of claims) {
      if (text(claim?.id) === undefined) continue;
      const seedAt = claim.state === PAID ? (minute(claim.paid_at) ?? 0) : 0;
      seedClock = Math.max(seedClock, seedAt);
      // A paid item keeps the mapping that stood when it was paid, even if a
      // correction has since been recorded.
      const resolved = claim.state === PAID
        ? this.#resolveHistorical(claim.evidence, seedAt, text(claim.declared_issuer))
        : this.#resolveAlias(claim.evidence, seedAt, text(claim.declared_issuer));
      const record = {
        id: claim.id,
        fund: claim.fund,
        evidenceAlias: claim.evidence,
        submittedBy: claim.submitted_by,
        declaredIssuer: text(claim.declared_issuer),
        certificate: resolved.status === 'resolved' ? resolved.ref : undefined,
        original: resolved.status === 'resolved' ? resolved.original : undefined,
        state: claim.state === PAID ? PAID : claim.state,
        paidAt: claim.state === PAID ? seedAt : undefined,
        disputedAt: undefined,
      };
      this.#claims.set(record.id, record);
      if (claim.state === PAID && resolved.status === 'resolved') {
        this.#seedPaidReceipt(record, resolved, seedAt);
      }
    }
    if (seedClock > 0) this.#events.push(seedClock);
    // Historical corrections that came due before the seed clock still apply
    // to historical paid items, keeping them on their original basis.
    this.#sweep(this.#clock());
  }

  static fromDirectory(directory, options = {}) {
    return new SettlementRegistry({
      representatives: readSource(`${directory}/representatives.json`),
      evidence: readSource(`${directory}/evidence.json`),
      claims: readSource(`${directory}/claims.json`),
      ...options,
    });
  }

  // --- certificate identity ---------------------------------------------------

  #buildIndex() {
    this.#aliasIndex.clear();
    for (const certificate of this.#certificates.values()) {
      for (const alias of [certificate.original, ...certificate.aliases]) {
        this.#addAlias(alias, certificate);
      }
    }
  }

  #addAlias(alias, certificate) {
    if (!this.#aliasIndex.has(alias)) this.#aliasIndex.set(alias, new Map());
    const byIssuer = this.#aliasIndex.get(alias);
    if (!byIssuer.has(certificate.issuer)) byIssuer.set(certificate.issuer, new Set());
    byIssuer.get(certificate.issuer).add(certificate.id);
  }

  #certificateByOriginal(original, issuer) {
    const candidates = [...this.#certificates.values()]
      .filter((certificate) => certificate.original === original && (!issuer || certificate.issuer === issuer))
      .sort((left, right) => left.id.localeCompare(right.id));
    return candidates[0];
  }

  #refOfOriginal(original) {
    const certificate = this.#certificateByOriginal(original);
    return certificate === undefined ? undefined : refOf(certificate);
  }

  /**
   * Resolve a campus alias to the certificate its issuing party confirmed.
   * Aliases declared by more than one party are ambiguous and require the
   * applicant to name the issuing party; a correction record re-points the
   * alias to the confirmed original number.
   *
   * `honourCorrection: false` reads the historical mapping (as it stood at
   * `at`), which is how paid items keep their original basis.
   */
  #resolveAlias(alias, at = 0, declaredIssuer, { honourCorrection = true } = {}) {
    if (text(alias) === undefined) return { status: 'unknown', reason: 'unknown-certificate' };
    const byIssuer = this.#aliasIndex.get(alias);
    if (!byIssuer) return { status: 'unknown', reason: 'unknown-certificate' };

    let entries = [...byIssuer.entries()];
    if (declaredIssuer !== undefined) {
      entries = entries.filter(([issuer]) => issuer === declaredIssuer);
      if (entries.length === 0) return { status: 'unknown', reason: 'issuer-does-not-own-alias' };
    }
    if (entries.length > 1) return { status: OUTCOME_AMBIGUOUS, reason: 'issuer-ambiguous' };

    const [issuer, ids] = entries[0];
    if (issuer === undefined || ids.size > 1) return { status: OUTCOME_AMBIGUOUS, reason: 'alias-ambiguous' };

    const [certificateId] = ids;
    const certificate = this.#certificates.get(certificateId);
    const amendment = honourCorrection ? this.#amendmentFor(alias, certificate, at) : undefined;
    let original = certificate.original;
    let target = certificate;
    if (amendment) {
      original = amendment.current;
      target = this.#certificateByOriginal(original, issuer) ?? this.#certificateByOriginal(original);
      if (!target) return { status: 'superseded', reason: 'corrected-target-missing' };
    }
    return {
      status: 'resolved',
      ref: refOf(target),
      certificateId: target.id,
      original,
      issuer: target.issuer,
      correctedBy: amendment?.id,
    };
  }

  #resolveHistorical(alias, at, declaredIssuer) {
    return this.#resolveAlias(alias, at, declaredIssuer, { honourCorrection: false });
  }

  #amendmentFor(alias, certificate, at) {
    const applicable = this.#amendments.filter((amendment) => amendment.alias === alias
      && amendment.prior === certificate.original
      && amendment.decision !== 'reinstated'
      && at >= amendment.at
      && (amendment.issuer === undefined || amendment.issuer === certificate.issuer));
    return applicable.length === 0 ? undefined : applicable[applicable.length - 1];
  }

  #amendmentById(id) {
    return this.#amendments.find((amendment) => amendment.id === id);
  }

  #isDisputedOriginal(original, at = this.#clock()) {
    if (original === undefined) return false;
    return this.#amendments.some((amendment) => amendment.decision === undefined
      && amendment.at <= at
      && (amendment.prior === original || amendment.current === original));
  }

  // --- authority --------------------------------------------------------------

  #partyFor(claim) {
    const mapped = FUND_CHANNELS[claim.fund];
    if (mapped !== undefined) return mapped;
    const issuers = new Set(this.#representatives
      .filter((representative) => representative.fund === claim.fund)
      .map((representative) => representative.issuer)
      .filter((issuer) => issuer !== undefined));
    return issuers.size === 1 ? [...issuers][0] : undefined;
  }

  /**
   * Whether `party` may report `subject` against `fund` at `at`. Campus ids
   * are joined through the verified person mapping supplied by the partner
   * universities; authority for a fund is granted separately by each
   * institution. The expiry minute itself is outside the valid period.
   */
  #authorised(fund, subject, party, at) {
    if (party === undefined || subject === undefined) return false;
    const persons = this.#personClass(subject);
    return this.#representatives.some((representative) => representative.fund === fund
      && representative.issuer === party
      && (persons.has(representative.subject) || persons.has(representative.person))
      && (representative.until === undefined || at < representative.until));
  }

  /**
   * Verified identity closure: a local subject and the person it maps to are
   * the same person, and that person's ids at other campuses join as well.
   */
  #personClass(subject) {
    const ids = new Set([subject]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const representative of this.#representatives) {
        const subjectId = text(representative.subject);
        const personId = text(representative.person);
        if (subjectId !== undefined && ids.has(subjectId) && personId !== undefined && !ids.has(personId)) {
          ids.add(personId);
          changed = true;
        } else if (personId !== undefined && ids.has(personId) && subjectId !== undefined && !ids.has(subjectId)) {
          ids.add(subjectId);
          changed = true;
        }
      }
    }
    return ids;
  }

  // --- time -------------------------------------------------------------------

  #clock() {
    return this.#events.length === 0 ? 0 : Math.max(...this.#events);
  }

  /** Move the registry clock forward, applying corrections that have come due. */
  advanceTo(value) {
    const at = minute(value);
    if (at === undefined) throw new Error('invalid-time');
    if (at > this.#clock()) this.#events.push(at);
    this.#sweep(this.#clock());
    return this.#clock();
  }

  #sweep(now) {
    for (const amendment of this.#amendments) {
      if (amendment.applied || amendment.at > now) continue;
      this.#applyAmendment(amendment);
    }
  }

  #applyAmendment(amendment) {
    amendment.applied = true;
    for (const receipt of sorted([...this.#receipts.values()])) {
      if (receipt.original !== amendment.prior && receipt.original !== amendment.current) continue;
      if (receipt.status !== PAID && receipt.status !== SUBMITTED) continue;
      // A later correction on the same basis wins; do not replace an open
      // correction with an older one.
      if (receipt.correction?.status === 'open' && receipt.correction.at > amendment.at) continue;
      receipt.correction = {
        amendment: amendment.id,
        prior: amendment.prior,
        current: amendment.current,
        at: amendment.at,
        status: 'open',
      };
      // Only an item on the prior basis would move; an item already on the
      // corrected certificate keeps it.
      if (receipt.original === amendment.prior) {
        receipt.replacedBy = this.#refOfOriginal(amendment.current);
      }
      receipt.disputed = true;
      if (receipt.status === PAID) {
        receipt.status = PENDING_REVIEW;
        receipt.outcome = OUTCOME_NEEDS_REVIEW;
        receipt.reviewRequestedAt = amendment.at;
        const claim = this.#claims.get(receipt.claimId);
        if (claim) claim.disputedAt = amendment.at;
      } else {
        // An unpaid item is not settled automatically and not released; it
        // stays disputed until the review decides.
        receipt.outcome = OUTCOME_BLOCKED;
        receipt.reason = 'disputed';
      }
    }
  }

  // --- receipts ---------------------------------------------------------------

  #seedPaidReceipt(claim, resolved, at) {
    const receipt = {
      receiptId: `seed-${claim.id}`,
      claimId: claim.id,
      submittedBy: claim.submittedBy,
      party: this.#partyFor(claim),
      fund: claim.fund,
      evidenceAlias: claim.evidenceAlias,
      certificate: resolved.ref,
      original: resolved.original,
      originalCertificate: resolved.ref,
      amount: undefined,
      at,
      paidAt: at,
      status: PAID,
      outcome: OUTCOME_PAID,
      seq: 0,
    };
    this.#receipts.set(receipt.receiptId, receipt);
  }

  #newReceipt(fields) {
    const receipt = {
      receiptId: `rcpt-${++this.#seq}`,
      seq: this.#seq,
      amount: undefined,
      ...fields,
    };
    this.#receipts.set(receipt.receiptId, receipt);
    return receipt;
  }

  #active(receipt) {
    return receipt.status === SUBMITTED || receipt.status === PAID || receipt.status === PENDING_REVIEW;
  }

  #usage(certificate, exceptReceipt) {
    return [...this.#receipts.values()].filter((receipt) => receipt.receiptId !== exceptReceipt
      && receipt.certificate === certificate
      && this.#active(receipt));
  }

  #receiptView(receipt) {
    return {
      receipt: receipt.receiptId,
      claim: receipt.claimId,
      fund: receipt.fund,
      certificate: receipt.certificate,
      status: receipt.status,
      outcome: receipt.outcome ?? receipt.status,
      ...(receipt.reason === undefined ? {} : { reason: receipt.reason }),
      ...(receipt.amount === undefined ? {} : { amount: receipt.amount }),
      ...(receipt.originalCertificate === undefined ? {} : { original_certificate: receipt.originalCertificate }),
      ...(receipt.replacedBy === undefined ? {} : { replaced_by: receipt.replacedBy }),
      ...(receipt.correction === undefined ? {} : { correction: { ...receipt.correction } }),
    };
  }

  // --- submission -------------------------------------------------------------

  /**
   * Submit an application. `requestId` (or `idempotencyKey`) makes a
   * retransmission return the original result. `party` names the funding
   * channel institution chosen in the application.
   */
  submit(application) {
    const key = text(application?.requestId) ?? text(application?.idempotencyKey);
    if (key !== undefined && this.#dedupe.has(key)) return this.#dedupe.get(key);
    const result = this.#apply(application);
    if (key !== undefined) this.#dedupe.set(key, result);
    return result;
  }

  #apply(application) {
    const claimId = text(application?.claim);
    const claim = claimId === undefined ? undefined : this.#claims.get(claimId);
    if (!claim) return { ok: false, error: 'unknown-claim' };
    const at = minute(application?.at) ?? this.#clock();
    if (at > this.#clock()) this.#events.push(at);
    this.#sweep(at);

    if (claim.state === REVOKED) {
      return { ok: false, error: 'claim-revoked' };
    }

    // A retransmission without an idempotency key still resolves to the
    // original receipt instead of creating a second settlement.
    const existing = this.#ownOpenReceipt(claim.id);
    if (existing) return this.#result(existing);

    const issuer = text(application?.certificateIssuer) ?? claim.declaredIssuer;
    const resolved = this.#resolveAlias(claim.evidenceAlias, at, issuer);
    const party = text(application?.party) ?? this.#partyFor(claim);
    const amount = application?.amount;

    if (resolved.status !== 'resolved') {
      const receipt = this.#newReceipt({
        claimId: claim.id,
        submittedBy: claim.submittedBy,
        party,
        fund: claim.fund,
        evidenceAlias: claim.evidenceAlias,
        certificate: resolved.ref ?? claim.certificate,
        original: claim.original,
        at,
        status: BLOCKED,
        outcome: resolved.status === OUTCOME_AMBIGUOUS ? OUTCOME_AMBIGUOUS : OUTCOME_BLOCKED,
        reason: resolved.reason,
      });
      return this.#result(receipt);
    }

    if (!this.#authorised(claim.fund, claim.submittedBy, party, at)) {
      const receipt = this.#newReceipt({
        claimId: claim.id,
        submittedBy: claim.submittedBy,
        party,
        fund: claim.fund,
        evidenceAlias: claim.evidenceAlias,
        certificate: resolved.ref,
        original: resolved.original,
        at,
        status: REJECTED,
        outcome: OUTCOME_REJECTED,
        reason: 'representative-not-valid',
      });
      return this.#result(receipt);
    }

    const receipt = this.#newReceipt({
      claimId: claim.id,
      submittedBy: claim.submittedBy,
      party,
      fund: claim.fund,
      evidenceAlias: claim.evidenceAlias,
      certificate: resolved.ref,
      original: resolved.original,
      amount: amount === undefined ? undefined : amount,
      at,
      status: SUBMITTED,
      outcome: OUTCOME_SUBMITTED,
    });

    if (amount !== undefined && (!Number.isFinite(amount) || amount <= 0)) {
      receipt.status = REJECTED;
      receipt.outcome = OUTCOME_REJECTED;
      receipt.reason = 'invalid-amount';
      return this.#result(receipt);
    }

    const evidence = this.#certificates.get(resolved.certificateId);
    const others = this.#usage(resolved.ref, receipt.receiptId);

    // An alias mapping the issuer has called into question is disputed even
    // before the correction review closes; nothing may quietly settle on it.
    const pendingCorrection = resolved.correctedBy !== undefined
      && this.#amendmentById(resolved.correctedBy)?.decision === undefined;
    if (pendingCorrection
      || this.#isDisputedOriginal(resolved.original, at)
      || others.some((other) => other.status === PENDING_REVIEW || other.disputed)) {
      receipt.status = BLOCKED;
      receipt.outcome = OUTCOME_BLOCKED;
      receipt.reason = 'disputed';
      return this.#result(receipt);
    }

    if (others.length > 0) {
      receipt.status = BLOCKED;
      receipt.outcome = OUTCOME_BLOCKED;
      receipt.reason = evidence?.max_claims === 0 ? 'context-only' : 'occupied-by-valid-claim';
      return this.#result(receipt);
    }

    // A certificate whose issuer allows no claims is context only: it can be
    // looked at but never settles a contribution.
    if (evidence?.max_claims === 0) {
      receipt.status = BLOCKED;
      receipt.outcome = OUTCOME_BLOCKED;
      receipt.reason = 'context-only';
      return this.#result(receipt);
    }

    // Another side may be about to settle a receipt we cannot see from this
    // party context; sharing the window keeps the outcome consistent.
    return this.#result(receipt);
  }

  #result(receipt) {
    const settled = receipt.status === SUBMITTED || receipt.status === PAID
      || receipt.status === PENDING_REVIEW;
    return {
      ok: settled,
      outcome: receipt.outcome,
      receipt: receipt.receiptId,
      claim: receipt.claimId,
      ...(receipt.reason === undefined ? {} : { reason: receipt.reason }),
    };
  }

  /** The claim's own live receipt, used to make a retransmission idempotent. */
  #ownOpenReceipt(claimId) {
    const receipts = sorted([...this.#receipts.values()]
      .filter((receipt) => receipt.claimId === claimId && this.#active(receipt)));
    return receipts[receipts.length - 1];
  }

  // --- settlement and release -------------------------------------------------

  #partyScoped(receipt, party) {
    return party !== undefined && receipt.party === party;
  }

  markPaid(receiptId, { party, amount } = {}) {
    const receipt = this.#receipts.get(receiptId);
    if (!receipt || !this.#partyScoped(receipt, party)) throw new Error('not-found');
    const at = this.#clock();
    if (!this.#authorised(receipt.fund, receipt.submittedBy, party, at)) throw new Error('not-authorised');
    if (receipt.status !== SUBMITTED) throw new Error('not-settleable');
    if (receipt.disputed || this.#isDisputedOriginal(receipt.original, at)) throw new Error('disputed');
    if (amount !== undefined) {
      if (!Number.isFinite(amount) || amount <= 0) throw new Error('invalid-amount');
      receipt.amount = amount;
    }
    receipt.status = PAID;
    receipt.outcome = OUTCOME_PAID;
    receipt.paidAt = at;
    receipt.originalCertificate = receipt.certificate;
    const claim = this.#claims.get(receipt.claimId);
    if (claim) {
      claim.state = PAID;
      claim.paidAt = at;
    }
    return { found: true, receipt: this.#receiptView(receipt) };
  }

  /**
   * An authorised representative withdraws an unpaid settlement. The
   * certificate is then free for a legitimately qualified other channel;
   * paid items cannot be released this way.
   */
  revoke(receiptId, { party, reason } = {}) {
    const receipt = this.#receipts.get(receiptId);
    if (!receipt) throw new Error('unknown-receipt');
    if (receipt.status === PAID || receipt.status === PENDING_REVIEW) throw new Error('not-revocable');
    if (receipt.status !== SUBMITTED) throw new Error('not-revocable');
    if (!this.#partyScoped(receipt, party)) throw new Error('not-found');
    const at = this.#clock();
    if (!this.#authorised(receipt.fund, receipt.submittedBy, party, at)) throw new Error('not-authorised');
    receipt.status = REVOKED;
    receipt.outcome = REVOKED;
    receipt.revokedAt = at;
    receipt.reason = text(reason) ?? 'revoked-by-representative';
    if (receipt.correction?.status === 'open') {
      // The open correction is closed for this item, but the certificate
      // stays disputed until the issuer's review finishes.
      receipt.correction = { ...receipt.correction, status: 'cancelled', decision: 'cancelled' };
    }
    receipt.disputed = false;
    const claim = this.#claims.get(receipt.claimId);
    if (claim) {
      claim.state = REVOKED;
      claim.revokedAt = at;
    }
    return { found: true, receipt: this.#receiptView(receipt) };
  }

  // --- corrections and review -------------------------------------------------

  /**
   * The issuing party corrects an alias mapping. Affected paid settlements
   * keep their original basis and gain an open correction status; both the
   * original and corrected certificates are disputed until review closes.
   */
  correctMapping({ alias, prior, current, at, issuer } = {}) {
    if (text(alias) === undefined || text(prior) === undefined || text(current) === undefined) {
      throw new Error('invalid-correction');
    }
    const when = minute(at) ?? this.#clock();
    const amendment = {
      id: `amend-live-${this.#amendments.length + 1}`,
      issuer: text(issuer),
      alias,
      prior,
      current,
      at: when,
      seq: this.#amendments.length,
      applied: false,
      decision: undefined,
    };
    this.#amendments.push(amendment);
    this.#amendments.sort((left, right) => left.at - right.at || left.seq - right.seq);
    if (when > this.#clock()) this.#events.push(when);
    this.#applyAmendment(amendment);
    const affected = [...this.#receipts.values()]
      .filter((receipt) => receipt.correction?.amendment === amendment.id)
      .map((receipt) => receipt.receiptId);
    return { amendment: amendment.id, affected };
  }

  /**
   * Close a correction review. `upheld` accepts the correction (items on the
   * prior certificate move to the corrected one), `reinstated` rejects it
   * (the original basis stands). Only a paid item under review may be
   * decided; unpaid disputed items follow the decision without being moved.
   */
  resolveReview(receiptId, { decision } = {}) {
    const target = this.#receipts.get(receiptId);
    if (!target) throw new Error('unknown-receipt');
    if (target.status !== PENDING_REVIEW || target.correction?.status !== 'open') {
      throw new Error('not-under-review');
    }
    if (decision !== 'upheld' && decision !== 'reinstated') throw new Error('invalid-decision');
    const amendment = this.#amendmentById(target.correction.amendment);
    if (!amendment) throw new Error('unknown-correction');
    this.#closeCorrection(amendment, decision);
    return { found: true, receipt: this.#receiptView(this.#receipts.get(receiptId)) };
  }

  /**
   * Close a correction review by its record id. Useful when the correction
   * touches no paid item, so there is no receipt to pass in.
   */
  resolveCorrection(amendmentId, { decision } = {}) {
    const amendment = this.#amendmentById(amendmentId);
    if (!amendment) throw new Error('unknown-correction');
    if (amendment.decision !== undefined) throw new Error('already-reviewed');
    if (decision !== 'upheld' && decision !== 'reinstated') throw new Error('invalid-decision');
    this.#closeCorrection(amendment, decision);
    return { amendment: amendmentId, decision, affected: this.#affectedBy(amendment) };
  }

  #affectedBy(amendment) {
    return sorted([...this.#receipts.values()]
      .filter((receipt) => receipt.correction?.amendment === amendment.id)
      .map((receipt) => receipt.receiptId));
  }

  #closeCorrection(amendment, decision) {
    amendment.decision = decision;
    const affected = sorted([...this.#receipts.values()]
      .filter((receipt) => receipt.correction?.amendment === amendment.id));

    for (const receipt of affected) {
      receipt.reviewedAt = this.#clock();
      receipt.correction = { ...receipt.correction, status: decision, decision };
      receipt.disputed = false;
      if (receipt.status !== PENDING_REVIEW) {
        if (receipt.status === REVOKED) {
          // Revoked before review closed; the resolution is recorded, the
          // certificate is released only after this point.
          continue;
        }
        // Unpaid item: never moved or released silently. If its basis stands
        // it becomes normal again; otherwise it is explicitly closed with the
        // reason, and only then can the freed certificate be re-applied for.
        if (decision === 'reinstated') {
          receipt.status = SUBMITTED;
          receipt.outcome = OUTCOME_SUBMITTED;
          delete receipt.reason;
        } else {
          receipt.status = BLOCKED;
          receipt.outcome = OUTCOME_BLOCKED;
          receipt.reason = 'certificate-corrected';
        }
        continue;
      }
      if (decision === 'reinstated') {
        receipt.status = PAID;
        receipt.outcome = OUTCOME_PAID;
        receipt.replacedBy = undefined;
        const claim = this.#claims.get(receipt.claimId);
        if (claim) claim.disputedAt = undefined;
      } else if (receipt.original === amendment.prior) {
        // Move the original basis to the corrected certificate, keeping the
        // prior basis visible for audit.
        const corrected = this.#certificateByOriginal(amendment.current, receipt.certificate?.split(':')[0]);
        const target = corrected ? refOf(corrected) : receipt.certificate;
        const clash = [...this.#receipts.values()].some((other) => other.receiptId !== receipt.receiptId
          && other.certificate === target
          && this.#active(other));
        if (clash) {
          // The corrected certificate is already in use by another valid
          // settlement: do not silently double-book; keep the item under
          // review for a human decision.
          receipt.status = PENDING_REVIEW;
          receipt.outcome = OUTCOME_NEEDS_REVIEW;
          receipt.correction = { ...receipt.correction, status: 'open' };
          receipt.disputed = true;
          continue;
        }
        receipt.originalCertificate = receipt.certificate;
        receipt.certificate = target;
        receipt.original = amendment.current;
        receipt.replacedBy = undefined;
        receipt.status = PAID;
        receipt.outcome = 'paid_amended';
        const claim = this.#claims.get(receipt.claimId);
        if (claim) {
          claim.certificate = receipt.certificate;
          claim.original = receipt.original;
          claim.disputedAt = undefined;
        }
      } else {
        // The item was already settled against the corrected certificate.
        receipt.status = PAID;
        receipt.outcome = 'paid_confirmed';
        receipt.replacedBy = undefined;
        const claim = this.#claims.get(receipt.claimId);
        if (claim) claim.disputedAt = undefined;
      }
    }
  }

  // --- shared window ----------------------------------------------------------

  #windowStatus(certificate, original, at = this.#clock()) {
    if (this.#isDisputedOriginal(original, at)) return WINDOW_REVIEW;
    const users = this.#usage(certificate);
    if (users.some((receipt) => receipt.status === PENDING_REVIEW || receipt.disputed)) return WINDOW_REVIEW;
    if (users.some((receipt) => receipt.status === PAID)) return WINDOW_SETTLED;
    if (users.length > 0) return WINDOW_OCCUPIED;
    return WINDOW_OPEN;
  }

  /**
   * The narrow shared window. It only answers whether the same contribution
   * is already taken and whether it is still usable: no amounts, no person
   * names, no unpublished settlement content.
   */
  inspectSharedWindow(query = {}) {
    const claim = text(query.claim) === undefined ? undefined : this.#claims.get(query.claim);
    const alias = text(query.alias) ?? text(query.certificate) ?? claim?.evidenceAlias;
    if (alias === undefined) throw new Error('unknown-certificate');
    const at = this.#clock();
    this.#sweep(at);
    const resolved = this.#resolveAlias(alias, at, text(query.certificateIssuer) ?? claim?.declaredIssuer);
    if (resolved.status !== 'resolved') {
      return { available: false, reason: resolved.reason };
    }
    const status = this.#windowStatus(resolved.ref, resolved.original, at);
    return { available: status === WINDOW_OPEN, status };
  }

  /** Boolean-only helper for the shared window. */
  checkAvailability(alias) {
    return this.inspectSharedWindow({ alias });
  }

  /**
   * A redacted cross-party view of one claim's settlement progress. Keyed by
   * a claim the caller's party may see, so neither party can look up the
   * other side's receipt: the other side is only ever an opaque status.
   */
  describeSharedClaim(claimId, { party } = {}) {
    const claim = this.#claims.get(claimId);
    if (!claim) throw new Error('unknown-claim');
    if (party !== undefined && !this.#visibleTo(claim, party)) throw new Error('unknown-claim');
    return this.inspectSharedWindow({ claim: claim.id });
  }

  /** Alias kept for callers that call the shared window `query`. */
  query(query) {
    return this.inspectSharedWindow(query);
  }

  // --- party-scoped reads -----------------------------------------------------

  #visibleTo(claim, party) {
    return party === undefined || party === claim.submittedBy || party === this.#partyFor(claim);
  }

  /**
   * Result of a submission. Scoped to the calling institution: another party
   * receives an opaque not-found rather than the other side's settlement.
   */
  getReceipt(receiptId, { party } = {}) {
    const receipt = this.#receipts.get(receiptId);
    if (!receipt) return { found: false };
    const claim = this.#claims.get(receipt.claimId);
    if (!claim || !this.#visibleTo(claim, party)) return { found: false };
    return { found: true, receipt: this.#receiptView(receipt) };
  }

  /**
   * The party's own application view: which proof is still missing, whether
   * a valid other use is in the way, what would release it and whether a
   * retry can succeed right now.
   */
  describeClaim(claimId, { party } = {}) {
    const claim = this.#claims.get(claimId);
    if (!claim) throw new Error('unknown-claim');
    if (party !== undefined && party !== claim.submittedBy) throw new Error('unknown-claim');
    const at = this.#clock();
    this.#sweep(at);
    const view = {
      claim: claim.id,
      fund: claim.fund,
      state: claim.state,
    };

    if (claim.state === REVOKED) {
      return { ...view, retryable: false, reasons: ['claim-revoked'], retryAt: null };
    }

    const resolved = this.#resolveAlias(claim.evidenceAlias, at, claim.declaredIssuer);
    if (resolved.status === 'unknown' || resolved.status === 'superseded') {
      return { ...view, missing: ['valid-certificate'], retryable: false, reasons: [resolved.reason], retryAt: null };
    }
    if (resolved.status === OUTCOME_AMBIGUOUS) {
      return { ...view, missing: ['issuer-confirmation'], retryable: false, reasons: [resolved.reason], retryAt: null };
    }

    const own = this.#ownOpenReceipt(claim.id);
    if (own?.correction?.status === 'open') {
      return {
        ...view,
        state: own.status,
        receipt: own.receiptId,
        blockedBy: 'disputed',
        retryable: false,
        reasons: ['correction-under-review'],
        retryAt: null,
        releasedBy: 'review',
        correction: { ...own.correction },
      };
    }

    if (this.#isDisputedOriginal(resolved.original, at)) {
      return {
        ...view,
        blockedBy: 'disputed',
        retryable: false,
        reasons: ['disputed'],
        retryAt: null,
        releasedBy: 'review',
      };
    }

    const others = this.#usage(resolved.ref, own?.receiptId);
    if (others.some((other) => other.status === PENDING_REVIEW || other.disputed)) {
      return {
        ...view,
        blockedBy: 'disputed',
        retryable: false,
        reasons: ['disputed'],
        retryAt: null,
        releasedBy: 'review',
      };
    }
    const evidence = [...this.#certificates.values()].find((certificate) => refOf(certificate) === resolved.ref);
    if (others.length > 0) {
      const limit = evidence?.max_claims === 0;
      const paidOccupant = others.some((other) => other.status === PAID);
      return {
        ...view,
        blockedBy: limit ? 'certificate-limit' : 'valid-claim',
        retryable: false,
        reasons: [limit ? 'context-only' : 'occupied-by-valid-claim'],
        retryAt: null,
        releasedBy: limit ? null : paidOccupant ? 'correction-or-review' : 'revocation',
      };
    }

    if (own) {
      return {
        ...view,
        state: own.status,
        receipt: own.receiptId,
        retryable: true,
        reasons: [],
        retryAt: at,
      };
    }

    return { ...view, missing: [], retryable: true, reasons: [], retryAt: at };
  }
}

function loadRegistry(directory) {
  return SettlementRegistry.fromDirectory(directory);
}

module.exports = {
  SettlementRegistry,
  loadRegistry,
  FUND_CHANNELS,
  STATES: { SUBMITTED, PAID, REVOKED, REJECTED, BLOCKED, PENDING_REVIEW },
};

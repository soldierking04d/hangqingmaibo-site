/**
 * PayoutCheck Core Reconciliation Engine (Pure Integer-Cents — Zero Floating-Point Drift)
 * Reconciles Shopify Payout CSV batches against Bank Statement Deposit CSV rows.
 */

export function dollarsToCents(raw) {
  if (raw === null || raw === undefined) return 0;
  const cleaned = String(raw).replace(/[$,\s]/g, '').trim();
  if (!cleaned) return 0;
  const neg = cleaned.startsWith('-');
  const abs = neg ? cleaned.slice(1) : cleaned;
  const [wholeStr, fracStr = ''] = abs.split('.');
  const whole = Number.parseInt(wholeStr || '0', 10);
  const frac = Number.parseInt((fracStr + '00').slice(0, 2), 10);
  if (!Number.isFinite(whole) || !Number.isFinite(frac)) {
    throw new Error(`Invalid currency amount: "${raw}"`);
  }
  const cents = whole * 100 + frac;
  return neg ? -cents : cents;
}

export function centsToDollars(cents) {
  const neg = cents < 0;
  const abs = Math.abs(Math.round(cents));
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, '0');
  return `${neg ? '-' : ''}$${whole.toLocaleString('en-US')}.${frac}`;
}

export function parseCsv(csvText) {
  const lines = String(csvText || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return [];
  const splitRow = (line) => {
    const cols = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (ch === ',' && !inQuotes) {
        cols.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    cols.push(cur.trim());
    return cols;
  };
  const headers = splitRow(lines[0]).map((h) => h.toLowerCase().replace(/\s+/g, '_'));
  return lines.slice(1).map((line) => {
    const vals = splitRow(line);
    const obj = {};
    headers.forEach((h, idx) => { obj[h] = vals[idx] ?? ''; });
    return obj;
  });
}

function daysBetween(dateA, dateB) {
  const a = Date.parse(dateA);
  const b = Date.parse(dateB);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 999;
  return Math.round((b - a) / 86_400_000);
}

export function reconcilePayouts({ shopifyCsv, bankCsv, asOfDate = new Date().toISOString().slice(0, 10), maxArrivalDays = 5 }) {
  const rawPayouts = parseCsv(shopifyCsv);
  const rawBank = parseCsv(bankCsv);

  // 1. Parse Shopify payouts with strict integer-cent conservation check
  const payouts = rawPayouts.map((r, i) => {
    const grossCents = dollarsToCents(r.gross ?? r.charges ?? r.sales ?? 0);
    const refundsCents = dollarsToCents(r.refunds ?? 0);
    const feesCents = dollarsToCents(r.fees ?? 0);
    const chargebacksCents = dollarsToCents(r.chargebacks ?? r.disputes ?? 0);
    const adjustmentsCents = dollarsToCents(r.adjustments ?? 0);
    const reportedNetCents = r.net !== undefined && r.net !== ''
      ? dollarsToCents(r.net)
      : grossCents + refundsCents + feesCents + chargebacksCents + adjustmentsCents;
    const computedNetCents = grossCents + refundsCents + feesCents + chargebacksCents + adjustmentsCents;
    const internalLedgerDiffCents = r.gross ? reportedNetCents - computedNetCents : 0;

    return {
      payoutId: r.payout_id || r.id || `PO-${i + 1}`,
      payoutDate: r.payout_date || r.date || '',
      status: String(r.status || 'paid').toLowerCase(),
      grossCents,
      refundsCents,
      feesCents,
      chargebacksCents,
      adjustmentsCents,
      netCents: reportedNetCents,
      internalLedgerDiffCents,
    };
  });

  // 2. Parse Bank deposits and flag exact duplicate bank rows (idempotency check)
  const seenBankIds = new Set();
  const seenSignatures = new Set();
  const duplicateDeposits = [];
  const uniqueBank = [];

  rawBank.forEach((r, i) => {
    const txId = r.tx_id || r.id || `BK-${i + 1}`;
    const depositDate = r.deposit_date || r.date || '';
    const amountCents = dollarsToCents(r.amount ?? r.credit ?? 0);
    const description = r.description || r.memo || '';
    const sig = `${depositDate}|${amountCents}|${description.toLowerCase()}`;

    const entry = { txId, depositDate, amountCents, description, matchedPayoutId: null };
    if (seenBankIds.has(txId) || seenSignatures.has(sig)) {
      duplicateDeposits.push({
        ...entry,
        reason: seenBankIds.has(txId) ? `Duplicate bank tx_id (${txId})` : 'Duplicate same-day identical deposit amount & memo',
      });
    } else {
      seenBankIds.add(txId);
      seenSignatures.add(sig);
      uniqueBank.push(entry);
    }
  });

  // 3. Deterministic Pass 1: Exact net-cents match within arrival window [-1 .. +maxArrivalDays]
  const matched = [];
  const pendingSettlement = [];
  const amountMismatches = [];
  const missingPayouts = [];
  const unmatchedPayouts = [];

  for (const p of payouts) {
    if (['in_transit', 'scheduled', 'pending'].includes(p.status)) {
      pendingSettlement.push({
        ...p,
        reason: `Shopify payout status is "${p.status}" (in normal settlement window)`,
      });
      continue;
    }

    const exactIdx = uniqueBank.findIndex(
      (b) => !b.matchedPayoutId && b.amountCents === p.netCents && daysBetween(p.payoutDate, b.depositDate) >= -1 && daysBetween(p.payoutDate, b.depositDate) <= maxArrivalDays
    );
    if (exactIdx >= 0) {
      uniqueBank[exactIdx].matchedPayoutId = p.payoutId;
      matched.push({
        payoutId: p.payoutId,
        payoutDate: p.payoutDate,
        bankTxId: uniqueBank[exactIdx].txId,
        depositDate: uniqueBank[exactIdx].depositDate,
        amountCents: p.netCents,
        arrivalLagDays: daysBetween(p.payoutDate, uniqueBank[exactIdx].depositDate),
      });
    } else {
      unmatchedPayouts.push(p);
    }
  }

  // 4. Deterministic Pass 2: Date-window near match -> AMOUNT_MISMATCH (fee / FX / reserve deduction)
  for (const p of unmatchedPayouts) {
    const nearIdx = uniqueBank.findIndex(
      (b) =>
        !b.matchedPayoutId &&
        daysBetween(p.payoutDate, b.depositDate) >= 0 &&
        daysBetween(p.payoutDate, b.depositDate) <= maxArrivalDays &&
        Math.abs(b.amountCents - p.netCents) <= Math.max(50_000, Math.round(Math.abs(p.netCents) * 0.15))
    );
    if (nearIdx >= 0) {
      const b = uniqueBank[nearIdx];
      b.matchedPayoutId = p.payoutId;
      const diffCents = b.amountCents - p.netCents;
      amountMismatches.push({
        payoutId: p.payoutId,
        payoutDate: p.payoutDate,
        bankTxId: b.txId,
        depositDate: b.depositDate,
        expectedCents: p.netCents,
        actualCents: b.amountCents,
        diffCents,
        likelyCause: diffCents < 0
          ? 'Bank deposit lower than expected — inspect unrecorded fee, chargeback hold, reserve, or FX spread'
          : 'Bank deposit higher than expected — inspect bundled adjustment or unrecorded refund reversal',
      });
    } else {
      const ageDays = daysBetween(p.payoutDate, asOfDate);
      if (ageDays <= 3 && ageDays >= 0) {
        pendingSettlement.push({
          ...p,
          reason: `Paid ${ageDays}d ago — still inside standard 3-business-day ACH/bank clearing window`,
        });
      } else {
        missingPayouts.push({
          ...p,
          ageDays,
          reason: `Settled ${ageDays} days ago on Shopify (${p.payoutDate}) with NO matching bank deposit`,
        });
      }
    }
  }

  const unexplainedBankDeposits = uniqueBank.filter((b) => !b.matchedPayoutId);

  const expectedSettledCents = payouts.reduce((s, p) => s + p.netCents, 0);
  const matchedBankCents = matched.reduce((s, m) => s + m.amountCents, 0) + amountMismatches.reduce((s, m) => s + m.actualCents, 0);
  const pendingCents = pendingSettlement.reduce((s, p) => s + p.netCents, 0);
  const missingCents = missingPayouts.reduce((s, p) => s + p.netCents, 0);
  const mismatchDiffCents = amountMismatches.reduce((s, m) => s + m.diffCents, 0);
  const duplicateCents = duplicateDeposits.reduce((s, d) => s + d.amountCents, 0);
  const unexplainedBankCents = unexplainedBankDeposits.reduce((s, b) => s + b.amountCents, 0);
  const totalNeedsReviewCents = Math.abs(missingCents) + Math.abs(mismatchDiffCents) + Math.abs(duplicateCents) + Math.abs(unexplainedBankCents);

  return {
    asOfDate,
    summary: {
      totalPayoutBatches: payouts.length,
      totalBankRows: rawBank.length,
      expectedSettledCents,
      expectedSettled: centsToDollars(expectedSettledCents),
      matchedBankCents,
      matchedBank: centsToDollars(matchedBankCents),
      pendingCents,
      pending: centsToDollars(pendingCents),
      missingCents,
      missing: centsToDollars(missingCents),
      mismatchDiffCents,
      mismatchDiff: centsToDollars(mismatchDiffCents),
      duplicateCents,
      duplicate: centsToDollars(duplicateCents),
      unexplainedBankCents,
      unexplainedBank: centsToDollars(unexplainedBankCents),
      totalNeedsReviewCents,
      totalNeedsReview: centsToDollars(totalNeedsReviewCents),
      issueCount: missingPayouts.length + amountMismatches.length + duplicateDeposits.length + unexplainedBankDeposits.length,
    },
    matched,
    pendingSettlement,
    missingPayouts,
    amountMismatches,
    duplicateDeposits,
    unexplainedBankDeposits,
  };
}

export const DEMO_SHOPIFY_CSV = `payout_id,payout_date,status,gross,refunds,fees,chargebacks,adjustments,net
PO-2026-1201,2026-12-01,paid,35000.00,-1200.00,-1110.00,0.00,0.00,32690.00
PO-2026-1204,2026-12-04,paid,28500.00,-1400.00,-910.00,-500.00,0.00,25690.00
PO-2026-1207,2026-12-07,paid,22000.00,-1000.00,-700.00,-1000.00,-260.00,19040.00
PO-2026-1209,2026-12-09,paid,13900.00,-600.00,-460.00,0.00,0.00,12840.00
PO-2026-1211,2026-12-11,in_transit,600.00,0.00,0.00,0.00,0.00,600.00`;

export const DEMO_BANK_CSV = `tx_id,deposit_date,amount,description
BK-9001,2026-12-02,32690.00,SHOPIFY PAYMENTS SETTLEMENT
BK-9002,2026-12-05,25470.00,SHOPIFY PAYMENTS SETTLEMENT
BK-9003,2026-12-08,19040.00,SHOPIFY PAYMENTS SETTLEMENT
BK-9004,2026-12-10,12840.00,SHOPIFY PAYMENTS SETTLEMENT
BK-9004-DUP,2026-12-10,12840.00,SHOPIFY PAYMENTS SETTLEMENT`;

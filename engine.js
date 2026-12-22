/*
 * Taxproof v0.1 — engine (pure logic, no DOM, no clock).
 * Loaded by index.html as a classic script (window.TaxEngine) and by Node verify scripts (require).
 * All dates come from the seed `today` string; nothing here reads the wall clock.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TaxEngine = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var DISCLAIMER = 'Working paper for a licensed accountant — not a tax opinion.';
  var VAT_RATE = 16, VAT_DEN = 116;
  var VAT_THRESHOLD = 5000000;          // KES 5M — the only VAT threshold encoded
  var TOT_LOW = 1000000, TOT_HIGH = 25000000;
  var TOT_RATE = 0.015;
  var PENALTY_PCT = 0.05;
  var PENALTY_FLOOR_COMPANY = 100000;
  var PENALTY_FLOOR_INDIVIDUAL = 10000;
  var PENALTY_EFFECTIVE = '2026-07-01';
  var TOT_VAT_BAND_TEXT = "VAT applies (mandatory at ≥ KES 5M) and TOT (1.5% of gross, KES 1M–25M) also applies unless the client elected out by written notice (ITA s.12C(2)); confirm the client's TOT election status.";
  var TOT_CLIENT_TEXT = 'TOT applies — 1.5% of gross; no expense deductions';
  var PENALTY_TEXT = "TPA s.86 (from 2026-07-01): higher of 5% of tax due or KES 100,000 (companies) / KES 10,000 (individuals) — applies after a KRA notice and consideration of the taxpayer's reasons (s.86(1)–(2)).";

  var STATUSES = ['Matched', 'Amount mismatch', 'Missing in eTIMS', 'Missing in books', 'Invalid input VAT'];

  var STATUS_RULES = {
    'Matched': {
      code: 'R0',
      text: 'Books and KRA extract agree on ref and amount; purchase invoice valid on the eTIMS extract.',
      cite: 'No adjustment.'
    },
    'Amount mismatch': {
      code: 'R1',
      text: 'Books amount differs from the KRA extract — tax at 16/116 of the difference (output VAT on sales, input VAT on purchases).',
      cite: 'VAT Act s.5 (output VAT) / s.17 (input VAT) — tax on the variance'
    },
    'Missing in eTIMS': {
      code: 'R2',
      text: 'Sale on the client books with no matching record on the KRA extract — output VAT at 16/116 of the books amount.',
      cite: 'VAT Act s.5 — output VAT on taxable supplies; eTIMS recording obligation'
    },
    'Missing in books': {
      code: 'R3',
      text: 'eTIMS invoice on the KRA extract with no entry in the client books — sale: output VAT at 16/116 understated; purchase: input VAT unclaimed (recoverable, favourable).',
      cite: 'VAT Act s.5 (sale) / s.17(3) (purchase — recoverable)'
    },
    'Invalid input VAT': {
      code: 'R4',
      text: 'Input VAT claimed without a valid eTIMS invoice — invoice number empty/MISSING, KRA valid_etims=no, or no eTIMS record on the KRA extract.',
      cite: 'VAT Act s.17(3) — input VAT allowed only with a valid eTIMS invoice'
    }
  };

  /* §9.2 — non-VAT (TOT-only) clients: no output VAT, no input VAT claim; sale-side
   * discrepancies are measured at TOT 1.5% of the unmatched amount (ITA s.12C(1)). */
  var TOT_MISSING_TEXT = 'Sale on the client books with no matching record on the KRA extract — TOT-only client (not VAT-registered): tax at stake is TOT 1.5% of the unmatched amount (ITA s.12C(1)); eTIMS recording obligation — TPA s.23A.';
  var TOT_PURCHASE_RULE = {
    code: 'R-TOT-P',
    text: 'TOT-only client: purchase rows carry no output VAT and no input VAT claim — no deduction (TOT is a final tax on gross turnover); 0 at stake.',
    cite: 'ITA s.12C(1),(4) — TOT is a final tax on gross turnover'
  };
  var STATUS_RULES_TOT = {
    'Matched': STATUS_RULES['Matched'],
    'Amount mismatch': {
      code: 'R1-TOT',
      text: 'Books amount differs from the KRA extract — TOT-only client (not VAT-registered): tax at stake is TOT 1.5% of the difference (ITA s.12C(1)).',
      cite: 'ITA s.12C(1) — TOT at 1.5% of gross'
    },
    'Missing in eTIMS': {
      code: 'R2-TOT',
      text: TOT_MISSING_TEXT,
      cite: 'ITA s.12C(1); TPA s.23A — eTIMS recording obligation'
    },
    'Missing in books': {
      code: 'R3-TOT',
      text: 'eTIMS invoice on the KRA extract with no entry in the client books — TOT-only client (not VAT-registered): sale: tax at stake is TOT 1.5% of the unmatched amount (ITA s.12C(1)); purchase: no deduction (TOT is a final tax on gross turnover).',
      cite: 'ITA s.12C(1); TPA s.23A — eTIMS recording obligation'
    },
    'Invalid input VAT': TOT_PURCHASE_RULE
  };

  var RULES = [
    {
      id: 'vat', title: 'VAT', value: 'Standard rate 16%. Output VAT on VAT-inclusive sales = 16/116 of the amount (Math.round(amount × 16 ÷ 116)). Registration threshold: KES 5M turnover (mandatory at KES 5M or more of taxable supplies in any 12 months).',
      effect: 'Every sale line of a VAT-registered client is converted at 16/116; the variance against the KRA extract is the tax at stake.',
      source: 'VAT Act s.5(2)(b), s.13, s.34(1) · SPEC §3', status: 'Encoded'
    },
    {
      id: 'input', title: 'Input VAT', value: "Input VAT allowed only with a valid eTIMS tax invoice — VAT Act s.17(2)–(3) and s.2 ('tax invoice' includes an electronic tax invoice under TPA s.23A); claim within 6 months. A purchase claimed with no invoice number, a MISSING invoice number, or KRA valid_etims=no fails the s.17(3) test.",
      effect: 'Books purchase with no matching eTIMS record or without a valid invoice → Invalid input VAT (full input VAT at 16/116 at stake).',
      source: 'VAT Act s.17(2)–(3), s.2 · TPA s.23A(2) · LN 189/2020', status: 'Encoded'
    },
    {
      id: 'tot', title: 'TOT (Turnover Tax)', value: 'TOT: 1.5% of gross turnover; applies to resident businesses with turnover above KES 1M and up to KES 25M; final tax on that income; no expense deductions; separate schedule.',
      effect: 'Clients below the KES 5M VAT threshold on the TOT schedule are labelled TOT; annual reference = 1.5% of turnover. For a TOT-only client, the tax at stake on an unmatched sale is 1.5% of the unmatched amount.',
      source: 'ITA s.12C(1),(4) · Eighth Schedule para 9 · Turnover Tax Rules 2023 (LN 224/2023)', status: 'Encoded'
    },
    {
      id: 'tot_non_vat', title: 'TOT client (not VAT-registered) — reconciliation treatment',
      value: 'A TOT-only client (turnover below the KES 5M VAT threshold — VAT Act s.34(1)) has no output VAT and no input VAT claim. TOT is 1.5% of gross turnover, final tax, no expense deductions (ITA s.12C(1),(4)). Tax at stake on an unmatched sale = 1.5% of the unmatched amount.',
      effect: 'For a non-VAT client the reconciliation converts sale lines at 1.5%, not 16/116; purchase lines carry no VAT claim. The Missing in eTIMS / Missing in books flags still stand (TPA s.23A).',
      source: 'ITA s.12C(1),(4) · VAT Act s.34(1) · TPA s.23A', status: 'Encoded'
    },
    {
      id: 'overlap', title: 'VAT / TOT overlap (KES 5M–25M band)', value: TOT_VAT_BAND_TEXT + ' Both regimes apply: VAT does not replace TOT and TOT does not replace VAT; the only exit is the s.12C(2) written election (Turnover Tax Rules 2023 r.3 — notice at least three months before the end of the year of income).',
      effect: 'Every client in the KES 5M–25M band renders VAT and TOT as both applicable unless a written election out of TOT (ITA s.12C(2)) is on file — TOT is not silently dropped; the conditional TOT reference is 1.5% of turnover.',
      source: 'ITA s.12C(1)–(2) · Turnover Tax Rules 2023 (LN 224/2023) r.3 · KRA TOT guidance · ruling 2026-12-22', status: 'Encoded'
    },
    {
      id: 'deadlines', title: 'Deadlines', value: 'VAT3 and TOT returns: 20th of the following month. PAYE: 9th of the following month. Individual income tax returns: 30 April (from the 2026 year of income, due 30 April 2027; previously 30 June).',
      effect: 'Calendar rows are computed from the seed working date (2026-07-05); days remaining are exact; inside 5 days is marked amber.',
      source: 'VAT Act s.44(1) · ITA s.12C(4), s.52B(1)(a) as amended by Finance Act 2026', status: 'Encoded'
    },
    {
      id: 'penalty', title: 'Penalty exposure', value: PENALTY_TEXT,
      effect: 'Maximum exposure = max(round(0.05 × tax at stake), 100,000) for company clients; KES 0 when no tax is at stake; the individual floor (KES 10,000) is shown alongside. s.86 is not automatic — a written notice and consideration of the taxpayer’s reasons come first (s.86(1)–(2)). The exposure formula is a derived proxy (INFERENCE), not a statutory certainty.',
      source: 'TPA s.86(1)–(3) as replaced by Finance Act 2026 s.48 · SPEC §3', status: 'Encoded'
    },
    {
      id: 'proposal', title: '"VAT for everyone" (March 2026)', value: 'PROPOSAL ONLY — NOT ENCODED. The VAT threshold stays KES 5M.',
      effect: 'Not applied anywhere in v0.1 — no client is registered or de-registered on the strength of the proposal.',
      source: 'Business Daily 2026-03-22 (proposal) · SPEC §3', status: 'Proposal only — not encoded'
    }
  ];

  /* ---------- numbers ---------- */

  function vat(amountInclusive) {
    return Math.round(Number(amountInclusive) * VAT_RATE / VAT_DEN);
  }

  /* TOT 1.5% of gross — used for non-VAT (TOT-only) clients, §9.2. */
  function totOf(amount) {
    return Math.round(Number(amount) * TOT_RATE);
  }

  /* Same registration test regimeFor applies: turnover >= KES 5M → VAT-registered (VAT Act s.34(1)). */
  function vatRegistration(clientOrOpts) {
    if (clientOrOpts && typeof clientOrOpts === 'object') {
      if (typeof clientOrOpts.vatRegistered === 'boolean') return clientOrOpts.vatRegistered;
      if (clientOrOpts.turnover !== undefined && clientOrOpts.turnover !== null) return Number(clientOrOpts.turnover) >= VAT_THRESHOLD;
    }
    return true;
  }

  function isBlankOrMissing(v) {
    var s = String(v == null ? '' : v).trim().toUpperCase();
    return s === '' || s === 'MISSING' || s === 'NONE' || s === '-';
  }

  /* ---------- CSV ---------- */

  function splitCSVLine(line) {
    var out = [], cur = '', q = false, i, c;
    for (i = 0; i < line.length; i++) {
      c = line[i];
      if (q) {
        if (c === '"') {
          if (line[i + 1] === '"') { cur += '"'; i++; } else { q = false; }
        } else cur += c;
      } else if (c === '"') q = true;
      else if (c === ',') { out.push(cur); cur = ''; }
      else cur += c;
    }
    out.push(cur);
    return out;
  }

  function parseCSV(text) {
    var lines = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
    var header = splitCSVLine(lines[0] || '').map(function (h) { return h.trim(); });
    var rows = [];
    for (var i = 1; i < lines.length; i++) {
      if (!lines[i].trim()) continue;
      var cells = splitCSVLine(lines[i]);
      var row = { _line: i + 1, _raw: lines[i] };
      header.forEach(function (h, j) { row[h] = String(cells[j] == null ? '' : cells[j]).trim(); });
      if (row.amount_kes !== undefined) row.amount_kes = Number(row.amount_kes);
      rows.push(row);
    }
    return { header: header, rows: rows, lines: lines };
  }

  /* ---------- reconciliation ---------- */

  function reconcile(code, booksRows, kraRows, clientOrOpts) {
    var keyOf = function (r) { return String(r.ref || '').trim().toLowerCase(); };
    var vatRegistered = vatRegistration(clientOrOpts);
    var kraBy = {};
    kraRows.forEach(function (r) { kraBy[keyOf(r)] = r; });
    var seen = {};
    var lines = [];

    booksRows.forEach(function (b) {
      var k = keyOf(b);
      var kr = kraBy[k] || null;
      seen[k] = true;
      var isSale = b.type === 'sale';
      var status, atStake = 0, recoverable = 0, signed = 0, diff = 0;
      var vatB = null, vatK = null, convB = null, convK = null;

      if (vatRegistered) {
        vatB = vat(b.amount_kes);
        vatK = kr ? vat(kr.amount_kes) : null;
        convB = vatB; convK = vatK;
        if (!kr) {
          if (isSale) { status = 'Missing in eTIMS'; atStake = vatB; signed = vatB; }
          else { status = 'Invalid input VAT'; atStake = vatB; signed = vatB; }
        } else if (Number(b.amount_kes) !== Number(kr.amount_kes)) {
          status = 'Amount mismatch';
          diff = vatB - vatK;
          signed = diff;
          if (diff > 0) atStake = diff; else if (diff < 0) recoverable = -diff;
        } else if (b.type === 'purchase' && (isBlankOrMissing(b.etims_invoice_no) || String(kr.valid_etims || '').toLowerCase() === 'no')) {
          status = 'Invalid input VAT'; atStake = vatB; signed = vatB;
        } else {
          status = 'Matched';
        }
      } else if (isSale) {
        /* Non-VAT (TOT-only) client, sale side: measured at TOT 1.5% of the unmatched amount (ITA s.12C(1)). */
        convB = totOf(b.amount_kes);
        convK = kr ? totOf(kr.amount_kes) : null;
        if (!kr) {
          status = 'Missing in eTIMS'; atStake = convB; signed = convB;
        } else if (Number(b.amount_kes) !== Number(kr.amount_kes)) {
          status = 'Amount mismatch';
          diff = convB - convK;
          signed = diff;
          if (diff > 0) atStake = diff; else if (diff < 0) recoverable = -diff;
        } else {
          status = 'Matched';
        }
      } else {
        /* Non-VAT client, purchase side: TOT is a final tax on gross turnover — no deduction, no VAT claim, 0 at stake. */
        convB = null; convK = null;
        if (!kr) status = 'Missing in eTIMS';
        else if (Number(b.amount_kes) !== Number(kr.amount_kes)) status = 'Amount mismatch';
        else status = 'Matched';
      }

      var rule = vatRegistered
        ? STATUS_RULES[status]
        : (status === 'Matched' ? STATUS_RULES['Matched'] : (isSale ? STATUS_RULES_TOT[status] : TOT_PURCHASE_RULE));

      lines.push({
        key: k, ref: b.ref, type: b.type, description: b.description, date: b.date,
        books: b, kra: kr, vatBooks: vatB, vatKra: vatK, convBooks: convB, convKra: convK, diff: diff,
        tot: !vatRegistered, vatRegistered: vatRegistered,
        status: status, rule: rule,
        atStake: atStake, recoverable: recoverable, signed: signed,
        pointer: 'data/books/' + code + '.csv#L' + b._line,
        kraPointer: kr ? 'data/kra/' + code + '.csv#L' + kr._line : null,
        pointerFile: 'data/books/' + code + '.csv', pointerLine: b._line,
        kraFile: kr ? 'data/kra/' + code + '.csv' : null, kraLine: kr ? kr._line : null
      });
    });

    kraRows.forEach(function (kr) {
      var k = keyOf(kr);
      if (seen[k]) return;
      var isSale = kr.type === 'sale';
      var vatK = vatRegistered ? vat(kr.amount_kes) : null;
      var convK = vatRegistered ? vatK : (isSale ? totOf(kr.amount_kes) : null);
      var stakeK, recK, ruleK;
      if (vatRegistered) {
        stakeK = isSale ? vatK : 0;
        recK = isSale ? 0 : vatK;
        ruleK = STATUS_RULES['Missing in books'];
      } else {
        stakeK = isSale ? totOf(kr.amount_kes) : 0;
        recK = 0;
        ruleK = isSale ? STATUS_RULES_TOT['Missing in books'] : TOT_PURCHASE_RULE;
      }
      lines.push({
        key: k, ref: kr.ref, type: kr.type, description: kr.description, date: kr.date,
        books: null, kra: kr, vatBooks: null, vatKra: vatK, convBooks: null, convKra: convK, diff: 0,
        tot: !vatRegistered, vatRegistered: vatRegistered,
        status: 'Missing in books', rule: ruleK,
        atStake: stakeK,
        recoverable: recK,
        signed: isSale ? stakeK : -recK,
        pointer: 'data/kra/' + code + '.csv#L' + kr._line,
        kraPointer: 'data/kra/' + code + '.csv#L' + kr._line,
        pointerFile: 'data/kra/' + code + '.csv', pointerLine: kr._line,
        kraFile: 'data/kra/' + code + '.csv', kraLine: kr._line,
        kraOnly: true
      });
    });

    var totals = {
      lines: lines.length, matched: 0, flags: 0, atStake: 0, recoverable: 0, vatRegistered: vatRegistered,
      salesBooks: 0, purchasesBooks: 0, outputVatBooks: 0, inputVatBooks: 0, netVatBooks: 0,
      outputTotBooks: 0, outputTotKra: 0,
      kraSales: 0, kraPurchases: 0, outputVatKra: 0, inputVatKra: 0
    };
    lines.forEach(function (l) {
      if (l.status === 'Matched') totals.matched++; else totals.flags++;
      totals.atStake += l.atStake;
      totals.recoverable += l.recoverable;
      if (l.books) {
        if (l.type === 'sale') {
          totals.salesBooks += Number(l.books.amount_kes);
          if (vatRegistered) totals.outputVatBooks += l.vatBooks; else totals.outputTotBooks += (l.convBooks || 0);
        } else {
          totals.purchasesBooks += Number(l.books.amount_kes);
          if (vatRegistered) totals.inputVatBooks += l.vatBooks;
        }
      }
      if (l.kra) {
        if (l.type === 'sale') {
          totals.kraSales += Number(l.kra.amount_kes);
          if (vatRegistered) totals.outputVatKra += l.vatKra; else totals.outputTotKra += (l.convKra || 0);
        } else {
          totals.kraPurchases += Number(l.kra.amount_kes);
          if (vatRegistered) totals.inputVatKra += l.vatKra;
        }
      }
    });
    totals.netVatBooks = totals.outputVatBooks - totals.inputVatBooks;
    return { code: code, lines: lines, totals: totals, flagged: lines.filter(function (l) { return l.status !== 'Matched'; }) };
  }

  /* ---------- risk + exposure ---------- */

  function riskFor(atStake) {
    if (atStake >= 25000) return 'High';
    if (atStake > 0) return 'Medium';
    return 'Low';
  }

  function penaltyExposure(atStake, entity) {
    var isInd = entity === 'individual';
    var floor = isInd ? PENALTY_FLOOR_INDIVIDUAL : PENALTY_FLOOR_COMPANY;
    if (!atStake || atStake <= 0) {
      return { exposure: 0, pct: 0, floor: floor, applied: 'none', basis: 'No tax at stake — no exposure computed.', text: PENALTY_TEXT, effective: PENALTY_EFFECTIVE };
    }
    var pct = Math.round(atStake * PENALTY_PCT);
    var exposure = Math.max(pct, floor);
    return {
      exposure: exposure, pct: pct, floor: floor,
      applied: pct >= floor ? 'percentage' : 'floor',
      basis: 'max(5% × ' + atStake.toLocaleString('en-US') + ' = ' + pct.toLocaleString('en-US') + ', ' + floor.toLocaleString('en-US') + ') = ' + exposure.toLocaleString('en-US'),
      text: PENALTY_TEXT, effective: PENALTY_EFFECTIVE
    };
  }

  /* ---------- regime ---------- */

  function regimeFor(client) {
    var t = Number(client.turnover);
    var reg = client.regimes || [];
    var vatRegistered = t >= VAT_THRESHOLD;
    var inBand = t >= VAT_THRESHOLD && t <= TOT_HIGH;
    var out = { vatRegistered: vatRegistered, tot: reg.indexOf('TOT') !== -1, paye: reg.indexOf('PAYE') !== -1, inBand: vatRegistered && inBand, lines: [] };
    if (vatRegistered) out.lines.push('VAT — 16% inclusive (16/116); threshold KES 5M');
    if (vatRegistered && inBand) {
      out.lines.push(TOT_VAT_BAND_TEXT);
      out.bandTotReference = Math.round(t * TOT_RATE);
      out.lines.push('Conditional TOT if no s.12C(2) election: 1.5% × ' + fmtKES(t) + ' = KES ' + fmtKES(out.bandTotReference) + '/yr');
    }
    if (out.tot) {
      out.lines.push(TOT_CLIENT_TEXT);
      out.totAnnual = Math.round(t * TOT_RATE);
    }
    if (out.paye) out.lines.push('PAYE — 9th of the following month');
    out.label = 'Regime — registered: ' + (reg.length ? reg.join(' · ') : 'none') +
      (out.inBand ? ' · in the KES 5M–25M TOT/VAT band (TOT election status to confirm)' : '');
    return out;
  }

  /* ---------- calendar ---------- */

  function pad2(n) { return String(n).padStart(2, '0'); }

  function parseISO(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
    if (!m) throw new Error('bad ISO date: ' + s);
    return { y: +m[1], m: +m[2], d: +m[3] };
  }

  function toISO(d) { return d.y + '-' + pad2(d.m) + '-' + pad2(d.d); }

  function utcMs(d) { return Date.UTC(d.y, d.m - 1, d.d); }

  function daysBetween(a, b) { return Math.round((utcMs(b) - utcMs(a)) / 86400000); }

  function addMonths(d, n) {
    var t = d.y * 12 + (d.m - 1) + n;
    return { y: Math.floor(t / 12), m: (t % 12) + 1, d: d.d };
  }

  function nextOnDay(today, day) {
    var due = { y: today.y, m: today.m, d: day };
    if (utcMs(due) < utcMs(today)) {
      var n = addMonths({ y: today.y, m: today.m, d: 1 }, 1);
      due = { y: n.y, m: n.m, d: day };
    }
    return due;
  }

  function nextAnnual(today, month, day) {
    var due = { y: today.y, m: month, d: day };
    if (utcMs(due) < utcMs(today)) due = { y: today.y + 1, m: month, d: day };
    return due;
  }

  var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  var MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  function fmtLong(d) { return d.d + ' ' + MONTHS[d.m - 1] + ' ' + d.y; }
  function fmtShort(d) { return d.d + ' ' + MONTHS_SHORT[d.m - 1] + ' ' + d.y; }
  function fmtLongISO(iso) { return fmtLong(parseISO(iso)); }
  function fmtShortISO(iso) { return fmtShort(parseISO(iso)); }

  function daysLabel(n) {
    if (n > 0) return 'due in ' + n + ' days';
    if (n === 0) return 'due today';
    return 'overdue by ' + (-n) + ' days';
  }

  function calendar(todayISO, client) {
    var today = parseISO(todayISO);
    var reg = client.regimes || [];
    var rows = [];
    if (reg.indexOf('VAT') !== -1) rows.push({ kind: 'VAT3', obligation: 'VAT3 return', basis: 'VAT3 — due on the 20th of the following month', due: nextOnDay(today, 20) });
    if (reg.indexOf('TOT') !== -1) rows.push({ kind: 'TOT', obligation: 'TOT return', basis: 'TOT — due on the 20th of the following month', due: nextOnDay(today, 20) });
    if (reg.indexOf('PAYE') !== -1) rows.push({ kind: 'PAYE', obligation: 'PAYE return', basis: 'PAYE — due on the 9th of the following month', due: nextOnDay(today, 9) });
    rows.push({ kind: 'ANNUAL', obligation: 'Individual income tax return (annual calendar reference — not an obligation of this company)', basis: 'Individual returns — due 30 April (annual)', due: nextAnnual(today, 4, 30) });
    rows.forEach(function (r) {
      r.iso = toISO(r.due);
      r.long = fmtLong(r.due);
      r.short = fmtShort(r.due);
      r.days = daysBetween(today, r.due);
      r.label = daysLabel(r.days);
      r.urgency = r.days < 0 ? 'red' : (r.days <= 5 ? 'amber' : 'calm');
      r.annual = r.kind === 'ANNUAL';
    });
    rows.sort(function (a, b) { return a.days - b.days; });
    return rows;
  }

  function nextDeadline(calRows) {
    var own = calRows.filter(function (r) { return !r.annual; });
    own.sort(function (a, b) { return a.days - b.days; });
    return own[0] || calRows[0] || null;
  }

  /* ---------- statement categoriser ---------- */

  function categorise(rows, mapping, overrides) {
    var out = [];
    rows.forEach(function (r) {
      var details = String(r.details || '');
      var low = details.toLowerCase();
      var hit = null;
      for (var i = 0; i < mapping.length; i++) {
        var pat = String(mapping[i].pattern || '').trim();
        if (pat && low.indexOf(pat.toLowerCase()) !== -1) { hit = { index: i, pattern: pat, account: mapping[i].account, type: mapping[i].type }; break; }
      }
      var key = 'L' + r._line;
      var ov = overrides && Object.prototype.hasOwnProperty.call(overrides, key) ? overrides[key] : null;
      var account = ov ? ov.account : (hit ? hit.account : 'Uncategorised — review');
      var type = ov ? ov.type : (hit ? hit.type : 'expense');
      out.push({
        line: r._line, date: r.date, details: details,
        paid_in: Number(r.paid_in || 0), paid_out: Number(r.paid_out || 0), balance: Number(r.balance || 0),
        pattern: hit ? hit.pattern : null, patternIndex: hit ? hit.index : -1,
        account: account, type: type, overridden: !!ov, matched: !!hit,
        pointer: 'data/mpesa_demo.csv#L' + r._line
      });
    });
    return out;
  }

  function ingestSummary(cat) {
    var s = { rows: cat.length, moneyIn: 0, moneyOut: 0, uncategorised: 0, byAccount: {} };
    cat.forEach(function (r) {
      s.moneyIn += r.paid_in;
      s.moneyOut += r.paid_out;
      if (r.account === 'Uncategorised — review') s.uncategorised++;
      var k = r.account;
      if (!s.byAccount[k]) s.byAccount[k] = { account: k, type: r.type, rows: 0, moneyIn: 0, moneyOut: 0 };
      s.byAccount[k].rows++;
      s.byAccount[k].moneyIn += r.paid_in;
      s.byAccount[k].moneyOut += r.paid_out;
    });
    s.accounts = Object.keys(s.byAccount).map(function (k) { return s.byAccount[k]; });
    s.accounts.sort(function (a, b) { return (b.moneyIn + b.moneyOut) - (a.moneyIn + a.moneyOut); });
    return s;
  }

  /* ---------- misc ---------- */

  function fmtKES(n) {
    var v = Math.round(Number(n) || 0);
    return v.toLocaleString('en-US');
  }

  function parsePointer(ptr) {
    var m = /^(.+)#L(\d+)$/.exec(String(ptr || ''));
    if (!m) return null;
    return { file: m[1], line: Number(m[2]) };
  }

  return {
    DISCLAIMER: DISCLAIMER,
    VAT_RATE: VAT_RATE, VAT_DEN: VAT_DEN, VAT_THRESHOLD: VAT_THRESHOLD,
    TOT_LOW: TOT_LOW, TOT_HIGH: TOT_HIGH, TOT_RATE: TOT_RATE,
    PENALTY_PCT: PENALTY_PCT, PENALTY_FLOOR_COMPANY: PENALTY_FLOOR_COMPANY,
    PENALTY_FLOOR_INDIVIDUAL: PENALTY_FLOOR_INDIVIDUAL, PENALTY_EFFECTIVE: PENALTY_EFFECTIVE,
    PENALTY_TEXT: PENALTY_TEXT, TOT_VAT_BAND_TEXT: TOT_VAT_BAND_TEXT, TOT_CLIENT_TEXT: TOT_CLIENT_TEXT,
    STATUSES: STATUSES, STATUS_RULES: STATUS_RULES, STATUS_RULES_TOT: STATUS_RULES_TOT, RULES: RULES,
    vat: vat, totOf: totOf, isBlankOrMissing: isBlankOrMissing,
    parseCSV: parseCSV, splitCSVLine: splitCSVLine,
    reconcile: reconcile, riskFor: riskFor, penaltyExposure: penaltyExposure, regimeFor: regimeFor,
    parseISO: parseISO, toISO: toISO, utcMs: utcMs, daysBetween: daysBetween, addMonths: addMonths,
    nextOnDay: nextOnDay, nextAnnual: nextAnnual,
    fmtLong: fmtLong, fmtShort: fmtShort, fmtLongISO: fmtLongISO, fmtShortISO: fmtShortISO,
    daysLabel: daysLabel, calendar: calendar, nextDeadline: nextDeadline,
    categorise: categorise, ingestSummary: ingestSummary,
    fmtKES: fmtKES, parsePointer: parsePointer
  };
});

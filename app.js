/* Taxproof v0.1 — app shell: router, views, export, ingest mapping.
 * No framework, no network beyond this origin, no wall-clock dates (everything derives from seed.today). */
(function () {
  'use strict';

  var E = window.TaxEngine;
  var state = { seed: null, clients: {}, order: [], ingest: null, route: { name: 'console' }, pendingPointer: null };

  /* ---------- tiny helpers ---------- */

  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (ch) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch];
    });
  }
  function kes(n) { return E.fmtKES(n); }

  function riskPill(risk) {
    var cls = risk === 'High' ? 'high' : (risk === 'Medium' ? 'med' : 'low');
    return '<span class="pill pill-' + cls + '">' + esc(risk) + '</span>';
  }

  function statusPill(status) {
    var cls = status === 'Matched' ? 'low' : (status === 'Amount mismatch' ? 'med' : (status === 'Missing in books' ? 'blue' : 'red'));
    return '<span class="pill pill-' + cls + '">' + esc(status) + '</span>';
  }

  var RULE_CELL = {
    'Matched': 'Books and KRA extract agree on ref and amount.',
    'Amount mismatch': 'Books amount ≠ KRA extract — tax at 16/116 of the difference (VAT Act s.5 / s.17).',
    'Missing in eTIMS': 'Sale on books with no KRA/eTIMS record — output VAT at 16/116 (VAT Act s.5).',
    'Missing in books': 'eTIMS invoice not in the client books — sale: output VAT understated; purchase: input VAT unclaimed (recoverable).',
    'Invalid input VAT': 'Input VAT claimed without a valid eTIMS invoice — VAT Act s.17(3).'
  };

  var RULE_CITE = {
    'Matched': 'No adjustment',
    'Amount mismatch': 'VAT Act s.5 / s.17',
    'Missing in eTIMS': 'VAT Act s.5',
    'Missing in books': 'VAT Act s.5 / s.17(3)',
    'Invalid input VAT': 'VAT Act s.17(3)'
  };

  /* §9.2/§9.3 — non-VAT (TOT-only) clients: TOT 1.5% of gross (ITA s.12C(1)). */
  var RULE_CITE_TOT = {
    'Amount mismatch': 'TOT 1.5% of gross on the difference (ITA s.12C(1))',
    'Missing in eTIMS': 'TOT 1.5% of gross (ITA s.12C(1)); eTIMS record — TPA s.23A',
    'Missing in books': 'TOT 1.5% of gross (ITA s.12C(1)); eTIMS record — TPA s.23A',
    'Invalid input VAT': 'no input VAT claim — TOT is a final tax on gross turnover (ITA s.12C(1),(4))'
  };

  function txnTag(row, line) {
    if (line && line.tot && line.type === 'purchase') {
      var m = /\((PUR-[A-Z]-\d+)\)/.exec(String(row.description || ''));
      if (m) return m[1];
    }
    return row.etims_invoice_no || '—';
  }

  function toast(msg) {
    var t = $('#toast');
    if (!t) return;
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { t.hidden = true; }, 3600);
  }

  /* ---------- data boot ---------- */

  function fetchText(url) {
    return fetch(url, { cache: 'no-store' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status + ' for ' + url);
      return r.text();
    });
  }
  function fetchJSON(url) {
    return fetch(url, { cache: 'no-store' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status + ' for ' + url);
      return r.json();
    });
  }

  function boot() {
    fetchJSON('data/seed.json').then(function (seed) {
      state.seed = seed;
      document.title = 'Taxproof — firm console';
      $('#chip-today').textContent = seed.today;
      $('#footer-note').textContent = 'Working date ' + seed.today + ' · offline · 127.0.0.1:4173';
      $('#disclaimer-text').textContent = seed.disclaimer;
      var side = $('.side-foot .chip-dark');
      if (side) side.textContent = 'Working date ' + seed.today;

      return Promise.all(seed.clients.map(function (meta) {
        return Promise.all([fetchText('data/books/' + meta.code + '.csv'), fetchText('data/kra/' + meta.code + '.csv')]).then(function (txt) {
          var books = E.parseCSV(txt[0]);
          var kra = E.parseCSV(txt[1]);
          var rec = E.reconcile(meta.code, books.rows, kra.rows, meta);
          var cal = E.calendar(seed.today, meta);
          var exposure = E.penaltyExposure(rec.totals.atStake, meta.entity || 'company');
          state.clients[meta.code] = {
            meta: meta, books: books, kra: kra, rec: rec, cal: cal, exposure: exposure,
            regime: E.regimeFor(meta), risk: E.riskFor(rec.totals.atStake)
          };
          state.order.push(meta.code);
        });
      }));
    }).then(function () {
      return fetchText('data/mpesa_demo.csv');
    }).then(function (txt) {
      state.ingest = {
        csv: E.parseCSV(txt),
        mapping: state.seed.mapping.map(function (m) { return { pattern: m.pattern, account: m.account, type: m.type }; }),
        overrides: {}, cat: [], summary: null
      };
      recomputeIngest();
      renderSidebar();
      if (!location.hash) location.replace('#/console');
      window.addEventListener('hashchange', route);
      route();
    }).catch(function (err) {
      $('#view').innerHTML = '<div class="error-box"><strong>Could not load the seed data.</strong><br>' + esc(err.message) +
        '<br><span class="muted">Start the app with <code>node server.js</code> from the project folder and open http://127.0.0.1:4173/</span></div>';
    });
  }

  function renderSidebar() {
    var html = state.order.map(function (code) {
      var c = state.clients[code];
      return '<a class="side-client" href="#/client/' + code + '" data-side="' + code + '">' +
        '<span class="code">' + code + '</span>' +
        '<span class="nm">' + esc(c.meta.name.replace(' Ltd', '')) + '</span>' +
        '<span class="risk-dot ' + c.risk.toLowerCase() + '" title="Risk ' + c.risk + '"></span>' +
        '</a>';
    }).join('');
    $('#side-clients').innerHTML = html;
    $('#side-count').textContent = String(state.order.length);
    var opts = '<option value="">Clients…</option>' + state.order.map(function (code) {
      return '<option value="' + code + '">' + code + ' ' + esc(state.clients[code].meta.name.split(' ')[0]) + '</option>';
    }).join('');
    var sel = $('#mclient');
    sel.innerHTML = opts;
    sel.addEventListener('change', function () {
      if (sel.value) location.hash = '#/client/' + sel.value;
    });
  }

  /* ---------- router ---------- */

  function parseRoute() {
    var raw = (location.hash || '#/console').replace(/^#\/?/, '');
    var parts = raw.split('/').filter(Boolean).map(function (p) { try { return decodeURIComponent(p); } catch (e) { return p; } });
    if (parts[0] === 'rules') return { name: 'rules' };
    if (parts[0] === 'client' && parts[1]) {
      var code = parts[1].toUpperCase();
      if (!state.clients[code]) return { name: 'console' };
      var sub = (parts[2] || '').toLowerCase();
      if (sub === 'defence') return { name: 'defence', code: code };
      if (sub === 'ingest') return { name: 'ingest', code: code };
      if (sub === 'card') return { name: 'card', code: code };
      return { name: 'client', code: code };
    }
    return { name: 'console' };
  }

  var TITLES = {
    console: 'Firm console', client: 'Reconciliation', defence: 'Defence pack', ingest: 'Statement categoriser', card: 'Owner summary card', rules: 'Encoded rules'
  };

  function route() {
    state.route = parseRoute();
    var r = state.route;
    var nav = r.name === 'rules' ? 'rules' : 'console';
    $$('[data-nav]').forEach(function (a) { a.classList.toggle('active', a.getAttribute('data-nav') === nav); });
    $$('.side-client').forEach(function (a) { a.classList.toggle('active', a.getAttribute('data-side') === r.code); });
    var sel = $('#mclient');
    if (sel) sel.value = r.code || '';
    var title = TITLES[r.name] || 'Taxproof';
    if (r.code) title = r.code + ' · ' + title;
    $('#topbar-title').textContent = title;
    document.title = 'Taxproof — ' + title;
    render();
    window.scrollTo(0, 0);
  }

  function render() {
    var r = state.route;
    var view = $('#view');
    if (r.name === 'client') view.innerHTML = viewClient(r.code);
    else if (r.name === 'defence') view.innerHTML = viewDefence(r.code);
    else if (r.name === 'ingest') view.innerHTML = viewIngest(r.code);
    else if (r.name === 'card') view.innerHTML = viewCard(r.code);
    else if (r.name === 'rules') view.innerHTML = viewRules();
    else view.innerHTML = viewConsole();
    if (state.pendingPointer) {
      var p = state.pendingPointer;
      state.pendingPointer = null;
      highlightPointer(p);
    }
  }

  /* ---------- view: console ---------- */

  function viewConsole() {
    var list = state.order.map(function (code) { return state.clients[code]; });
    var totalFlags = 0, totalAtStake = 0, flaggedClients = 0, flagBreak = [];
    list.forEach(function (c) {
      totalFlags += c.rec.totals.flags;
      totalAtStake += c.rec.totals.atStake;
      if (c.rec.totals.flags > 0) { flaggedClients++; flagBreak.push(c.meta.code + ' ' + c.rec.totals.flags); }
    });
    var sorted = list.slice().sort(function (a, b) {
      return (b.rec.totals.atStake - a.rec.totals.atStake) || (b.rec.totals.flags - a.rec.totals.flags) || a.meta.code.localeCompare(b.meta.code);
    });
    var nextAll = list.map(function (c) { return { code: c.meta.code, nd: E.nextDeadline(c.cal) }; }).filter(function (x) { return x.nd; });
    nextAll.sort(function (a, b) { return a.nd.days - b.nd.days || a.code.localeCompare(b.code); });
    var next = nextAll[0];

    var rows = sorted.map(function (c) {
      var t = c.rec.totals;
      var nd = E.nextDeadline(c.cal);
      var risk = c.risk;
      var ptrs = c.rec.flagged.map(function (l) { return l.pointer; }).join(',');
      var regime = c.regime.lines.filter(function (line) { return line.indexOf('PAYE') !== 0 && line.indexOf('Conditional TOT') !== 0; }).map(function (line) {
        var cls = line.indexOf('VAT applies') === 0 ? ' overlap' : (line.indexOf('TOT applies') === 0 ? ' tot' : '');
        var txt = line;
        if (cls === ' overlap' && c.regime.bandTotReference) {
          txt = line + ' Conditional TOT: 1.5% × ' + kes(c.meta.turnover) + ' = KES ' + kes(c.regime.bandTotReference) + '/yr.';
        }
        return '<span class="sub' + cls + '">' + esc(txt) + '</span>';
      }).join('');
      if (c.regime.paye) regime += '<span class="sub">PAYE — 9th of the following month</span>';
      if (c.regime.tot && c.regime.totAnnual) {
        regime += '<span class="sub">TOT reference: 1.5% × ' + kes(c.meta.turnover) + ' = KES ' + kes(c.regime.totAnnual) + '/yr</span>';
      }
      var pillCls = nd.urgency === 'amber' ? 'amber' : (nd.urgency === 'red' ? 'red' : 'neutral');
      return '<tr class="row-' + risk.toLowerCase() + '" data-client="' + c.meta.code + '" data-risk="' + risk + '" data-flags="' + t.flags + '" data-at-stake="' + t.atStake + '" data-pointers="' + esc(ptrs) + '">' +
        '<td data-label="Client"><div class="cell-body"><a class="client-link" href="#/client/' + c.meta.code + '"><strong>' + esc(c.meta.name) + '</strong><span class="sub">' + c.meta.code + ' · PIN ' + esc(c.meta.pin) + ' · ' + esc(c.meta.sector) + '</span></a></div></td>' +
        '<td data-label="Risk"><div class="cell-body">' + riskPill(risk) + '</div></td>' +
        '<td data-label="Flagged rows"><div class="cell-body"><span class="flag-count">' + t.flags + '</span><span class="sub">' + (t.flags === 1 ? 'flagged row' : 'flagged rows') + '</span></div></td>' +
        '<td data-label="KES at stake" class="num at-stake' + (t.atStake === 0 ? ' is-zero' : '') + '"><div class="cell-body"><strong' + (t.atStake ? ' class="danger"' : '') + '>' + kes(t.atStake) + '</strong><span class="sub">' + (t.atStake ? (c.regime.vatRegistered ? 'VAT at stake' : 'TOT at stake') : 'no tax at stake') + '</span></div></td>' +
        '<td data-label="Next deadline"><div class="cell-body"><span class="deadline-main">' + esc(nd.obligation.replace(' return', '')) + ' · ' + esc(nd.short) + '</span><span class="sub">' + esc(nd.iso) + '</span><span class="pill pill-' + pillCls + '">' + esc(nd.label) + '</span></div></td>' +
        '<td data-label="Turnover · regime" class="regime-cell"><div class="cell-body"><strong>KES ' + kes(c.meta.turnover) + '</strong>' + regime + '</div></td>' +
        '<td data-label="" class="row-act"><a class="btn btn-small" href="#/client/' + c.meta.code + '">Open →</a></td>' +
        '</tr>';
    }).join('');

    return '' +
      '<section class="page-head">' +
        '<div>' +
          '<p class="eyebrow">Firm console · working date ' + esc(state.seed.today) + '</p>' +
          '<h1>Reconciliation overview</h1>' +
          '<p class="lede">' + list.length + ' synthetic SME clients · client books vs KRA extract, line by line · sorted by KES at stake. Every flagged amount carries a <code>data/…csv#L&lt;n&gt;</code> pointer that resolves to the CSV row.</p>' +
        '</div>' +
        '<div class="head-actions"><a class="btn" href="#/rules">Encoded rules</a></div>' +
      '</section>' +
      '<section class="kpis">' +
        '<article class="kpi"><span class="kpi-label">Clients</span><strong class="kpi-value">' + list.length + '</strong><span class="kpi-sub">' + flaggedClients + ' with open flags · ' + (list.length - flaggedClients) + ' clean</span></article>' +
        '<article class="kpi"><span class="kpi-label">Flagged rows</span><strong class="kpi-value">' + totalFlags + '</strong><span class="kpi-sub">' + esc(flagBreak.join(' · ')) + '</span></article>' +
        '<article class="kpi danger"><span class="kpi-label">KES at stake</span><strong class="kpi-value">' + kes(totalAtStake) + '</strong><span class="kpi-sub">Tax at stake · sum of flagged lines (16/116 VAT clients · 1.5% TOT-only)</span></article>' +
        '<article class="kpi warn"><span class="kpi-label">Next statutory date</span><strong class="kpi-value">' + esc(next.nd.short) + '</strong><span class="kpi-sub">' + esc(next.nd.obligation) + ' · ' + esc(next.nd.label) + '</span></article>' +
      '</section>' +
      '<section class="panel">' +
        '<div class="panel-head"><h2>Clients by risk</h2><span class="panel-note">Risk heuristic: High ≥ KES 25,000 at stake · Medium 1–24,999 · Low 0</span></div>' +
        '<div class="table-wrap">' +
          '<table class="resp client-table" id="console-table">' +
            '<thead><tr><th>Client</th><th>Risk</th><th>Flagged rows</th><th class="num">KES at stake</th><th>Next deadline</th><th>Turnover · regime</th><th></th></tr></thead>' +
            '<tbody>' + rows + '</tbody>' +
          '</table>' +
        '</div>' +
        '<div class="table-foot">' +
          '<span><strong>' + totalFlags + '</strong> flagged rows across <strong>' + flaggedClients + '</strong> clients</span>' +
          '<span>Total at stake <strong>KES ' + kes(totalAtStake) + '</strong></span>' +
          '<span>Working date <strong>' + esc(state.seed.today) + '</strong> — no wall-clock date is rendered</span>' +
        '</div>' +
      '</section>' +
      '<section class="panel"><div class="panel-body">' +
        '<p class="muted" style="font-size:12.5px">' + esc(E.PENALTY_TEXT) + ' Exposure is computed per client on the tax at stake and shown on each reconciliation. ' +
        'TOT / VAT overlap: ' + esc(E.TOT_VAT_BAND_TEXT) + ' (ITA s.12C(1)–(2); Turnover Tax Rules 2023 r.3). “VAT for everyone” (March 2026) — PROPOSAL ONLY — NOT ENCODED.</p>' +
      '</div></section>';
  }

  /* ---------- view: client reconciliation ---------- */

  function viewClient(code) {
    var c = state.clients[code];
    var t = c.rec.totals;
    var exp = c.exposure;

    var regime = c.regime.lines.map(function (line) {
      var cls = line.indexOf('VAT applies') === 0 ? ' overlap' : ((line.indexOf('TOT applies') === 0 || line.indexOf('Conditional TOT') === 0) ? ' tot' : '');
      return '<li class="' + cls + '">' + esc(line) + '</li>';
    }).join('');
    if (c.regime.tot && c.regime.totAnnual) regime += '<li class="tot">TOT annual reference: 1.5% × ' + kes(c.meta.turnover) + ' = KES ' + kes(c.regime.totAnnual) + ' — no expense deductions</li>';

    var recRows = c.rec.lines.map(function (l) {
      var flagged = l.status !== 'Matched';
      var stCls = l.status === 'Amount mismatch' ? 'mismatch' : (l.status === 'Missing in eTIMS' ? 'missing-etims' : (l.status === 'Missing in books' ? 'missing-books' : (l.status === 'Invalid input VAT' ? 'invalid' : 'matched')));
      var csvAmount = l.books ? l.books.amount_kes : (l.kra ? l.kra.amount_kes : 0);
      var convLabel = l.tot ? 'TOT' : 'VAT';
      var booksConvTxt = (l.tot && l.type === 'purchase') ? 'TOT — no deduction' : convLabel + ' ' + kes(l.convBooks);
      var kraConvTxt = (l.tot && l.type === 'purchase') ? 'TOT — no deduction' : convLabel + ' ' + kes(l.convKra);
      var booksCell = l.books
        ? '<strong>' + kes(l.books.amount_kes) + '</strong><span class="sub"><span class="invoice-tag">' + esc(txnTag(l.books, l)) + '</span> · ' + booksConvTxt + '</span>'
        : '<span class="amt-zero">—</span><span class="sub">not in books</span>';
      var kraCell = l.kra
        ? '<strong>' + kes(l.kra.amount_kes) + '</strong><span class="sub"><span class="invoice-tag">' + esc(txnTag(l.kra, l)) + '</span> · valid ' + esc(l.kra.valid_etims || '—') + ' · ' + kraConvTxt + '</span>'
        : '<span class="amt-zero">—</span><span class="sub">not on extract</span>';
      var stakeCell;
      var stakeSub = '';
      if (l.tot) {
        if (l.status === 'Amount mismatch') stakeSub = kes(l.convBooks) + ' − ' + kes(l.convKra);
        else if (l.status === 'Missing in eTIMS' && l.books) stakeSub = 'TOT 1.5% × ' + kes(l.books.amount_kes);
        else if (l.status === 'Missing in books' && l.kra) stakeSub = 'TOT 1.5% × ' + kes(l.kra.amount_kes);
      } else if (l.diff) {
        stakeSub = kes(l.vatBooks) + ' − ' + kes(l.vatKra);
      }
      if (l.atStake > 0) {
        stakeCell = '<strong class="danger">' + kes(l.atStake) + '</strong>' + (stakeSub ? '<span class="sub">' + stakeSub + '</span>' : '');
      } else if (l.recoverable > 0) {
        stakeCell = '<span class="amt-fav">favourable ' + kes(l.recoverable) + '</span><span class="sub">recoverable · 0 at stake</span>';
      } else {
        stakeCell = '<span class="amt-zero">0</span>';
      }
      var srcCell = '<div class="src-cell">' +
        (l.books ? '<button class="ptr" data-pointer="' + esc(l.pointer) + '" title="Jump to this row in the CSV">' + esc(l.pointer) + '</button>' : '') +
        (l.kra ? '<button class="ptr" data-pointer="' + esc(l.kraPointer) + '" title="Jump to this row in the CSV">' + esc(l.kraPointer) + '</button>' : '') +
        '</div>';
      return '<tr class="' + (flagged ? 'is-flagged status-' + stCls : 'is-matched') + '" data-flagged="' + (flagged ? '1' : '0') + '" data-ref="' + esc(l.ref) + '" data-status="' + esc(l.status) + '"' +
        ' data-pointer="' + esc(l.pointer) + '" data-csv-amount="' + csvAmount + '" data-at-stake="' + l.atStake + '" data-kra-pointer="' + esc(l.kraPointer || '') + '">' +
        '<td data-label="Ref"><div class="cell-body"><code>' + esc(l.ref) + '</code></div></td>' +
        '<td data-label="Type"><div class="cell-body">' + esc(l.type) + '</div></td>' +
        '<td data-label="Description"><div class="cell-body">' + esc(l.description) + '<span class="sub">' + esc(l.date || '') + '</span></div></td>' +
        '<td data-label="Client books" class="num"><div class="cell-body">' + booksCell + '</div></td>' +
        '<td data-label="KRA extract" class="num"><div class="cell-body">' + kraCell + '</div></td>' +
        '<td data-label="Status"><div class="cell-body">' + statusPill(l.status) + '</div></td>' +
        '<td data-label="Rule that fired" class="rule-cell"><div class="cell-body"><span class="rule-code">' + l.rule.code + '</span>' + esc(l.tot ? l.rule.text : RULE_CELL[l.status]) + '</div></td>' +
        '<td data-label="At stake (KES)" class="num at-stake-cell"><div class="cell-body">' + stakeCell + '</div></td>' +
        '<td data-label="Source"><div class="cell-body">' + srcCell + '</div></td>' +
        '</tr>';
    }).join('');

    var calRows = c.cal.map(function (r) {
      var pillCls = r.urgency === 'amber' ? 'amber' : (r.urgency === 'red' ? 'red' : 'neutral');
      return '<tr class="cal-' + r.urgency + '" data-kind="' + r.kind + '" data-due="' + r.iso + '" data-days="' + r.days + '">' +
        '<td data-label="Obligation"><div class="cell-body"><span class="cal-ob">' + esc(r.obligation) + '</span><span class="sub">' + esc(r.basis) + '</span></div></td>' +
        '<td data-label="Due date"><div class="cell-body"><span class="due">' + esc(r.short) + ' · ' + esc(r.iso) + '</span></div></td>' +
        '<td data-label="Days"><div class="cell-body"><span class="pill pill-' + pillCls + '">' + esc(r.label) + '</span></div></td>' +
        '</tr>';
    }).join('');

    var flaggedBooks = {}, flaggedKra = {};
    c.rec.flagged.forEach(function (l) {
      flaggedBooks[l.pointerLine] = true;
      if (l.kraLine) flaggedKra[l.kraLine] = true;
    });
    function srcLines(lines, file, flaggedMap) {
      return lines.map(function (raw, i) {
        var ln = i + 1;
        var cls = ln === 1 ? ' head' : (flaggedMap[ln] ? ' flagged' : '');
        return '<div class="src-line' + cls + '" id="src-' + (file.indexOf('/kra/') !== -1 ? 'kra' : 'books') + '-L' + ln + '" data-file="' + esc(file) + '" data-line="' + ln + '"><span class="ln">L' + ln + '</span><code>' + esc(raw) + '</code></div>';
      }).join('');
    }

    var exposureArith = exp.exposure
      ? esc(exp.basis) + ' · ' + (exp.applied === 'floor' ? 'company floor applies' : 'percentage applies')
      : 'No tax at stake → exposure KES 0';

    return '' +
      '<section class="page-head">' +
        '<div>' +
          '<p class="eyebrow"><a href="#/console">Console</a> / ' + code + ' / Reconciliation</p>' +
          '<h1>' + esc(c.meta.name) + '</h1>' +
          '<p class="lede">' + code + ' · PIN ' + esc(c.meta.pin) + ' · ' + esc(c.meta.sector) + ' · turnover KES ' + kes(c.meta.turnover) + ' · period ' + esc(state.seed.period) + '</p>' +
        '</div>' +
        '<div class="head-actions">' +
          '<a class="btn btn-primary" href="#/client/' + code + '/defence">Defence pack</a>' +
          '<a class="btn" href="#/client/' + code + '/ingest">Statement categoriser</a>' +
          '<a class="btn" href="#/client/' + code + '/card">Owner card</a>' +
        '</div>' +
      '</section>' +
      '<section class="client-hero">' +
        '<div class="hero-main">' +
          '<div class="hero-stats">' +
            '<div><span>Risk</span><strong>' + riskPill(c.risk) + '</strong></div>' +
            '<div><span>Flagged rows</span><strong>' + t.flags + '</strong></div>' +
            '<div><span>KES at stake</span><strong class="' + (t.atStake ? 'danger' : '') + '">' + kes(t.atStake) + '</strong></div>' +
            '<div><span>Recoverable</span><strong class="' + (t.recoverable ? 'ok' : '') + '">' + kes(t.recoverable) + '</strong></div>' +
            '<div><span>Lines reviewed</span><strong>' + t.lines + '</strong></div>' +
          '</div>' +
          '<div class="regime-box"><span class="box-label regime-label">' + esc(c.regime.label) + '</span><ul class="regime-lines">' + regime + '</ul></div>' +
        '</div>' +
        '<div class="exposure-box" data-exposure="' + exp.exposure + '" data-client="' + code + '">' +
          '<span class="box-label">Maximum penalty exposure · TPA s.86</span>' +
          '<strong class="exposure-figure' + (exp.exposure ? '' : ' is-zero') + '">KES ' + kes(exp.exposure) + '</strong>' +
          '<span class="exposure-arith" data-exposure-basis="' + esc(exp.basis) + '">' + exposureArith + '</span>' +
          '<span class="exposure-rule">' + esc(E.PENALTY_TEXT) + '</span>' +
          '<span class="exposure-rule">Individual floor alongside: <b>KES 10,000</b> · effective <b>2026-07-01</b> · 5% of tax due vs the floor — higher of the two.</span>' +
        '</div>' +
      '</section>' +
      '<section class="panel">' +
        '<div class="panel-head"><h2>Reconciliation — client books vs KRA extract</h2><span class="panel-note">Match key: <code>ref</code> (trimmed, case-insensitive) · statuses: Matched / Amount mismatch / Missing in eTIMS / Missing in books / Invalid input VAT</span></div>' +
        '<div class="table-wrap">' +
          '<table class="resp rec-table" id="rec-table">' +
            '<thead><tr><th>Ref</th><th>Type</th><th>Description</th><th class="num">Client books<span class="th-sub">amount · invoice · ' + (c.regime.vatRegistered ? 'VAT' : 'TOT') + '</span></th><th class="num">KRA extract<span class="th-sub">amount · invoice · valid · ' + (c.regime.vatRegistered ? 'VAT' : 'TOT') + '</span></th><th>Status</th><th>Rule that fired</th><th class="num">At stake (KES)</th><th>Source</th></tr></thead>' +
            '<tbody>' + recRows + '</tbody>' +
          '</table>' +
        '</div>' +
        '<div class="table-foot">' +
          '<span>Lines reviewed <strong>' + t.lines + '</strong></span>' +
          '<span>Matched <strong>' + t.matched + '</strong></span>' +
          '<span>Flagged <strong>' + t.flags + '</strong></span>' +
          '<span>At stake <strong class="' + (t.atStake ? 'danger' : '') + '">KES ' + kes(t.atStake) + '</strong></span>' +
          '<span>Recoverable <strong>' + kes(t.recoverable) + '</strong></span>' +
          (c.regime.vatRegistered
            ? '<span>Books sales <strong>' + kes(t.salesBooks) + '</strong> · output VAT <strong>' + kes(t.outputVatBooks) + '</strong> · input VAT claimed <strong>' + kes(t.inputVatBooks) + '</strong></span>'
            : '<span>Books sales <strong>' + kes(t.salesBooks) + '</strong> · TOT at 1.5% of gross <strong>' + kes(t.outputTotBooks) + '</strong> · purchases <strong>' + kes(t.purchasesBooks) + '</strong> · no deduction (TOT final tax)</span>') +
        '</div>' +
      '</section>' +
      '<div class="grid-2">' +
        '<section class="panel">' +
          '<div class="panel-head"><h2>Penalty exposure — computed per client (maximum exposure)</h2></div>' +
          '<p class="rule-text">' + esc(E.PENALTY_TEXT) + '.</p>' +
          '<div class="panel-body">' +
            '<p class="exposure-arith" style="font-size:14px"><strong>' + (exp.exposure ? 'KES ' + kes(exp.exposure) : 'KES 0') + '</strong> — ' + esc(exposureArith) + '</p>' +
            '<p class="fine" style="padding:8px 0 0;color:var(--muted);font-size:12.5px">Formula: <code>max(round(0.05 × tax due), 100,000)</code> for company clients; KES 0 when no tax is at stake. ' +
            'Individual floor shown alongside as text: <strong>KES 10,000</strong>. Effective date <strong>2026-07-01</strong>.</p>' +
          '</div>' +
        '</section>' +
        '<section class="panel">' +
          '<div class="panel-head"><h2>Compliance calendar</h2><span class="panel-note">computed from working date ' + esc(state.seed.today) + '</span></div>' +
          '<div class="table-wrap"><table class="resp cal-table" id="cal-table">' +
            '<thead><tr><th>Obligation</th><th>Due date</th><th>Days remaining</th></tr></thead>' +
            '<tbody>' + calRows + '</tbody>' +
          '</table></div>' +
        '</section>' +
      '</div>' +
      '<section class="panel" id="sources">' +
        '<div class="panel-head"><h2>Source rows</h2><span class="panel-note">1-based CSV line numbers including the header — click any source pointer above to jump to and highlight the row</span></div>' +
        '<div class="src-grid">' +
          '<div class="src-panel"><h3>data/books/' + code + '.csv <span class="badge">' + c.books.rows.length + ' data rows</span></h3><div class="src-lines">' + srcLines(c.books.lines, 'data/books/' + code + '.csv', flaggedBooks) + '</div></div>' +
          '<div class="src-panel"><h3>data/kra/' + code + '.csv <span class="badge">' + c.kra.rows.length + ' data rows</span></h3><div class="src-lines">' + srcLines(c.kra.lines, 'data/kra/' + code + '.csv', flaggedKra) + '</div></div>' +
        '</div>' +
      '</section>';
  }

  function highlightPointer(ptr) {
    var parsed = E.parsePointer(ptr);
    if (!parsed) return;
    var view = $('#view');
    var el = null;
    if (view) {
      el = view.querySelector('.src-line[data-file="' + parsed.file + '"][data-line="' + parsed.line + '"]');
    }
    if (!el) {
      // pointer not on this page (e.g. defence pack): go to the client reconciliation and retry there
      var m = /^data\/(?:books|kra)\/(TP-[A-H])\.csv$/.exec(parsed.file);
      if (m) {
        state.pendingPointer = ptr;
        if (state.route.code !== m[1] || state.route.name !== 'client') location.hash = '#/client/' + m[1];
        else render();
      }
      return;
    }
    $$('.src-line.flash').forEach(function (n) { n.classList.remove('flash'); });
    el.classList.add('flash');
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    // also flash the matching reconciliation row
    $$('#rec-table tr.row-flash').forEach(function (n) { n.classList.remove('row-flash'); });
    var row = view.querySelector('#rec-table tr[data-pointer="' + ptr + '"], #rec-table tr[data-kra-pointer="' + ptr + '"]');
    if (row) {
      row.classList.add('row-flash');
      setTimeout(function () { row.classList.remove('row-flash'); }, 1800);
    }
  }

  /* ---------- view: defence pack ---------- */

  function annexExplanation(l) {
    var b = l.books, k = l.kra;
    if (l.tot) {
      if (l.status === 'Missing in eTIMS') {
        if (l.type === 'sale') return 'Books amount KES ' + kes(b.amount_kes) + ' → TOT 1.5% of gross = KES ' + kes(l.convBooks) + ' (TOT-only client — not VAT-registered); no matching row on the KRA extract (ref ' + l.ref + ').';
        return 'Books purchase KES ' + kes(b.amount_kes) + ' → purchase: no deduction (TOT is a final tax on gross turnover); no matching row on the KRA extract (ref ' + l.ref + ').';
      }
      if (l.status === 'Amount mismatch') {
        if (l.type === 'sale') return 'Books amount KES ' + kes(b.amount_kes) + ' → TOT 1.5% of gross = KES ' + kes(l.convBooks) + '; KRA extract KES ' + kes(k.amount_kes) + ' → TOT 1.5% of gross = KES ' + kes(l.convKra) + '; difference KES ' + kes(Math.abs(l.diff)) + (l.diff > 0 ? ' at stake (TOT-only client — not VAT-registered).' : ' favourable.');
        return 'Books purchase KES ' + kes(b.amount_kes) + '; KRA extract KES ' + kes(k.amount_kes) + ' → purchase: no deduction (TOT is a final tax on gross turnover); no tax at stake.';
      }
      if (l.status === 'Missing in books') {
        if (l.type === 'sale') return 'KRA extract KES ' + kes(k.amount_kes) + ' → TOT 1.5% of gross = KES ' + kes(l.convKra) + ' (TOT-only client — not VAT-registered) with no entry in the client books (ref ' + l.ref + ').';
        return 'KRA extract purchase KES ' + kes(k.amount_kes) + ' with no entry in the client books — no deduction (TOT is a final tax on gross turnover); 0 at stake (ref ' + l.ref + ').';
      }
      return '';
    }
    if (l.status === 'Missing in eTIMS') {
      return 'Books amount KES ' + kes(b.amount_kes) + ' → output VAT 16/116 = KES ' + kes(l.vatBooks) + '; no matching row on the KRA extract (ref ' + l.ref + ').';
    }
    if (l.status === 'Amount mismatch') {
      return 'Books KES ' + kes(b.amount_kes) + ' → VAT ' + kes(l.vatBooks) + '; KRA extract KES ' + kes(k.amount_kes) + ' → VAT ' + kes(l.vatKra) + '; difference KES ' + kes(Math.abs(l.diff)) + (l.diff > 0 ? ' at stake.' : ' favourable.');
    }
    if (l.status === 'Missing in books') {
      if (l.type === 'sale') return 'KRA extract KES ' + kes(k.amount_kes) + ' → output VAT 16/116 = KES ' + kes(l.vatKra) + ' with no entry in the client books (ref ' + l.ref + ').';
      return 'KRA extract KES ' + kes(k.amount_kes) + ' → input VAT 16/116 = KES ' + kes(l.vatKra) + '; no entry in the client books — unclaimed eTIMS invoice, recoverable, favourable (0 at stake).';
    }
    if (l.status === 'Invalid input VAT') {
      var why = !k ? 'no matching eTIMS record on the KRA extract' : (E.isBlankOrMissing(b.etims_invoice_no) ? 'invoice number ' + (b.etims_invoice_no || 'empty') : 'KRA valid_etims=no');
      return 'Books input VAT claimed KES ' + kes(l.vatBooks) + ' (16/116 × ' + kes(b.amount_kes) + '); ' + why + ' → disallowed under VAT Act s.17(3).';
    }
    return '';
  }

  function packBody(c) {
    var t = c.rec.totals;
    var exp = c.exposure;
    var seed = state.seed;
    var code = c.meta.code;

    var summary =
      '<section class="pack-summary">' +
        '<div><span>Flagged rows</span><strong>' + t.flags + '</strong></div>' +
        '<div class="' + (t.atStake ? 'is-danger' : '') + '"><span' + (c.regime.vatRegistered ? '' : ' class="tile-lit"') + '>' + (c.regime.vatRegistered ? 'KES at stake' : 'Tax at stake · TOT 1.5%') + '</span><strong>' + kes(t.atStake) + '</strong></div>' +
        '<div><span>Recoverable (favourable)</span><strong>' + kes(t.recoverable) + '</strong></div>' +
        '<div><span>Maximum penalty exposure · TPA s.86</span><strong>' + kes(exp.exposure) + '</strong></div>' +
      '</section>';

    var regLines = c.regime.lines.slice();
    if (c.regime.tot && c.regime.totAnnual) regLines.push('TOT annual reference: 1.5% × ' + kes(c.meta.turnover) + ' = KES ' + kes(c.regime.totAnnual) + '/yr — no expense deductions');
    var regimeList = regLines.map(function (line) { return '<li>' + esc(line) + '</li>'; }).join('');
    var header =
      '<header class="pack-head">' +
        '<div class="pack-top"><div class="pack-brand">Taxproof · Defence &amp; Evidence Pack</div><div class="pack-date">Working date ' + esc(seed.today) + '</div></div>' +
        '<h1>' + esc(c.meta.name) + '</h1>' +
        '<p class="pack-sub">Client code ' + code + ' · PIN ' + esc(c.meta.pin) + ' · Company · ' + esc(c.meta.sector) + '</p>' +
        '<dl class="pack-meta">' +
          '<div><dt>Assessment reference</dt><dd class="placeholder">ASSESSMENT-REF: ________________ (placeholder — to be completed by the accountant)</dd></div>' +
          '<div><dt>Working date</dt><dd>' + esc(seed.today) + ' · ' + esc(E.fmtLongISO(seed.today)) + '</dd></div>' +
          '<div><dt>Turnover (annual)</dt><dd>KES ' + kes(c.meta.turnover) + ' · regimes ' + esc(c.meta.regimes.join(' · ')) + '</dd></div>' +
          '<div><dt>Period reviewed</dt><dd>' + esc(seed.period) + ' · books <code>data/books/' + code + '.csv</code> · KRA extract <code>data/kra/' + code + '.csv</code></dd></div>' +
          '<div><dt>Prepared by</dt><dd>Working paper — Taxproof v0.1 (synthetic demo firm)</dd></div>' +
          '<div><dt>Status of this document</dt><dd>Working paper for a licensed accountant — not a tax opinion.</dd></div>' +
        '</dl>' +
        '<div class="pack-regime"><span class="pack-regime-label">' + esc(c.regime.label) + '</span><ul>' + regimeList + '</ul></div>' +
      '</header>';

    var discRows = c.rec.flagged.map(function (l, i) {
      var src = (l.books ? '<code>' + esc(l.pointer) + '</code>' : '') + (l.books && l.kra ? '<br>' : '') + (l.kra ? '<code>' + esc(l.kraPointer) + '</code>' : '');
      var ruleCite = l.tot
        ? ((l.type === 'purchase' && l.status !== 'Matched') ? 'no deduction (TOT is a final tax on gross turnover); 0 at stake — ITA s.12C(1),(4)' : (RULE_CITE_TOT[l.status] || l.rule.cite))
        : RULE_CITE[l.status];
      return '<tr>' +
        '<td>' + (i + 1) + '</td>' +
        '<td><strong>' + esc(l.ref) + '</strong><br><span class="muted">' + esc(l.description) + '</span></td>' +
        '<td>' + esc(l.type) + '</td>' +
        '<td class="num">' + (l.books ? kes(l.books.amount_kes) : '—') + '</td>' +
        '<td class="num">' + (l.kra ? kes(l.kra.amount_kes) : '—') + '</td>' +
        '<td><strong>' + esc(l.status) + '</strong></td>' +
        '<td>' + esc(l.rule.code) + ' · ' + esc(ruleCite) + '</td>' +
        '<td class="num"><strong>' + (l.atStake ? kes(l.atStake) : '0') + '</strong>' + (l.recoverable ? '<br>favourable ' + kes(l.recoverable) : '') + '</td>' +
        '<td>' + src + '</td>' +
        '</tr>';
    }).join('');

    var schedule =
      '<section class="pack-section" data-section="discrepancy-schedule">' +
        '<h2>1. Discrepancy schedule</h2>' +
        (c.rec.flagged.length
          ? '<div class="pack-table-wrap"><table class="pack-table"><thead><tr><th>#</th><th>Ref / description</th><th>Type</th><th class="num">Books KES</th><th class="num">KRA KES</th><th>Status</th><th>Rule</th><th class="num">At stake KES</th><th>Source pointers</th></tr></thead><tbody>' + discRows + '</tbody></table></div>' +
            '<p class="pack-note">Total tax at stake: <strong>KES ' + kes(t.atStake) + '</strong> across <strong>' + t.flags + '</strong> flagged ' + (t.flags === 1 ? 'row' : 'rows') + ' of <strong>' + t.lines + '</strong> lines reviewed. ' +
            (t.recoverable ? 'Recoverable / favourable: KES ' + kes(t.recoverable) + '. ' : '') +
            'Penalty exposure: ' + esc(exp.basis) + ' (TPA s.86, effective 2026-07-01).</p>'
          : '<p class="pack-empty">No discrepancies: all ' + t.lines + ' lines are Matched (books and KRA extract agree on ref and amount). No tax at stake.</p>') +
      '</section>';

    var ruleRows = E.RULES.map(function (r) {
      return '<tr><td><strong>' + esc(r.title) + '</strong></td><td>' + esc(r.value) + '</td><td>' + esc(r.effect) + '</td><td>' + esc(r.source) + '<br><span class="muted">' + esc(r.status) + '</span></td></tr>';
    }).join('');

    var citations =
      '<section class="pack-section" data-section="rule-citations">' +
        '<h2>2. Statutory rule citations</h2>' +
        '<div class="pack-table-wrap"><table class="pack-table"><thead><tr><th>Rule</th><th>Value encoded</th><th>Effect</th><th>Source / status</th></tr></thead><tbody>' + ruleRows + '</tbody></table></div>' +
        '<p class="pack-note warn-note">“VAT for everyone” (March 2026) — <strong>PROPOSAL ONLY — NOT ENCODED</strong>. The VAT threshold stays KES 5M.</p>' +
        '<p class="pack-note">VAT / TOT overlap (KES 5M–25M band): ' + esc(E.TOT_VAT_BAND_TEXT) + ' Source: ITA s.12C(1)–(2); Income Tax (Turnover Tax) Rules 2023 (LN 224/2023) r.3; KRA TOT guidance — confirm the client’s TOT election status on iTax.</p>' +
        '<p class="pack-note">Anything not listed above is not encoded in v0.1 — refer to tax lead.</p>' +
      '</section>';

    var annex = c.rec.flagged.map(function (l, i) {
      var b = l.books, k = l.kra;
      var bLine = b ? c.books.lines[l.pointerLine - 1] : null;
      var kLine = k ? c.kra.lines[l.kraLine - 1] : null;
      var ptrs = '';
      if (b) ptrs += '<div class="annex-ptr"><code>' + esc(l.pointer) + '</code> <code class="q">' + esc(bLine) + '</code></div>';
      if (k) ptrs += '<div class="annex-ptr"><code>' + esc(l.kraPointer) + '</code> <code class="q">' + esc(kLine) + '</code></div>';
      var amtCls = l.atStake ? '' : ' fav';
      var amtTxt = l.atStake ? 'KES ' + kes(l.atStake) + ' at stake' : (l.recoverable ? 'KES ' + kes(l.recoverable) + ' recoverable · 0 at stake' : 'KES 0');
      var totCalc = '';
      if (l.tot && l.type === 'sale' && l.atStake > 0 && l.status === 'Missing in eTIMS' && l.books) {
        totCalc = ' Calculation: TOT 1.5% × ' + kes(l.books.amount_kes) + ' = KES ' + kes(l.atStake) + '.';
      }
      return '<li>' +
        '<div class="annex-head"><span class="annex-id">A' + (i + 1) + '</span><strong>' + esc(l.ref) + ' — ' + esc(l.status) + '</strong><span class="annex-amt' + amtCls + '">' + amtTxt + '</span></div>' +
        ptrs +
        '<p>' + esc(annexExplanation(l)) + ' Rule: ' + esc(l.rule.text) + ' <em>' + esc(l.rule.cite) + '</em>.' + totCalc + '</p>' +
        '</li>';
    }).join('');

    var evidence =
      '<section class="pack-section" data-section="evidence-annexure">' +
        '<h2>3. Evidence annexure</h2>' +
        (c.rec.flagged.length
          ? '<p>Each flagged amount in the discrepancy schedule resolves to the exact CSV row it was computed from. Line numbers are 1-based and include the header row, so <code>#L2</code> is the first data row.</p><ol class="annex">' + annex + '</ol>'
          : '<p class="pack-empty">No flagged amounts — no annexure items. All ' + t.lines + ' lines were matched against <code>data/books/' + code + '.csv</code> and <code>data/kra/' + code + '.csv</code>.</p>') +
      '</section>';

    var recon;
    if (c.regime.vatRegistered) {
      recon =
        '<section class="pack-section" data-section="reconciliation-summary">' +
          '<h2>4. Reconciliation summary</h2>' +
          '<p>' + t.lines + ' lines reviewed: <strong>' + t.matched + ' Matched</strong> · <strong>' + t.flags + ' flagged</strong>. ' +
          'Books sales KES ' + kes(t.salesBooks) + ' → output VAT at 16/116 KES ' + kes(t.outputVatBooks) + '; books purchases KES ' + kes(t.purchasesBooks) + ' → input VAT claimed KES ' + kes(t.inputVatBooks) + '; net VAT per books KES ' + kes(t.netVatBooks) + '.</p>' +
          '<p>KRA extract sales KES ' + kes(t.kraSales) + ' → output VAT KES ' + kes(t.outputVatKra) + '; KRA extract purchases KES ' + kes(t.kraPurchases) + ' → input VAT KES ' + kes(t.inputVatKra) + '.</p>' +
          '<p>Penalty exposure under TPA s.86 (effective 2026-07-01): <strong>KES ' + kes(exp.exposure) + '</strong> — ' + esc(exp.exposure ? exp.basis : 'no tax at stake, exposure KES 0') + '. ' + esc(E.PENALTY_TEXT) + '.</p>' +
        '</section>';
    } else {
      var mkSales = 0, mkPurchases = 0, missingKraRefs = [];
      c.rec.lines.forEach(function (l) {
        if (l.kra && l.status === 'Matched') {
          if (l.type === 'sale') mkSales += Number(l.kra.amount_kes);
          else mkPurchases += Number(l.kra.amount_kes);
        }
      });
      c.rec.flagged.forEach(function (l) { if (l.status === 'Missing in eTIMS') missingKraRefs.push(l.ref); });
      recon =
        '<section class="pack-section" data-section="reconciliation-summary">' +
          '<h2>4. Reconciliation summary</h2>' +
          '<p>' + t.lines + ' lines reviewed: <strong>' + t.matched + ' Matched</strong> · <strong>' + t.flags + ' flagged</strong>. ' +
          'Books sales KES ' + kes(t.salesBooks) + ' → TOT at 1.5% of gross KES ' + kes(t.outputTotBooks) + '; books purchases KES ' + kes(t.purchasesBooks) + ' → no deduction (TOT is a final tax on gross turnover); the client is not VAT-registered (turnover below the KES 5M threshold — VAT Act s.34(1)).</p>' +
          '<p>KRA extract: sales KES ' + kes(mkSales) + ' matched; purchases KES ' + kes(mkPurchases) + ' matched' + (missingKraRefs.length ? '; ' + missingKraRefs.join(', ') + ' has no KRA record' : '') + '.</p>' +
          '<p>Penalty exposure under TPA s.86 (effective 2026-07-01): <strong>KES ' + kes(exp.exposure) + '</strong> — ' + esc(exp.exposure ? exp.basis : 'no tax at stake, exposure KES 0') + '. ' + esc(E.PENALTY_TEXT) + '.</p>' +
        '</section>';
    }

    var footer =
      '<footer class="pack-foot">' +
        '<p class="pack-disclaimer">' + esc(seed.disclaimer) + '</p>' +
        '<p class="pack-prov">Generated ' + esc(seed.today) + ' from <code>data/seed.json</code> (today = ' + esc(seed.today) + '). Sources: <code>data/books/' + code + '.csv</code> (' + c.books.rows.length + ' data rows), <code>data/kra/' + code + '.csv</code> (' + c.kra.rows.length + ' data rows). ' +
        'All figures derived from the seed CSVs; no live KRA / eTIMS / OSCU calls; synthetic client data only.</p>' +
      '</footer>';

    return header + summary + schedule + citations + evidence + recon + footer;
  }

  var PACK_CSS = [
    '*{box-sizing:border-box}',
    'html{-webkit-text-size-adjust:100%}',
    'body{margin:0;background:#eef1ec;color:#101b16;font-family:system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;font-size:13px;line-height:1.5}',
    '.sheet{background:#fff;max-width:860px;margin:24px auto;padding:42px 46px 36px;border-radius:6px;box-shadow:0 2px 4px rgba(15,28,23,.06),0 18px 46px -22px rgba(15,28,23,.35)}',
    'h1{margin:0;font-size:25px;line-height:1.18;letter-spacing:-.02em}',
    'h2{margin:0 0 10px;font-size:13.5px;line-height:1.2;padding-bottom:6px;border-bottom:1px solid #d8dfd6}',
    'p{margin:0 0 8px}',
    'code{font-family:ui-monospace,"Cascadia Mono","Consolas",Menlo,monospace;font-size:10.5px}',
    '.muted{color:#5b6a62}',
    '.pack-top{display:flex;justify-content:space-between;align-items:baseline;gap:16px;border-bottom:2px solid #0f1c17;padding-bottom:10px;margin-bottom:18px}',
    '.pack-brand{font-size:11px;font-weight:750;letter-spacing:.14em;text-transform:uppercase;color:#0e6b4e}',
    '.pack-date{font-size:11.5px;color:#4d5b54}',
    '.pack-sub{color:#4d5b54;margin-top:5px;font-size:12.5px}',
    '.pack-meta{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 26px;margin:16px 0 18px;padding:12px 14px;background:#f6f8f4;border:1px solid #e3e8e0;border-radius:8px}',
    '.pack-meta dt{font-size:9.5px;text-transform:uppercase;letter-spacing:.09em;color:#5b6a62;font-weight:700}',
    '.pack-meta dd{margin:1px 0 0;font-size:12.5px;overflow-wrap:anywhere}',
    '.pack-meta dd.placeholder{font-family:ui-monospace,Consolas,Menlo,monospace;font-size:11.5px;color:#4d5b54}',
    '.pack-regime{margin:-8px 0 16px;padding:9px 12px;border-left:3px solid #0e6b4e;background:#f6f8f4;border-radius:0 8px 8px 0;font-size:11.5px}',
    '.pack-regime-label{display:block;font-size:10.5px;text-transform:none;letter-spacing:.02em;color:#5b6a62;font-weight:700;margin-bottom:3px}',
    '.pack-regime ul{margin:0;padding-left:16px;display:flex;flex-direction:column;gap:2px}',
    '.pack-summary{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin-bottom:22px}',
    '.pack-summary>div{border:1px solid #e3e8e0;border-radius:8px;padding:10px 12px;background:#fff}',
    '.pack-summary span{display:block;font-size:9.5px;text-transform:uppercase;letter-spacing:.08em;color:#5b6a62;font-weight:700}',
    '.pack-summary .tile-lit{text-transform:none;letter-spacing:.02em;font-size:10px}',
    '.pack-summary strong{font-size:19px;font-weight:750}',
    '.pack-summary .is-danger strong{color:#a3271b}',
    '.pack-section{margin-top:22px}',
    '.pack-table{width:100%;border-collapse:collapse;font-size:11.5px;margin-top:6px}',
    '.pack-table-wrap{max-width:100%;overflow-x:auto}',
    '.pack-table-wrap .pack-table{min-width:560px}',
    '.pack-table th{font-size:9px;padding:6px 7px;background:#f1f4ef;border-bottom:1px solid #cdd5cb;color:#43524a;text-align:left;text-transform:uppercase;letter-spacing:.06em}',
    '.pack-table th.num,.pack-table td.num{text-align:right}',
    '.pack-table td{padding:7px;border-bottom:1px solid #e3e8e0;vertical-align:top}',
    '.pack-table td.num{white-space:nowrap}',
    '.pack-table tr{break-inside:avoid}',
    '.pack-table code{overflow-wrap:anywhere}',
    '.pack-note{font-size:11.5px;color:#33443c;background:#f6f8f4;border-left:3px solid #0e6b4e;padding:7px 10px;border-radius:0 6px 6px 0;margin-top:8px}',
    '.pack-note.warn-note{border-left-color:#c98a12;background:#fdf7ea}',
    '.pack-empty{font-size:12px;color:#4d5b54;background:#f6f8f4;border:1px dashed #cdd5cb;border-radius:8px;padding:10px 12px}',
    '.annex{list-style:none;margin:8px 0 0;padding:0;display:flex;flex-direction:column;gap:10px}',
    '.annex li{border:1px solid #e3e8e0;border-radius:8px;padding:10px 12px;break-inside:avoid}',
    '.annex-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12.5px}',
    '.annex-id{font-family:ui-monospace,Consolas,Menlo,monospace;font-size:10.5px;font-weight:700;background:#0f1c17;color:#fff;border-radius:5px;padding:1px 6px}',
    '.annex-amt{margin-left:auto;font-weight:700;color:#a3271b}',
    '.annex-amt.fav{color:#0a5540}',
    '.annex-ptr{margin-top:6px;font-size:11px;display:flex;gap:6px;flex-wrap:wrap;align-items:baseline}',
    '.annex-ptr .q{background:#f4f6f2;border:1px solid #e3e8e0;border-radius:5px;padding:2px 6px;overflow-wrap:anywhere}',
    '.annex p{font-size:11.5px;color:#33443c;margin-top:6px}',
    '.pack-foot{margin-top:26px;padding-top:12px;border-top:2px solid #0f1c17}',
    '.pack-disclaimer{font-weight:700;font-size:12.5px}',
    '.pack-prov{font-size:10.5px;color:#5b6a62;margin-top:5px;line-height:1.5}',
    '@media (max-width:720px){.sheet{margin:0;padding:24px 18px;border-radius:0}.pack-summary{grid-template-columns:repeat(2,minmax(0,1fr))}.pack-meta{grid-template-columns:minmax(0,1fr)}}',
    '@media print{@page{size:A4;margin:13mm 12mm}body{background:#fff;font-size:10.5pt}.sheet{margin:0;padding:0;box-shadow:none;max-width:none;border-radius:0}.pack-section{margin-top:16px}.pack-section h2{break-after:avoid}.pack-summary,.pack-meta{break-inside:avoid}}'
  ].join('\n');

  function buildPackDoc(c) {
    return '<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>Taxproof defence pack — ' + esc(c.meta.code) + ' — ' + esc(state.seed.today) + '</title>\n<style>\n' + PACK_CSS + '\n</style>\n</head>\n<body>\n<article class="sheet">\n' + packBody(c) + '\n</article>\n</body>\n</html>\n';
  }

  function viewDefence(code) {
    var c = state.clients[code];
    var t = c.rec.totals;
    return '' +
      '<div class="pack-toolbar no-print">' +
        '<a class="btn" href="#/client/' + code + '">← Reconciliation</a>' +
        '<span class="chip">' + code + ' · ' + t.flags + ' flagged · KES ' + kes(t.atStake) + ' at stake</span>' +
        '<span class="spacer"></span>' +
        '<button class="btn btn-primary" data-export="' + code + '">Export defence pack (.html)</button>' +
        '<button class="btn" data-print>Print / Save PDF</button>' +
      '</div>' +
      '<article class="sheet" id="pack-sheet">' + packBody(c) + '</article>';
  }

  function exportPack(code) {
    var c = state.clients[code];
    var html = buildPackDoc(c);
    var filename = 'taxproof-defence-' + code + '-' + state.seed.today + '.html';
    var blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { a.remove(); URL.revokeObjectURL(url); }, 5000);
    toast('Exported ' + filename);
  }

  /* ---------- view: ingest ---------- */

  function recomputeIngest() {
    var ing = state.ingest;
    ing.cat = E.categorise(ing.csv.rows, ing.mapping, ing.overrides);
    ing.summary = E.ingestSummary(ing.cat);
  }

  function ingestKpis(s) {
    return '' +
      '<article class="kpi"><span class="kpi-label">Statement rows</span><strong class="kpi-value">' + s.rows + '</strong><span class="kpi-sub">data/mpesa_demo.csv · synthetic</span></article>' +
      '<article class="kpi good"><span class="kpi-label">Money in</span><strong class="kpi-value">' + kes(s.moneyIn) + '</strong><span class="kpi-sub">KES · paid_in column</span></article>' +
      '<article class="kpi warn"><span class="kpi-label">Money out</span><strong class="kpi-value">' + kes(s.moneyOut) + '</strong><span class="kpi-sub">KES · paid_out column</span></article>' +
      '<article class="kpi ' + (s.uncategorised ? 'danger' : '') + '"><span class="kpi-label">Uncategorised</span><strong class="kpi-value">' + s.uncategorised + '</strong><span class="kpi-sub">' + (s.uncategorised ? 'rows need a mapping' : 'every row mapped to an account') + '</span></article>';
  }

  function ingestSummaryRows(s) {
    return s.accounts.map(function (a) {
      var net = a.moneyIn - a.moneyOut;
      return '<tr data-account="' + esc(a.account) + '">' +
        '<td data-label="Account"><div class="cell-body"><strong>' + esc(a.account) + '</strong></div></td>' +
        '<td data-label="Type"><div class="cell-body"><span class="type-' + a.type + '">' + esc(a.type) + '</span></div></td>' +
        '<td data-label="Rows" class="num"><div class="cell-body">' + a.rows + '</div></td>' +
        '<td data-label="Money in" class="num"><div class="cell-body">' + kes(a.moneyIn) + '</div></td>' +
        '<td data-label="Money out" class="num"><div class="cell-body">' + kes(a.moneyOut) + '</div></td>' +
        '<td data-label="Net" class="num"><div class="cell-body"><strong>' + (net < 0 ? '−' : '') + kes(Math.abs(net)) + '</strong></div></td>' +
        '</tr>';
    }).join('');
  }

  function viewIngest(code) {
    var c = state.clients[code];
    var ing = state.ingest;
    var s = ing.summary;

    var mapRows = ing.mapping.map(function (m, i) {
      var hit = ing.cat.filter(function (r) { return r.patternIndex === i && !r.overridden; }).length;
      var opts = ['income', 'expense', 'transfer'].map(function (ty) {
        return '<option value="' + ty + '"' + (m.type === ty ? ' selected' : '') + '>' + ty + '</option>';
      }).join('');
      return '<tr class="' + (hit ? 'map-hit' : '') + '" data-pattern-index="' + i + '">' +
        '<td data-label="#"><div class="cell-body muted">' + (i + 1) + '</div></td>' +
        '<td data-label="Pattern"><div class="cell-body"><span class="pat">' + esc(m.pattern) + '</span></div></td>' +
        '<td data-label="Account"><div class="cell-body"><input class="cell-input" data-map-account="' + i + '" value="' + esc(m.account) + '" aria-label="Account for pattern ' + esc(m.pattern) + '"></div></td>' +
        '<td data-label="Type"><div class="cell-body"><select class="cell-input" data-map-type="' + i + '" aria-label="Type for pattern ' + esc(m.pattern) + '">' + opts + '</select></div></td>' +
        '<td data-label="Rows matched" class="num"><div class="cell-body"><strong data-map-count="' + i + '">' + hit + '</strong></div></td>' +
        '</tr>';
    }).join('');

    var stmtRows = ing.cat.map(function (r) {
      return '<tr data-line="' + r.line + '" data-pattern-index="' + r.patternIndex + '">' +
        '<td data-label="Line"><div class="cell-body"><span class="ln">L' + r.line + '</span></div></td>' +
        '<td data-label="Date"><div class="cell-body">' + esc(r.date) + '</div></td>' +
        '<td data-label="Details" class="det"><div class="cell-body">' + esc(r.details) + '</div></td>' +
        '<td data-label="In" class="num"><div class="cell-body">' + (r.paid_in ? kes(r.paid_in) : '—') + '</div></td>' +
        '<td data-label="Out" class="num"><div class="cell-body">' + (r.paid_out ? kes(r.paid_out) : '—') + '</div></td>' +
        '<td data-label="Balance" class="num"><div class="cell-body">' + kes(r.balance) + '</div></td>' +
        '<td data-label="Pattern"><div class="cell-body"><span class="tag row-pat' + (r.pattern ? '' : ' none') + '">' + esc(r.pattern || 'no match') + '</span></div></td>' +
        '<td data-label="Account"><div class="cell-body"><input class="cell-input" data-row-account="L' + r.line + '" value="' + esc(r.account) + '" aria-label="Account for line ' + r.line + '"><span class="row-ov">' + (r.overridden ? '<span class="override-flag">override</span> <button class="mini" data-row-reset="L' + r.line + '">reset</button>' : '') + '</span></div></td>' +
        '<td data-label="Type"><div class="cell-body"><span class="row-type type-' + r.type + '">' + esc(r.type) + '</span></div></td>' +
        '</tr>';
    }).join('');

    return '' +
      '<section class="page-head">' +
        '<div>' +
          '<p class="eyebrow"><a href="#/console">Console</a> / <a href="#/client/' + code + '">' + code + '</a> / Ingest</p>' +
          '<h1>Statement categoriser</h1>' +
          '<p class="lede">Kenyan M-Pesa statement <code>data/mpesa_demo.csv</code> — synthetic only, no real phone numbers or customer data. Patterns (Fuliza, M-Shwari, Charge, Lipa na M-Pesa, Paybill, Till, Agent, Send Money) map each row to an income, expense or transfer account. Edit a pattern or a single row; totals update live.</p>' +
        '</div>' +
        '<div class="head-actions"><button class="btn" id="ingest-reset" type="button">Reset mapping</button></div>' +
      '</section>' +
      '<section class="kpis" id="ingest-kpis">' + ingestKpis(s) + '</section>' +
      '<section class="panel">' +
        '<div class="panel-head"><h2>Mapping table — pattern → account</h2><span class="panel-note">First matching pattern wins (top to bottom). Edit the account or the type; matched rows update live.</span></div>' +
        '<div class="table-wrap"><table class="resp map-table" id="map-table">' +
          '<thead><tr><th>#</th><th>Pattern (details contains)</th><th>Account</th><th>Type</th><th class="num">Rows matched</th></tr></thead>' +
          '<tbody>' + mapRows + '</tbody>' +
        '</table></div>' +
      '</section>' +
      '<section class="panel">' +
        '<div class="panel-head"><h2>Statement rows — data/mpesa_demo.csv</h2><span class="panel-note">Account is editable per row (override). Line numbers are 1-based incl. header.</span></div>' +
        '<div class="table-wrap"><table class="resp stmt-table" id="stmt-table">' +
          '<thead><tr><th>Line</th><th>Date</th><th>Details</th><th class="num">In</th><th class="num">Out</th><th class="num">Balance</th><th>Pattern</th><th>Account (editable)</th><th>Type</th></tr></thead>' +
          '<tbody>' + stmtRows + '</tbody>' +
        '</table></div>' +
      '</section>' +
      '<section class="panel">' +
        '<div class="panel-head"><h2>Account summary</h2><span class="panel-note">Live totals by account</span></div>' +
        '<div class="table-wrap"><table class="resp sum-table" id="ingest-summary">' +
          '<thead><tr><th>Account</th><th>Type</th><th class="num">Rows</th><th class="num">Money in</th><th class="num">Money out</th><th class="num">Net</th></tr></thead>' +
          '<tbody id="ingest-summary-body">' + ingestSummaryRows(s) + '</tbody>' +
        '</table></div>' +
      '</section>';
  }

  function refreshIngest() {
    recomputeIngest();
    var ing = state.ingest;
    var kp = $('#ingest-kpis');
    if (kp) kp.innerHTML = ingestKpis(ing.summary);
    var sb = $('#ingest-summary-body');
    if (sb) sb.innerHTML = ingestSummaryRows(ing.summary);
    ing.cat.forEach(function (r) {
      var tr = document.querySelector('#stmt-table tr[data-line="' + r.line + '"]');
      if (!tr) return;
      var inp = tr.querySelector('[data-row-account]');
      if (inp && document.activeElement !== inp) inp.value = r.account;
      var ty = tr.querySelector('.row-type');
      if (ty) { ty.textContent = r.type; ty.className = 'row-type type-' + r.type; }
      var pat = tr.querySelector('.row-pat');
      if (pat) { pat.textContent = r.pattern || 'no match'; pat.className = 'tag row-pat' + (r.pattern ? '' : ' none'); }
      var ov = tr.querySelector('.row-ov');
      if (ov) ov.innerHTML = r.overridden ? '<span class="override-flag">override</span> <button class="mini" data-row-reset="L' + r.line + '">reset</button>' : '';
    });
    ing.mapping.forEach(function (m, i) {
      var el = document.querySelector('[data-map-count="' + i + '"]');
      if (el) el.textContent = String(ing.cat.filter(function (r) { return r.patternIndex === i && !r.overridden; }).length);
    });
  }

  function onIngestEdit(ev) {
    if (!state.ingest) return;
    var t = ev.target;
    if (!t || !t.getAttribute) return;
    var ing = state.ingest;
    if (t.hasAttribute('data-map-account')) {
      ing.mapping[Number(t.getAttribute('data-map-account'))].account = t.value;
      refreshIngest();
    } else if (t.hasAttribute('data-map-type')) {
      ing.mapping[Number(t.getAttribute('data-map-type'))].type = t.value;
      refreshIngest();
    } else if (t.hasAttribute('data-row-account')) {
      var key = t.getAttribute('data-row-account');
      var cur = ing.cat.filter(function (r) { return 'L' + r.line === key; })[0];
      if (!cur) return;
      ing.overrides[key] = { account: t.value, type: cur.type };
      refreshIngest();
    }
  }

  function resetIngest() {
    var ing = state.ingest;
    ing.mapping = state.seed.mapping.map(function (m) { return { pattern: m.pattern, account: m.account, type: m.type }; });
    ing.overrides = {};
    recomputeIngest();
    render();
    toast('Mapping reset to seed defaults');
  }

  /* ---------- view: owner card ---------- */

  function viewCard(code) {
    var c = state.clients[code];
    var t = c.rec.totals;
    var nd = E.nextDeadline(c.cal);
    var exp = c.exposure;
    var flagItems = c.rec.flagged.map(function (l) {
      var amt = l.atStake ? kes(l.atStake) : (l.recoverable ? 'fav ' + kes(l.recoverable) : '0');
      return '<li><span><span class="ref">' + esc(l.ref) + '</span>' + statusPill(l.status) + '</span><b>' + amt + '</b></li>';
    }).join('');

    return '' +
      '<div class="card-stage">' +
        '<article class="phone-card" id="owner-card">' +
          '<header class="pc-head"><div class="pc-brand"><span class="pc-mark">T</span> TAXPROOF · MONTHLY SUMMARY</div><div class="pc-period">' + esc(state.seed.period) + '</div></header>' +
          '<div class="pc-client"><h1>' + esc(c.meta.name) + '</h1><p>' + code + ' · PIN ' + esc(c.meta.pin) + ' · ' + esc(c.meta.regimes.join(' · ')) + '</p></div>' +
          '<div class="pc-hero' + (t.atStake ? '' : ' is-zero') + '">' +
            '<span>KES at stake</span>' +
            '<strong>' + kes(t.atStake) + '</strong>' +
            '<em>' + t.flags + ' open ' + (t.flags === 1 ? 'discrepancy' : 'discrepancies') + ' · risk ' + esc(c.risk) + ' · ' + (c.regime.vatRegistered ? 'VAT at 16/116' : 'TOT at 1.5%') + '</em>' +
          '</div>' +
          '<div class="pc-grid">' +
            (c.regime.vatRegistered
              ? '<div><span>Sales on books</span><strong>' + kes(t.salesBooks) + '</strong></div>' +
                '<div><span>Output VAT (16/116)</span><strong>' + kes(t.outputVatBooks) + '</strong></div>' +
                '<div><span>Input VAT claimed</span><strong>' + kes(t.inputVatBooks) + '</strong></div>' +
                '<div><span>Net VAT per books</span><strong>' + kes(t.netVatBooks) + '</strong></div>'
              : '<div><span class="tile-lit">Sales on books</span><strong>' + kes(t.salesBooks) + '</strong></div>' +
                '<div><span class="tile-lit">TOT at 1.5% of gross</span><strong>' + kes(t.outputTotBooks) + '</strong></div>' +
                '<div><span class="tile-lit">Deduction — none (TOT final tax)</span><strong>0</strong></div>' +
                '<div><span class="tile-lit">TOT annual reference</span><strong>' + kes(c.regime.totAnnual || 0) + '</strong></div>') +
          '</div>' +
          (c.rec.flagged.length
            ? '<div class="pc-flags"><div class="pc-flags-head">Open discrepancies</div><ul>' + flagItems + '</ul></div>'
            : '<div class="pc-flags"><div class="pc-flags-head">Open discrepancies</div><ul><li><span class="pill pill-low">All ' + t.lines + ' lines Matched</span><b>0</b></li></ul></div>') +
          '<div class="pc-deadline">' +
            '<div><span>Next deadline</span><strong>' + esc(nd.obligation.replace(' return', '')) + ' · ' + esc(nd.short) + '</strong></div>' +
            '<span class="pill pill-' + (nd.urgency === 'amber' ? 'amber' : (nd.urgency === 'red' ? 'red' : 'neutral')) + '">' + esc(nd.label) + '</span>' +
          '</div>' +
          '<div class="pc-exposure"><span>Penalty exposure (maximum, TPA s.86)</span><strong>KES ' + kes(exp.exposure) + '</strong></div>' +
          '<footer class="pc-foot">' + esc(state.seed.disclaimer) + '<span>Synthetic demo · working date ' + esc(state.seed.today) + ' · books vs KRA extract, ' + t.lines + ' lines reviewed</span></footer>' +
        '</article>' +
        '<aside class="card-side no-print">' +
          '<h2>Send-to-owner summary</h2>' +
          '<p>A single 390 × 844 card the accountant can send to the business owner each month: the figures on the books, ' + (c.regime.vatRegistered ? 'the VAT at 16/116' : 'the TOT at 1.5% of gross') + ', the open discrepancies, the next deadline and the penalty exposure.</p>' +
          '<ul>' +
            '<li>Figures come straight from the client books and the reconciliation: ' + t.lines + ' lines reviewed, ' + t.matched + ' matched, ' + t.flags + ' flagged.</li>' +
            '<li>Deadline and days remaining are computed from the working date ' + esc(state.seed.today) + '.</li>' +
            '<li>The disclaimer travels with the card on every screen and in the defence pack.</li>' +
          '</ul>' +
          '<div class="head-actions">' +
            '<a class="btn" href="#/client/' + code + '">Reconciliation</a>' +
            '<a class="btn" href="#/client/' + code + '/defence">Defence pack</a>' +
          '</div>' +
        '</aside>' +
      '</div>';
  }

  /* ---------- view: rules ---------- */

  function viewRules() {
    var rows = E.RULES.map(function (r) {
      var statusPillHtml = r.status === 'Encoded' ? '<span class="pill pill-low">Encoded</span>' :
        '<span class="pill pill-med">Proposal only — not encoded</span>';
      return '<tr data-rule="' + r.id + '">' +
        '<td data-label="Rule"><div class="cell-body"><span class="rule-title">' + esc(r.title) + '</span></div></td>' +
        '<td data-label="Value encoded" class="val"><div class="cell-body">' + esc(r.value) + '</div></td>' +
        '<td data-label="Effect on checks" class="eff"><div class="cell-body">' + esc(r.effect) + '</div></td>' +
        '<td data-label="Source / status"><div class="cell-body">' + statusPillHtml + '<span class="src-note">' + esc(r.source) + '</span></div></td>' +
        '</tr>';
    }).join('');

    var defs = E.STATUSES.map(function (s) {
      return '<div>' + statusPill(s) + '<p>' + esc(E.STATUS_RULES[s].text) + '</p><p><em>' + esc(E.STATUS_RULES[s].cite) + '</em></p></div>';
    }).join('');

    var notEncoded = state.seed.notEncoded.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('');

    return '' +
      '<section class="page-head">' +
        '<div>' +
          '<p class="eyebrow">Encoded rules · v0.1</p>' +
          '<h1>What Taxproof checks — and what it does not</h1>' +
          '<p class="lede">Every rule below is encoded in the reconciliation engine (<code>engine.js</code>) and cited on the line that fires it. Anything not listed here is out of scope for v0.1 — refer to tax lead.</p>' +
        '</div>' +
        '<div class="head-actions"><a class="btn" href="#/console">← Firm console</a></div>' +
      '</section>' +
      '<div class="proposal-banner"><span class="tag-strong">PROPOSAL ONLY — NOT ENCODED</span> “VAT for everyone” (March 2026) — not applied anywhere. The VAT threshold stays KES 5M.</div>' +
      '<section class="panel">' +
        '<div class="panel-head"><h2>Rule table</h2><span class="panel-note">Working date ' + esc(state.seed.today) + ' · thresholds as encoded</span></div>' +
        '<div class="table-wrap"><table class="resp rules-table" id="rules-table">' +
          '<thead><tr><th>Rule</th><th>Value encoded</th><th>Effect on checks</th><th>Source / status</th></tr></thead>' +
          '<tbody>' + rows + '</tbody>' +
        '</table></div>' +
      '</section>' +
      '<section class="panel">' +
        '<div class="panel-head"><h2>Line statuses</h2><span class="panel-note">Match key: <code>ref</code> (trimmed, case-insensitive) · pointers: <code>data/…csv#L&lt;n&gt;</code> 1-based incl. header</span></div>' +
        '<div class="status-defs">' + defs + '</div>' +
      '</section>' +
      '<div class="grid-2">' +
        '<section class="panel">' +
          '<div class="panel-head"><h2>Not encoded in v0.1 — refer to tax lead</h2></div>' +
          '<div class="panel-body"><ul style="margin:0;padding-left:18px;color:var(--muted);font-size:13px">' + notEncoded + '</ul>' +
          '<p class="muted" style="font-size:12.5px;margin-top:10px">Taxproof v0.1 is an offline working-paper tool: synthetic demo data, no live KRA / eTIMS / OSCU calls, no accounts, no AI chat, no OCR, no SMS scanning.</p></div>' +
        '</section>' +
        '<section class="panel">' +
          '<div class="panel-head"><h2>Penalty exposure formula</h2></div>' +
          '<div class="panel-body">' +
            '<p style="font-size:13.5px"><strong>' + esc(E.PENALTY_TEXT) + '</strong></p>' +
            '<p class="muted" style="font-size:12.5px;margin-top:8px">Company clients: <code>max(round(0.05 × tax due), 100,000)</code>. No tax at stake → KES 0. Individual floor alongside: <strong>KES 10,000</strong>. Effective date: <strong>2026-07-01</strong>.</p>' +
            '<p class="muted" style="font-size:12.5px;margin-top:8px">Worked examples from the seed: TP-B — max(5% × 75,200 = 3,760, 100,000) = KES 100,000; TP-C — max(5% × 32,000 = 1,600, 100,000) = KES 100,000; TP-A — no tax at stake → KES 0.</p>' +
          '</div>' +
        '</section>' +
      '</div>' +
      '<section class="panel"><div class="panel-body"><p class="muted" style="font-size:12.5px"><strong>' + esc(E.DISCLAIMER) + '</strong> Figures are working papers for a licensed accountant; they are not a tax opinion and do not replace review by the firm’s tax lead.</p></div></section>';
  }

  /* ---------- events ---------- */

  document.addEventListener('click', function (ev) {
    var t = ev.target;
    if (!t || !t.closest) return;
    var ptr = t.closest('.ptr[data-pointer]');
    if (ptr) { ev.preventDefault(); highlightPointer(ptr.getAttribute('data-pointer')); return; }
    var exp = t.closest('[data-export]');
    if (exp) { ev.preventDefault(); exportPack(exp.getAttribute('data-export')); return; }
    var pr = t.closest('[data-print]');
    if (pr) { ev.preventDefault(); window.print(); return; }
    var rr = t.closest('[data-row-reset]');
    if (rr) {
      ev.preventDefault();
      var key = rr.getAttribute('data-row-reset');
      delete state.ingest.overrides[key];
      refreshIngest();
      var inp = document.querySelector('#stmt-table [data-row-account="' + key + '"]');
      if (inp) {
        var row = state.ingest.cat.filter(function (r) { return 'L' + r.line === key; })[0];
        if (row) inp.value = row.account;
      }
      return;
    }
    var reset = t.closest('#ingest-reset');
    if (reset) { ev.preventDefault(); resetIngest(); return; }
  });

  document.addEventListener('input', onIngestEdit);
  document.addEventListener('change', onIngestEdit);

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();

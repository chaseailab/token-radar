// Token Radar's dashboard. It reads window.RADAR (written beside dashboard/ by main.ts) and renders
// the ranked board, a filterable table, a per-protocol detail view with the model's own inputs and
// the protocol's farm plan, and the method with its validation. No network: every byte it shows is
// in data.js. The page recomputes each row from the snapshot figures and checks the number
// board.json carries, so the page's code and the board's data are visibly the same arithmetic.
(function () {
  'use strict';

  var DATA = window.RADAR;
  if (!DATA) return;
  var app = document.getElementById('board');
  var state = { q: '', category: 'all', chain: 'all', watchlist: false, verdict: 'all', tab: 'pre-token', sort: 'implied', dir: -1, selected: null };

  var usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
  function fmtUsd(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    if (Math.abs(n) >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (Math.abs(n) >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (Math.abs(n) >= 1e3) return '$' + Math.round(n / 1e3) + 'K';
    return usd.format(n);
  }
  function fmtPct(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    return (n > 0 ? '+' : '') + n.toFixed(2) + '%';
  }
  function fmtSmallUsd(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    if (Math.abs(n) >= 1000) return fmtUsd(n);
    return '$' + n.toFixed(2);
  }
  function fmtAge(days) {
    if (days === null || days === undefined) return 'unknown';
    if (days >= 365) return (days / 365).toFixed(1) + 'y';
    return Math.max(0, Math.round(days)) + 'd';
  }
  function clampGrowth(g) { return Math.min(120, Math.max(-60, (g === null || g === undefined || !isFinite(g)) ? 0 : g)); }
  function ageOf(row) { return (row.age_days === null || row.age_days === undefined) ? 365 : row.age_days; }

  // The model in two functions, the same arithmetic lib/model.ts runs: the comparables fit and the
  // issuance-likelihood model, both fitted on the snapshot and carried in data.js.
  function fittedMcap(row) {
    var adj = DATA.comparables.adjustments[row.category || 'Other'] || 0;
    return Math.pow(10, DATA.comparables.intercept + DATA.comparables.slope * Math.log10(row.tvl_usd) + adj);
  }
  function issueProbability(row) {
    var like = DATA.likelihood;
    var feats = [Math.log10(1 + ageOf(row)), clampGrowth(row.change_7d) / 100];
    var z = like.weights[0];
    for (var j = 0; j < feats.length; j++) z += like.weights[j + 1] * ((feats[j] - like.means[j]) / like.sds[j]);
    return 1 / (1 + Math.exp(-Math.min(30, Math.max(-30, z))));
  }
  function impliedOf(row) {
    var fitted = fittedMcap(row);
    var fdv = fitted / DATA.assumptions.comparables_circulating_share;
    return Math.max(1, Math.round(fdv * issueProbability(row) * DATA.assumptions.launch_circulating_share));
  }
  function recomputeMatches(row) {
    var again = impliedOf(row);
    return Math.abs(again - row.implied_value_usd) <= Math.max(1, row.implied_value_usd * 0.005);
  }

  // The farm plan is the same derivation main.ts writes to board.json: category, chains, TVL and age
  // decide the action, the capital, the hold and every cost and time. No name is special-cased.
  function chainOf(p) { return p.chains && p.chains.length > 0 ? p.chains[0] : 'its main chain'; }
  function capitalFor(p) {
    if (p.tvl_usd >= 5e9) return 250;
    if (p.tvl_usd >= 1e9) return 150;
    if (p.tvl_usd >= 1e8) return 100;
    return 50;
  }
  function holdDaysFor(age) {
    if (age === null || age === undefined) return 30;
    if (age < 180) return 60;
    if (age < 365) return 45;
    return 30;
  }
  function actionFor(p, capital, chain) {
    var c = (p.category || '').toLowerCase();
    var name = p.name;
    if (c.indexOf('lend') >= 0 || c.indexOf('cdp') >= 0 || c.indexOf('collateral') >= 0) return 'Supply $' + capital + ' of USDC to ' + name + ' on ' + chain + ' and keep the position open.';
    if (c.indexOf('dex') >= 0 || c.indexOf('yield') >= 0 || c.indexOf('leveraged farm') >= 0) return 'Provide $' + capital + ' of liquidity to ' + name + "'s main pool on " + chain + ' and keep the position open.';
    if (c.indexOf('bridge') >= 0) return 'Bridge $' + capital + ' of USDC to ' + chain + ' through ' + name + ' and use the bridged funds in its app.';
    if (c.indexOf('staking') >= 0 || c.indexOf('restak') >= 0) return "Stake $" + capital + " of the chain's staking asset through " + name + ' and keep the receipt.';
    if (c.indexOf('perpetual') >= 0 || c.indexOf('derivative') >= 0) return 'Deposit $' + capital + ' of USDC as margin on ' + name + ' and open one small hedge.';
    if (c.indexOf('prediction') >= 0) return 'Fund $' + capital + ' and place one market position on ' + name + '.';
    if (c.indexOf('curator') >= 0 || c.indexOf('allocator') >= 0) return 'Deposit $' + capital + ' into a ' + name + ' vault on ' + chain + ' and keep the shares.';
    if (c.indexOf('stable') >= 0) return 'Mint or deposit $' + capital + ' of the stable asset through ' + name + ' on ' + chain + '.';
    if (c.indexOf('rwa') >= 0) return "Mint $" + capital + " of the protocol's yield asset on " + chain + ' and hold it.';
    if (c.indexOf('insurance') >= 0) return 'Buy $' + capital + ' of cover from ' + name + ' on ' + chain + ' and keep the policy.';
    return 'Deposit $' + capital + ' of USDC into ' + name + ' on ' + chain + ' and keep the position open.';
  }
  function secondActionFor(p, capital, chain) {
    var c = (p.category || '').toLowerCase();
    var name = p.name;
    var half = Math.max(10, Math.round(capital / 2));
    if (c.indexOf('lend') >= 0 || c.indexOf('cdp') >= 0 || c.indexOf('collateral') >= 0) return 'Borrow $' + half + ' against the deposit on ' + name + ' and repay it within the week.';
    if (c.indexOf('dex') >= 0 || c.indexOf('yield') >= 0 || c.indexOf('leveraged farm') >= 0) return 'Swap $' + half + ' through ' + name + "'s main pool on " + chain + ' and add the receipt to a second pool.';
    if (c.indexOf('bridge') >= 0) return 'Bridge a second, smaller amount of $' + half + ' back to the origin chain through ' + name + '.';
    if (c.indexOf('staking') >= 0 || c.indexOf('restak') >= 0) return 'Delegate a second small stake of $' + half + ' through ' + name + ' and keep both receipts.';
    if (c.indexOf('perpetual') >= 0 || c.indexOf('derivative') >= 0) return 'Close the hedge on ' + name + ' and open one small position in the opposite direction.';
    if (c.indexOf('prediction') >= 0) return 'Settle the first market on ' + name + ' and place a second small position.';
    if (c.indexOf('curator') >= 0 || c.indexOf('allocator') >= 0) return 'Deposit $' + half + ' into a second ' + name + ' vault with a different strategy.';
    if (c.indexOf('stable') >= 0) return 'Swap half the position into the paired stable asset on ' + chain + ' and back through ' + name + '.';
    if (c.indexOf('rwa') >= 0) return 'Subscribe to the next issuance window of ' + name + ' with $' + half + '.';
    if (c.indexOf('insurance') >= 0) return 'Open a second, smaller cover of $' + half + ' on a different risk through ' + name + '.';
    return 'Make a second deposit of $' + half + ' into ' + name + ' on ' + chain + ' and keep both positions open.';
  }
  function stepText(step) {
    var s = step.text + ' Cost: ' + step.cost + '. Time: ' + step.time + '.';
    if (s.length > 600) s = s.slice(0, 596) + '...';
    if (s.length < 20) s = s + " Hold the position and check the protocol's own page.";
    return s;
  }
  function farmSteps(p) {
    var chain = chainOf(p);
    var capital = capitalFor(p);
    var hold = holdDaysFor(p.age_days);
    return [
      { text: 'Use a fresh wallet that holds only the funds you plan to farm, and keep its seed phrase offline.', cost: 'under $3 of gas for the first transaction', time: '5 minutes' },
      { text: actionFor(p, capital, chain), cost: '$' + capital + ' of capital and about $' + (capital >= 150 ? 8 : 4) + ' of gas', time: '15 minutes to set up' },
      { text: secondActionFor(p, capital, chain), cost: 'about $' + (capital >= 150 ? 4 : 2) + ' of gas', time: '10 minutes' },
      { text: 'Make one qualifying action each week, such as a deposit, a borrow, a swap or a vote.', cost: 'about $2 of gas a week', time: '10 minutes a week' },
      { text: 'Hold the position for at least ' + hold + ' days so the activity is counted in more than one snapshot.', cost: 'the $' + capital + ' stays in the position', time: hold + ' days' },
      { text: "Before you withdraw, open the protocol's own points or rewards page and claim only from the link it publishes.", cost: 'no fee to check, and never pay to claim', time: '10 minutes' },
      { text: 'Write the wallet, the dates and every transaction in a farm log so you can repeat the position or unwind it.', cost: 'nothing but the log', time: '5 minutes' }
    ].map(stepText);
  }

  // The verdict, from the same numbers board.json carries: the expected airdrop against the
  // risk-free yield on the same capital over the same hold.
  function verdictOf(row) {
    return row.verdict;
  }

  // What the verdict would be if the farmer pool were half the size: the top rows are SKIP
  // because their TVL dilutes the pool, so this line says whether the SKIP sits close to the
  // line or is firm. Only SKIP rows carry it; a FARM already beats the risk-free yield.
  function sensitivityText(v) {
    if (!v || v.half_pool_verdict === undefined) return null;
    var half = fmtSmallUsd(v.half_pool_expected_airdrop_usd);
    var pct = v.half_pool_expected_return_pct.toFixed(2);
    var rf = v.risk_free_yield_pct.toFixed(2);
    if (v.half_pool_verdict === 'FARM') {
      return 'Sensitivity: if the farmer pool were half the size, the expected airdrop would be ' + half + ' (' + pct + '% vs risk-free ' + rf + '%) and the verdict would be FARM — this row sits close to the line.';
    }
    return 'Sensitivity: even with half the farmer pool, the expected airdrop would be ' + half + ' (' + pct + '%), still below the risk-free ' + rf + '% — the SKIP is not marginal.';
  }

  function el(tag, attrs) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        if (k === 'class') node.className = attrs[k];
        else if (k === 'text') node.textContent = attrs[k];
        else if (k === 'html') node.innerHTML = attrs[k];
        else if (k.slice(0, 2) === 'on') node.addEventListener(k.slice(2), attrs[k]);
        else if (attrs[k] !== null && attrs[k] !== undefined) node.setAttribute(k, attrs[k]);
      });
    }
    for (var i = 2; i < arguments.length; i++) {
      var child = arguments[i];
      if (child === null || child === undefined) continue;
      if (Array.isArray(child)) child.forEach(function (c) { if (c) node.appendChild(c); });
      else if (typeof child === 'string') node.appendChild(document.createTextNode(child));
      else node.appendChild(child);
    }
    return node;
  }

  var WL = {};
  (DATA.watchlist || []).forEach(function (s) { WL[s] = true; });

  function readHash() {
    var hash = window.location.hash.replace(/^#/, '');
    if (!hash) return;
    var params = new URLSearchParams(hash);
    if (params.get('q')) state.q = params.get('q');
    if (params.get('p')) state.selected = params.get('p');
    if (params.get('category')) state.category = params.get('category');
    if (params.get('chain')) state.chain = params.get('chain');
    if (params.get('watchlist') === '1') state.watchlist = true;
    if (params.get('verdict')) state.verdict = params.get('verdict');
    if (params.get('tab')) state.tab = params.get('tab');
  }
  function writeHash() {
    var params = new URLSearchParams();
    if (state.q) params.set('q', state.q);
    if (state.category !== 'all') params.set('category', state.category);
    if (state.chain !== 'all') params.set('chain', state.chain);
    if (state.watchlist) params.set('watchlist', '1');
    if (state.verdict !== 'all') params.set('verdict', state.verdict);
    if (state.tab !== 'pre-token') params.set('tab', state.tab);
    if (state.selected) params.set('p', state.selected);
    var next = params.toString();
    if (next) window.history.replaceState(null, '', '#' + next);
    else window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }

  function rows() {
    var q = state.q.trim().toLowerCase();
    return DATA.rows.filter(function (r) {
      if (state.category !== 'all' && (r.category || 'Other') !== state.category) return false;
      if (state.chain !== 'all' && !(r.chains || []).includes(state.chain)) return false;
      if (state.watchlist && !WL[r.slug]) return false;
      if (state.verdict !== 'all' && r.verdict.verdict !== state.verdict) return false;
      if (!q) return true;
      var hay = [r.name, r.slug, r.category, (r.chains || []).join(' ')].join(' ').toLowerCase();
      return hay.indexOf(q) >= 0;
    });
  }
  function sortedRows(list) {
    var key = state.sort;
    return list.slice().sort(function (a, b) {
      var av, bv;
      if (key === 'name') { av = a.name.toLowerCase(); bv = b.name.toLowerCase(); }
      else if (key === 'tvl') { av = a.tvl_usd; bv = b.tvl_usd; }
      else if (key === 'growth') { av = a.change_7d === null ? -Infinity : a.change_7d; bv = b.change_7d === null ? -Infinity : b.change_7d; }
      else if (key === 'age') { av = a.age_days === null ? Infinity : a.age_days; bv = b.age_days === null ? Infinity : b.age_days; }
      else if (key === 'prob') { av = a.probability; bv = b.probability; }
      else { av = a.implied_value_usd; bv = b.implied_value_usd; }
      if (av < bv) return -state.dir;
      if (av > bv) return state.dir;
      return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
    });
  }

  function header() {
    return el('header', { class: 'top' },
      el('div', { class: 'brand' }, el('span', { class: 'mark' }), el('span', { class: 'brand-name', text: 'Token Radar' })),
      el('div', { class: 'top-meta' },
        el('span', { text: 'Snapshot ' + DATA.as_of }),
        el('span', { text: 'DefiLlama protocol index' }),
        el('span', { text: DATA.model_version + ' model' })
      )
    );
  }

  function lede() {
    var v = DATA.validation;
    return el('section', { class: 'lede' },
      el('div', null,
        el('h1', { text: DATA.watchlist_size + ' watchlist protocols, ranked by implied value' }),
        el('p', { text: 'The watchlist is the floor: every protocol with at least $' + Math.round(DATA.floor_usd / 1e6) + 'M of TVL and no token on record. The early radar adds ' + DATA.early_size + ' pre-token protocols below that floor. Implied value is a model, not a promise: it is what a token would be worth if the protocol issued one and the market priced it like the traded protocols.' })
      ),
      el('div', { class: 'facts' },
        el('div', { class: 'fact' }, el('span', { text: 'Watchlist covered' }), el('b', { text: DATA.watchlist_size + ' / ' + DATA.watchlist_size })),
        el('div', { class: 'fact' }, el('span', { text: 'Pre-token rows scored' }), el('b', { text: String(DATA.board_size) })),
        el('div', { class: 'fact' }, el('span', { text: 'Farm verdicts' }), el('b', null, el('span', { class: 'accent', text: String(DATA.farm_count) + ' FARM' }), el('span', { text: ' / ' + (DATA.board_size - DATA.farm_count) + ' skip' }))),
        el('div', { class: 'fact' }, el('span', { text: 'Comparables error (CV)' }), el('b', { text: 'x' + v.comparables_cv_median_factor.toFixed(2) })),
        el('div', { class: 'fact' }, el('span', { text: 'Issuance AUC' }), el('b', { text: v.likelihood_random_auc.toFixed(2) + ' / ' + v.likelihood_walk_forward_auc.toFixed(2) }))
      )
    );
  }

  function controls() {
    var categories = Array.from(new Set(DATA.rows.map(function (r) { return r.category || 'Other'; }))).sort();
    var chains = Array.from(new Set(DATA.rows.reduce(function (acc, r) { return acc.concat(r.chains || []); }, []))).sort();
    var search = el('input', { type: 'search', id: 'q', placeholder: 'Search name, category or chain', value: state.q, 'aria-label': 'Search the board' });
    search.addEventListener('input', function () { state.q = search.value; writeHash(); render(); });
    var catSelect = el('select', { id: 'category', 'aria-label': 'Filter by category' },
      el('option', { value: 'all', text: 'All categories' }),
      categories.map(function (c) { return el('option', { value: c, text: c, selected: c === state.category ? 'selected' : null }); })
    );
    catSelect.addEventListener('change', function () { state.category = catSelect.value; writeHash(); render(); });
    var chainSelect = el('select', { id: 'chain', 'aria-label': 'Filter by chain' },
      el('option', { value: 'all', text: 'All chains' }),
      chains.map(function (c) { return el('option', { value: c, text: c, selected: c === state.chain ? 'selected' : null }); })
    );
    chainSelect.addEventListener('change', function () { state.chain = chainSelect.value; writeHash(); render(); });
    var verdictSelect = el('select', { id: 'verdict', 'aria-label': 'Filter by farm verdict' },
      el('option', { value: 'all', text: 'All verdicts' }),
      el('option', { value: 'FARM', text: 'FARM only', selected: state.verdict === 'FARM' ? 'selected' : null }),
      el('option', { value: 'SKIP', text: 'SKIP only', selected: state.verdict === 'SKIP' ? 'selected' : null })
    );
    verdictSelect.addEventListener('change', function () { state.verdict = verdictSelect.value; writeHash(); render(); });
    var wlCheck = el('input', { type: 'checkbox', id: 'watchlist', checked: state.watchlist ? 'checked' : null });
    wlCheck.addEventListener('change', function () { state.watchlist = wlCheck.checked; writeHash(); render(); });
    var pre = el('button', { type: 'button', 'aria-pressed': state.tab === 'pre-token' ? 'true' : 'false', text: 'Pre-token', onclick: function () { state.tab = 'pre-token'; writeHash(); render(); } });
    var live = el('button', { type: 'button', 'aria-pressed': state.tab === 'live' ? 'true' : 'false', text: 'Live token', onclick: function () { state.tab = 'live'; writeHash(); render(); } });
    return el('div', { class: 'controls' },
      el('div', { class: 'field' }, el('label', { for: 'q', text: 'Search' }), search),
      el('div', { class: 'field' }, el('label', { for: 'category', text: 'Category' }), catSelect),
      el('div', { class: 'field' }, el('label', { for: 'chain', text: 'Chain' }), chainSelect),
      el('div', { class: 'field' }, el('label', { for: 'verdict', text: 'Verdict' }), verdictSelect),
      el('label', { class: 'check', for: 'watchlist' }, wlCheck, 'Watchlist only'),
      el('div', { class: 'field' }, el('span', { class: 'sub', text: 'Token status' }), el('div', { class: 'tabs' }, pre, live)),
      el('span', { class: 'count', text: state.tab === 'pre-token' ? rows().length + ' rows shown' : DATA.live.length + ' live-token protocols' })
    );
  }

  function sortHeader(key, label) {
    return el('th', { scope: 'col' },
      el('button', { type: 'button', onclick: function () { if (state.sort === key) state.dir = -state.dir; else { state.sort = key; state.dir = -1; } render(); } },
        label,
        state.sort === key ? el('span', { 'aria-hidden': 'true', text: state.dir < 0 ? ' v' : ' ^' }) : null
      )
    );
  }

  function boardTable() {
    var list = sortedRows(rows());
    if (list.length === 0) {
      return el('div', { class: 'panel' }, el('div', { class: 'empty' },
        el('h2', { text: 'No protocol matches that filter' }),
        el('p', { text: 'Clear the search or pick another category to see the board again.' }),
        el('button', { class: 'button primary', type: 'button', text: 'Clear filters', onclick: function () { state.q = ''; state.category = 'all'; state.chain = 'all'; state.watchlist = false; state.verdict = 'all'; writeHash(); render(); } })
      ));
    }
    var max = list[0].implied_value_usd || 1;
    var tbody = el('tbody');
    list.forEach(function (r) {
      var growth = r.change_7d === null ? 'n/a' : fmtPct(r.change_7d);
      var growthClass = r.change_7d === null ? '' : r.change_7d >= 0 ? 'pos' : 'neg';
      var verdict = verdictOf(r);
      var tr = el('tr', {
        'data-selected': state.selected === r.slug ? 'true' : 'false',
        tabindex: '0',
        onclick: function () { openDetail(r.slug); },
        onkeydown: function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDetail(r.slug); } }
      },
        el('td', { class: 'num', text: String(r.rank) }),
        el('td', null, el('div', { class: 'name' },
          el('b', { text: r.name }),
          el('span', { class: 'sub', text: (r.category || 'Other') + ' on ' + (r.chains && r.chains.length ? r.chains.slice(0, 2).join(', ') : 'an unnamed chain') })
        )),
        el('td', { class: 'num', text: fmtUsd(r.tvl_usd) }),
        el('td', { class: 'num ' + growthClass, text: growth }),
        el('td', { class: 'num', text: fmtAge(r.age_days) }),
        el('td', { class: 'num', text: (r.probability * 100).toFixed(0) + '%' }),
        el('td', null, el('div', { class: 'implied' },
          el('div', { class: 'bar', 'aria-hidden': 'true' }, el('i', { style: 'width:' + Math.max(3, Math.round((r.implied_value_usd / max) * 100)) + '%' })),
          el('span', { class: 'num', text: fmtUsd(r.implied_value_usd) })
        )),
        el('td', null, el('span', { class: 'verdict ' + verdict.verdict.toLowerCase(), text: verdict.verdict })),
        el('td', null, el('span', { class: 'status' + (WL[r.slug] ? ' watch' : ''), text: WL[r.slug] ? 'watchlist' : 'no token' }))
      );
      tbody.appendChild(tr);
    });
    return el('div', { class: 'panel' },
      el('div', { class: 'table-wrap' },
        el('table', null,
          el('caption', { class: 'sub', text: 'Pre-token protocols, strongest implied value first. Select a row for its model and farm plan.' }),
          el('thead', null, el('tr', null,
            sortHeader('implied', 'Rank'),
            sortHeader('name', 'Protocol'),
            sortHeader('tvl', 'TVL'),
            sortHeader('growth', '7d'),
            sortHeader('age', 'Age'),
            sortHeader('prob', 'P(issues)'),
            sortHeader('implied', 'Implied value'),
            el('th', { scope: 'col', text: 'Farm' }),
            el('th', { scope: 'col', text: 'Token' })
          )),
          tbody
        )
      )
    );
  }

  function liveTable() {
    var tbody = el('tbody');
    DATA.live.forEach(function (r) {
      tbody.appendChild(el('tr', null,
        el('td', { class: 'num', text: 'live' }),
        el('td', null, el('div', { class: 'name' }, el('b', { text: r.name }), el('span', { class: 'sub', text: (r.category || 'Other') + ' on ' + (r.chains && r.chains.length ? r.chains.join(', ') : 'an unnamed chain') }))),
        el('td', { class: 'num', text: fmtUsd(r.tvl_usd) }),
        el('td', { class: 'num ' + (r.change_7d !== null && r.change_7d >= 0 ? 'pos' : 'neg'), text: fmtPct(r.change_7d) }),
        el('td', { class: 'num', text: fmtUsd(r.mcap_usd) }),
        el('td', null, el('span', { class: 'status', text: 'already trades' }))
      ));
    });
    return el('div', { class: 'panel' },
      el('div', { class: 'table-wrap' },
        el('table', null,
          el('caption', { class: 'sub', text: 'Token live: these protocols already trade, so their market cap is a fact, not a model. They are set aside from the pre-token ranking.' }),
          el('thead', null, el('tr', null, el('th', { scope: 'col', text: 'Status' }), el('th', { scope: 'col', text: 'Protocol' }), el('th', { scope: 'col', text: 'TVL' }), el('th', { scope: 'col', text: '7d' }), el('th', { scope: 'col', text: 'Market cap' }), el('th', { scope: 'col', text: 'Token' }))),
          tbody
        )
      )
    );
  }

  function modelPanel() {
    var m = DATA.comparables;
    var v = DATA.validation;
    var a = DATA.assumptions;
    var adjList = Object.keys(m.adjustments).sort().map(function (c) {
      var adj = m.adjustments[c];
      return c + ' ' + (adj >= 0 ? '+' : '') + adj.toFixed(2) + ' dex';
    }).join(', ');
    return el('section', { class: 'panel model' },
      el('h2', { text: 'How implied value is computed' }),
      el('p', { text: 'Every row is scored by one function of the snapshot figures, fitted on the snapshot itself. No protocol name is special-cased, and no row is hand-picked.' }),
      el('div', { class: 'formula' },
        'implied = 10^(' + m.intercept + ' + ' + m.slope + ' x log10(TVL) + category_adj) / ' + a.comparables_circulating_share + ' x P(issues) x ' + a.launch_circulating_share
      ),
      el('h3', { text: 'The comparables fit' }),
      el('p', { text: 'log10(market cap) is regressed on log10(TVL) over the ' + v.comparables_n + ' traded protocols with a market cap above zero. Category adjustments are shrunk by n / (n + 15): ' + (adjList || 'no category has enough traded protocols to move the line') + '. Five-fold cross-validation gives a median absolute error of x' + v.comparables_cv_median_factor.toFixed(2) + ' (x' + v.comparables_cv_median_factor_global.toFixed(2) + ' without the category adjustments): TVL alone explains only part of a token\u2019s value, and the board never hides that.' }),
      el('h3', { text: 'The issuance likelihood' }),
      el('p', { text: 'A logistic model of "does this protocol record a token?", fitted on ' + v.likelihood_n + ' labeled protocols (' + v.likelihood_positives + ' traded, the rest pre-token). Age is the signal: protocols that have run longer with no token look like the traded set. Seven-day growth adds a little separation; TVL adds nothing once age is in, so it is left out. Random 80/20 hold-out AUC ' + v.likelihood_random_auc.toFixed(2) + '; walk-forward hold-out (listed before 2025-06-01 trains, later lists test) AUC ' + v.likelihood_walk_forward_auc.toFixed(2) + '. Seven-day growth does not predict market cap at all: adding it to the comparables fit worsens its hold-out error, so it does not enter the fitted value.' }),
      el('h3', { text: 'Assumptions, stated plainly' }),
      el('ul', null,
        el('li', null, el('b', { text: 'Fully diluted value: ' }), 'fitted market cap / ' + a.comparables_circulating_share + ', on the assumption the traded comparables circulate about half their supply.'),
        el('li', null, el('b', { text: 'Launch float: ' }), 'x ' + a.launch_circulating_share + ', on the assumption a new launch circulates about a quarter of its supply.'),
        el('li', null, el('b', { text: 'Farmer pool: ' }), 'about ' + Math.round(a.farmer_pool_share * 100) + '% of the implied value reaches farmers, split across about one farmer per $' + a.farmer_capital_usd.toLocaleString('en-US') + ' of TVL.'),
        el('li', null, el('b', { text: 'Verdict sensitivity: ' }), 'each detail view also shows what the verdict would be if the farmer pool were half the size, so a SKIP that would flip to FARM reads as close to the line and one that would not reads as a firm SKIP.'),
        el('li', null, el('b', { text: 'Risk-free yield: ' }), (a.risk_free_annual * 100).toFixed(1) + '% a year; the farm verdict compares the expected airdrop against it on the same capital over the same hold.')
      ),
      el('h3', { text: 'What the board covers, and what it does not claim' }),
      el('ul', null,
        el('li', null, 'The watchlist (40 protocols, $50M floor, no token on record) is the floor: every one is ranked. The early radar adds the pre-token protocols below it, and above the floor only the ones the watchlist\u2019s own wrapped/staked/bridge exclusions would also keep. Wrapped products of tokens that already trade (WBTC, Binance staked ETH, USDT0) are left out: they will never issue a token of their own.'),
        el('li', null, '“Records no token” is not “has no token”: a protocol on the list may still have a token its DefiLlama record does not carry.'),
        el('li', null, 'Implied value is an estimate of what a token would be worth if issued and priced like the traded protocols. It does not predict whether or when a token is issued, and it is not a price or investment advice.'),
        el('li', null, 'Source: DefiLlama protocol index, snapshot ' + DATA.as_of + '. The snapshot is sealed: every run reads the same bytes.')
      )
    );
  }

  var dialog = el('dialog', { class: 'detail', id: 'detail', 'aria-labelledby': 'detail-title' });
  dialog.addEventListener('close', function () { state.selected = null; writeHash(); render(); });

  function openDetail(slug) {
    var row = DATA.rows.filter(function (r) { return r.slug === slug; })[0];
    if (!row) return;
    state.selected = slug;
    writeHash();
    dialog.textContent = '';
    var steps = farmSteps(row);
    var verdict = verdictOf(row);
    var again = impliedOf(row);
    var match = recomputeMatches(row);
    dialog.appendChild(el('div', { class: 'detail-head' },
      el('div', null,
        el('span', { class: 'brand-name', text: 'Rank ' + row.rank + ' of ' + DATA.board_size + (WL[row.slug] ? ' · watchlist' : ' · early radar') }),
        el('h2', { id: 'detail-title', text: row.name }),
        el('p', { class: 'sub', text: (row.category || 'Other') + ' on ' + (row.chains && row.chains.length ? row.chains.join(', ') : 'an unnamed chain') + ' · no token on record' })
      ),
      el('button', { class: 'close', type: 'button', 'aria-label': 'Close details', text: 'Close', onclick: function () { dialog.close(); } })
    ));
    dialog.appendChild(el('section', { class: 'detail-section' },
      el('h3', { text: 'Implied value' }),
      el('div', { class: 'equation' },
        el('div', null, el('span', { text: 'TVL' }), el('b', { class: 'num', text: fmtUsd(row.tvl_usd) })),
        el('div', null, el('span', { text: 'Fitted market cap' }), el('b', { class: 'num', text: fmtUsd(row.fitted_mcap_usd) })),
        el('div', null, el('span', { text: 'Category adjustment' }), el('b', { class: 'num', text: (row.category_adjustment_dex >= 0 ? '+' : '') + row.category_adjustment_dex.toFixed(2) + ' dex' })),
        el('div', null, el('span', { text: 'Fully diluted value' }), el('b', { class: 'num', text: fmtUsd(row.fdv_usd) })),
        el('div', null, el('span', { text: 'P(issues)' }), el('b', { class: 'num', text: (row.probability * 100).toFixed(1) + '%' })),
        el('div', null, el('span', { text: 'Launch float' }), el('b', { class: 'num', text: 'x ' + DATA.assumptions.launch_circulating_share })),
        el('div', { class: 'total' }, el('span', { text: 'Implied value' }), el('b', { class: 'num', text: fmtUsd(row.implied_value_usd) }))
      ),
      el('p', { class: 'contrib' }, 'Log-odds ', el('b', { text: String(row.log_odds) }), ': intercept ' + DATA.likelihood.weights[0] + ' · ' + row.contributions.map(function (c) { return c.feature + ' ' + (c.contribution >= 0 ? '+' : '') + c.contribution.toFixed(2); }).join(' · ')),
      el('p', { class: 'sub', text: 'Model ' + DATA.model_version + ': the same function scores every protocol. The page recomputes this row as ' + fmtUsd(again) + (match ? ', the same number board.json carries.' : ' — that differs from the board, so treat the row as stale.') + ' Seven-day growth ' + fmtPct(row.change_7d) + ', age ' + fmtAge(row.age_days) + '. This is an estimate, not a price.' })
    ));
    dialog.appendChild(el('section', { class: 'detail-section' },
      el('h3', { text: 'Farm verdict: ' + verdict.verdict }),
      el('div', { class: 'verdict-box' },
        el('span', { class: 'verdict ' + verdict.verdict.toLowerCase(), text: verdict.verdict }),
        el('p', { text: 'Expected airdrop ' + fmtSmallUsd(verdict.expected_airdrop_usd) + ' per farmer (5% of implied value, one farmer per $1,000 of TVL) against ' + fmtSmallUsd(verdict.gas_usd) + ' of gas and ' + fmtSmallUsd(verdict.opportunity_cost_usd) + ' of forgone risk-free yield on $' + row.capital_usd + ' over ' + row.hold_days + ' days. Expected return ' + verdict.expected_return_pct.toFixed(2) + '% vs risk-free ' + verdict.risk_free_yield_pct.toFixed(2) + '%: ' + (verdict.verdict === 'FARM' ? 'the farm beats leaving the capital idle.' : 'the farm does not beat leaving the capital idle — farm a higher-ranked protocol instead.') })
      ),
      verdict.verdict === 'SKIP' && sensitivityText(verdict) ? el('p', { class: 'sub', text: sensitivityText(verdict) }) : null
    ));
    dialog.appendChild(el('section', { class: 'detail-section' },
      el('h3', { text: 'Farm plan' }),
      el('ol', { class: 'steps' }, steps.map(function (s) {
        var at = s.indexOf(' Cost: ');
        var action = at >= 0 ? s.slice(0, at) : s;
        var tail = at >= 0 ? s.slice(at + 1) : '';
        return el('li', null, el('b', { text: action }), el('span', { class: 'cost', text: tail }));
      }))
    ));
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute('open', '');
    }
  }

  function render() {
    app.textContent = '';
    var shell = el('div', { class: 'shell' });
    shell.appendChild(header());
    shell.appendChild(lede());
    shell.appendChild(controls());
    shell.appendChild(state.tab === 'pre-token' ? boardTable() : liveTable());
    if (state.tab === 'pre-token') shell.appendChild(modelPanel());
    app.appendChild(shell);
    app.setAttribute('aria-busy', 'false');
    if (!dialog.isConnected) app.appendChild(dialog);
    if (state.selected) openDetail(state.selected);
  }

  readHash();
  render();
  window.addEventListener('hashchange', function () {
    // Back/forward or a pasted link: re-read the hash from scratch and re-render.
    state.q = ''; state.category = 'all'; state.chain = 'all'; state.watchlist = false;
    state.verdict = 'all'; state.tab = 'pre-token'; state.selected = null;
    readHash();
    render();
  });
  window.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && dialog.open) dialog.close();
  });
})();

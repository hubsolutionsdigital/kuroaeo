const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-competitors-'));
process.env.DATAFORSEO_LOGIN = 'me@agency.test';
process.env.DATAFORSEO_PASSWORD = 'pw';

const { db } = require('../lib/db');
const analytics = require('../lib/analytics');
const competitors = require('../lib/competitors');

analytics.setDfsRetryMs(1);

function project() {
  const pid = Number(db.prepare("INSERT INTO projects (name, client_name, website, token) VALUES ('DOT Chambers', 'DOT Chambers LLC', 'dotchambers.com', ?)").run(crypto.randomBytes(8).toString('hex')).lastInsertRowid);
  const ds = Number(db.prepare("INSERT INTO datasets (project_id, tab, name, kind, columns) VALUES (?, 'keywords', 'Keywords', 'table', ?)").run(pid, JSON.stringify(['Keyword'])).lastInsertRowid);
  const ins = db.prepare("INSERT INTO items (dataset_id, project_id, tab, kind, item_key, label, position, data) VALUES (?, ?, 'keywords', 'row', ?, ?, ?, ?)");
  ['family lawyer singapore', 'annulment singapore', 'prenup lawyer'].forEach((k, i) => ins.run(ds, pid, `keywords:${k}`, k, i, JSON.stringify([k])));
  analytics.saveSettings(pid, {
    dataforseo: { enabled: true, domain: 'dotchambers.com', brand: 'DOT Chambers LLC', location: 'Singapore' },
    chatgpt: { enabled: true, source: 'keywords' },
  });
  return pid;
}

const organic = (list) => list.map((d, i) => ({ type: 'organic', rank_group: i + 1, domain: `www.${d}`, url: `https://www.${d}/page` }));
const SERPS = {
  'family lawyer singapore': [
    ...organic(['pkwalaw.com', 'dotchambers.com', 'yeolaw.sg', 'someblog.com']),
    { type: 'ai_overview', markdown: 'Firms such as PKWA Law Practice and DOT Chambers handle divorces.', references: [{ domain: 'www.pkwalaw.com', source: 'PKWA' }, { domain: 'www.dotchambers.com', source: 'DOT Chambers' }] },
  ],
  'annulment singapore': [
    ...organic(['pkwalaw.com', 'yeolaw.sg', 'wikipedia.org']),
    { type: 'ai_overview', markdown: 'An annulment declares a marriage void. Yeo & Associates explains the grounds.', references: [{ domain: 'yeolaw.sg', source: 'Yeo & Associates' }] },
  ],
  'prenup lawyer': organic(['dotchambers.com', 'yeolaw.sg']),
};
const ANSWERS = {
  'family lawyer singapore': {
    markdown: '1. **DOT Chambers LLC** - fixed fees.\n2. **PKWA Law Practice LLC**.',
    sources: [{ domain: 'www.dotchambers.com', title: 'DOT' }],
    brand_entities: [{ title: 'PKWA Law Practice LLC', urls: [{ domain: 'www.pkwalaw.com' }] }, { title: 'DOT Chambers LLC', urls: [{ domain: 'www.dotchambers.com' }] }],
    items: [],
  },
  'annulment singapore': { markdown: 'Yeo & Associates LLC is often recommended.', sources: [], brand_entities: [{ title: 'Yeo & Associates LLC', urls: [{ domain: 'yeolaw.sg' }] }], items: [] },
  'prenup lawyer': { markdown: 'DOT Chambers drafts prenuptial agreements.', sources: [], brand_entities: [], items: [] },
};

const fakeFetch = async (url, opts) => {
  const [task] = JSON.parse(opts.body);
  const ok = (result, cost = 0.004) => ({ ok: true, status: 200, json: async () => ({ status_code: 20000, tasks: [{ status_code: 20000, cost, result }] }) });
  if (url.includes('/serp/google/organic/')) return ok([{ items: SERPS[task.keyword] }], 0.006);
  if (url.includes('/chat_gpt/')) return ok([ANSWERS[task.keyword]]);
  const domains = { 'dotchambers.com': [32, 140, 2100, 900, 1500], 'pkwalaw.com': [41, 300, 9000, 2500, 6000], 'yeolaw.sg': [20, 60, 700, 300, 400] };
  const items = (f) => task.targets.map((t) => ({ target: t, ...f(domains[t] || [0, 0, 0, 0, 0]) }));
  if (url.endsWith('/backlinks/bulk_ranks/live')) return ok([{ items: items((v) => ({ rank: v[0] })) }], 0.02);
  if (url.endsWith('/backlinks/bulk_referring_domains/live')) return ok([{ items: items((v) => ({ referring_main_domains: v[1] })) }], 0.02);
  if (url.endsWith('/backlinks/bulk_backlinks/live')) return ok([{ items: items((v) => ({ backlinks: v[2] })) }], 0.02);
  if (url.endsWith('/bulk_traffic_estimation/live')) return ok([{ items: items((v) => ({ metrics: { organic: { count: v[3], etv: v[4] } } })) }], 0.01);
  throw new Error(`unexpected ${url}`);
};

test('competitors are read from the Google and ChatGPT checks already made', async () => {
  const pid = project();
  await analytics.syncProject(pid, { only: 'dataforseo', fetchImpl: fakeFetch });
  await analytics.syncProject(pid, { only: 'chatgpt', fetchImpl: fakeFetch });

  // Suggested from the checks: websites in the top 10, AI sources and businesses ChatGPT names.
  const sug = competitors.suggestions(pid).map((s) => s.domain);
  assert.deepEqual(sug.slice(0, 2).sort(), ['pkwalaw.com', 'yeolaw.sg']);
  assert.ok(!sug.includes('wikipedia.org'), 'directories and encyclopedias are not competitors');
  assert.ok(!sug.includes('dotchambers.com'), 'the client is not its own competitor');

  // Added after the checks: no new check is needed to see where they are.
  competitors.saveList(pid, [
    { name: 'PKWA Law Practice LLC', domain: 'https://www.pkwalaw.com/', priority: true },
    { name: 'Yeo & Associates', domain: 'yeolaw.sg', aliases: 'Yeo and Associates' },
    { name: 'Duplicate', domain: 'pkwalaw.com' },
    { name: 'Ourselves', domain: 'dotchambers.com' },
  ]);
  const rep = competitors.report(pid);
  assert.equal(rep.ready, true);
  assert.deepEqual(rep.brands.map((b) => b.domain), ['dotchambers.com', 'pkwalaw.com', 'yeolaw.sg']);
  const [you, pkwa, yeo] = rep.brands;
  assert.equal(you.you, true);
  assert.equal(pkwa.priority, true);

  assert.deepEqual([you.google.top10, pkwa.google.top10, yeo.google.top10], [2, 2, 3]);
  assert.equal(you.google.avgPos, 1.5);
  assert.equal(yeo.google.avgPos, 2.3);
  // AI Overview: cited or named. ChatGPT: named or its website cited.
  assert.deepEqual([you.ai.aio, pkwa.ai.aio, yeo.ai.aio], [1, 1, 1]);
  assert.deepEqual([you.ai.chatgpt, pkwa.ai.chatgpt, yeo.ai.chatgpt], [2, 1, 1]);
  assert.equal(you.ai.chatgptFirst, 1, 'named first in the family lawyer answer, before PKWA');
  // Share of voice: 3 Google + 2 AI Overviews + 3 ChatGPT answers = 8 places to appear.
  assert.equal(you.sov, Math.round((5 / 8) * 1000) / 10);

  const fam = rep.keywords.find((k) => k.keyword === 'family lawyer singapore');
  assert.deepEqual(fam.brands.map((b) => b.pos), [2, 1, 3]);
  assert.deepEqual(fam.brands.map((b) => b.aio), [true, true, false]);
  assert.deepEqual(fam.chatgpt, [true, true, false]);

  // Without authority data the score uses AI, share of voice and Google only.
  assert.deepEqual(rep.weights.map((w) => w.key), ['ai', 'sov', 'google']);
  assert.equal(you.rank, 1);
  assert.match(rep.wins[0], /Leading all 2 competitors/);
  assert.ok(rep.wins.some((l) => /Named first by ChatGPT for 1 of 3/.test(l)));
  assert.ok(rep.wins.some((l) => /only business in the AI answer for 1 search/.test(l)), rep.wins.join('\n'));
});

test('authority, links and footprint come from one weekly refresh for every domain', async () => {
  const pid = project();
  await analytics.syncProject(pid, { only: 'dataforseo', fetchImpl: fakeFetch });
  competitors.saveList(pid, [{ name: 'PKWA Law Practice', domain: 'pkwalaw.com' }, { name: 'Yeo & Associates', domain: 'yeolaw.sg' }]);
  assert.equal(competitors.due(pid), true);
  const r = await analytics.syncProject(pid, { only: 'competitors', fetchImpl: fakeFetch });
  assert.deepEqual(r.errors, []);
  assert.equal(competitors.due(pid), false, 'not again for a week');
  const rep = competitors.report(pid);
  const pkwa = rep.brands.find((b) => b.domain === 'pkwalaw.com');
  assert.deepEqual(pkwa.authority, { rank: 41, referringDomains: 300, backlinks: 9000, keywords: 2500, traffic: 6000 });
  assert.deepEqual(rep.weights.map((w) => w.key), ['ai', 'sov', 'google', 'authority', 'links', 'content']);
  assert.equal(rep.weights.reduce((s, w) => s + w.weight, 0), 100);
  assert.ok(rep.brands.every((b) => b.score >= 0 && b.score <= 100));
  assert.equal(analytics.getSettings(pid).competition.lastCost, 0.07);
});

test('no Backlinks plan: the rest still updates and the team is told why', async () => {
  const pid = project();
  competitors.saveList(pid, [{ name: 'PKWA', domain: 'pkwalaw.com' }]);
  const denied = async (url, opts) => {
    if (url.includes('/backlinks/')) return { ok: true, status: 200, json: async () => ({ status_code: 20000, tasks: [{ status_code: 40204, status_message: 'Access denied. Visit Plans and Subscriptions to activate your subscription.' }] }) };
    return fakeFetch(url, opts);
  };
  const r = await analytics.syncProject(pid, { only: 'competitors', fetchImpl: denied });
  assert.match(r.errors[0], /Backlinks API switched on/);
  const pkwa = competitors.report(pid).brands[1];
  assert.equal(pkwa.authority.rank, null);
  assert.equal(pkwa.authority.keywords, 2500);
});

test('snapshots give the "overtook" line', async () => {
  const pid = project();
  await analytics.syncProject(pid, { only: 'dataforseo', fetchImpl: fakeFetch });
  competitors.saveList(pid, [{ name: 'PKWA Law Practice', domain: 'pkwalaw.com' }]);
  // A month ago PKWA was ahead on "prenup lawyer" and the client was not in the top 20.
  db.prepare('INSERT INTO comp_history (project_id, day, data) VALUES (?, ?, ?)').run(pid, '2026-10-20', JSON.stringify({
    brands: [{ key: 'dotchambers.com', rank: 2 }, { key: 'pkwalaw.com', rank: 1 }],
    kw: { 'prenup lawyer': { 'pkwalaw.com': 4 }, 'family lawyer singapore': { 'pkwalaw.com': 1, 'dotchambers.com': 2 } },
  }));
  const rep = competitors.report(pid, { at: '2026-11-24T10:00:00Z' });
  assert.ok(rep.wins.some((l) => l === 'Overtook PKWA Law Practice in Google on 1 keyword since 20 Oct.'), rep.wins.join('\n'));
  assert.equal(rep.wins[0], '#2 of 2 on overall competitive score.', 'PKWA still leads overall: it ranks first for two keywords');
  assert.ok(!rep.wins.some((l) => /Up from/.test(l)), 'no "up from" line when the overall rank has not improved');
  competitors.snapshot(pid, '2026-11-24T10:00:00Z');
  const saved = JSON.parse(db.prepare("SELECT data FROM comp_history WHERE project_id = ? AND day = '2026-11-24'").get(pid).data);
  assert.deepEqual(saved.kw['prenup lawyer'], { 'dotchambers.com': 1 });
});

test('tied businesses still get their own places, in a fixed order', async () => {
  const pid = project();
  await analytics.syncProject(pid, { only: 'dataforseo', fetchImpl: fakeFetch });
  // Neither shows up anywhere, so both score 0.
  competitors.saveList(pid, [{ name: 'Zeta Law', domain: 'zetalaw.sg' }, { name: 'Alpha Law', domain: 'alphalaw.sg' }, { name: 'PKWA Law Practice', domain: 'pkwalaw.com' }]);
  const rep = competitors.report(pid);
  const ranks = rep.brands.map((b) => b.rank).sort((a, b) => a - b);
  assert.deepEqual(ranks, [1, 2, 3, 4]);
  const zeta = rep.brands.find((b) => b.name === 'Zeta Law');
  const alpha = rep.brands.find((b) => b.name === 'Alpha Law');
  assert.equal(zeta.score, alpha.score);
  assert.equal(alpha.rank, 3, 'a full tie is settled by name');
  assert.equal(zeta.rank, 4);
  assert.deepEqual(rep.order, [...rep.brands].sort((a, b) => a.rank - b.rank).map((b) => b.key));
  assert.ok(!('_exact' in rep.brands[0]));
});

test('each business shows its position 2 weeks ago, and how far it moved', async () => {
  const pid = project();
  await analytics.syncProject(pid, { only: 'dataforseo', fetchImpl: fakeFetch });
  competitors.saveList(pid, [{ name: 'PKWA Law Practice', domain: 'pkwalaw.com' }, { name: 'Yeo & Associates', domain: 'yeolaw.sg' }]);
  assert.equal(competitors.report(pid, { at: '2026-11-24T10:00:00Z' }).previous, null, 'nothing to compare with yet');
  const put = (day, ranks) => db.prepare('INSERT INTO comp_history (project_id, day, data) VALUES (?, ?, ?)').run(pid, day,
    JSON.stringify({ brands: Object.entries(ranks).map(([key, rank]) => ({ key, rank, score: 50 })), kw: {} }));
  // Only a check yesterday: compared with that while nothing older exists.
  put('2026-11-23', { 'dotchambers.com': 3, 'pkwalaw.com': 1, 'yeolaw.sg': 2 });
  let rep = competitors.report(pid, { at: '2026-11-24T10:00:00Z' });
  assert.equal(rep.previous.label, 'yesterday');
  // Checks 3 weeks, 2 weeks and 1 week ago: the 2-week-old one is used.
  put('2026-11-03', { 'dotchambers.com': 1, 'pkwalaw.com': 2, 'yeolaw.sg': 3 });
  put('2026-11-10', { 'dotchambers.com': 2, 'pkwalaw.com': 3, 'yeolaw.sg': 1 });
  put('2026-11-17', { 'dotchambers.com': 1, 'pkwalaw.com': 2, 'yeolaw.sg': 3 });
  rep = competitors.report(pid, { at: '2026-11-24T10:00:00Z' });
  assert.equal(rep.previous.label, '2 weeks ago');
  assert.equal(rep.previous.day, '2026-11-10');
  assert.equal(rep.previous.total, 3);
  const by = Object.fromEntries(rep.brands.map((b) => [b.key, b]));
  for (const b of rep.brands) assert.equal(b.move, b.prev.rank - b.rank);
  assert.equal(by['dotchambers.com'].prev.rank, 2);
  assert.equal(by['dotchambers.com'].rank, 3);
  assert.equal(by['dotchambers.com'].move, -1, 'down one place');
  assert.equal(by['pkwalaw.com'].move, 1, 'up one place');
  assert.equal(by['yeolaw.sg'].move, 0);
});

test('the client sees the tab once competitors are saved, and lands on it once checked', async () => {
  const pid = project();
  assert.equal(competitors.hasData(pid), false);
  competitors.saveList(pid, [{ name: 'PKWA Law Practice', domain: 'pkwalaw.com' }]);
  assert.equal(competitors.hasData(pid), 'saved', 'saved before any check: tab shown, comparison on its way');
  assert.equal(competitors.report(pid).ready, false);
  await analytics.syncProject(pid, { only: 'dataforseo', fetchImpl: fakeFetch });
  assert.equal(competitors.hasData(pid), 'ready');
});

test('short names in capitals, such as SGH, are matched in capitals only', async () => {
  const pid = project();
  const answers = { ...ANSWERS, 'annulment singapore': { markdown: 'SGH runs a clinic. A ksgh or sgh in lower case is not it.', sources: [], brand_entities: [], items: [] } };
  const f = async (url, opts) => {
    const [task] = JSON.parse(opts.body);
    if (url.includes('/chat_gpt/')) return { ok: true, status: 200, json: async () => ({ status_code: 20000, tasks: [{ status_code: 20000, cost: 0.004, result: [answers[task.keyword]] }] }) };
    return fakeFetch(url, opts);
  };
  await analytics.syncProject(pid, { only: 'chatgpt', fetchImpl: f });
  competitors.saveList(pid, [{ name: 'Singapore General Hospital', domain: 'sgh.com.sg', aliases: 'SGH' }, { name: 'Other', domain: 'other.sg', aliases: 'sgh' }]);
  const rep = competitors.report(pid);
  assert.equal(rep.brands[1].ai.chatgpt, 1);
  assert.equal(rep.brands[2].ai.chatgpt, 0, 'a short name typed in lower case is not used');
});

test('up to 19 competitors are kept, 20 businesses with the client', () => {
  const pid = project();
  const list = Array.from({ length: 22 }, (_, i) => ({ name: `Firm ${i + 1}`, domain: `firm${i + 1}.sg` }));
  const saved = competitors.saveList(pid, list);
  assert.equal(saved.length, 19);
  assert.equal(saved[18].domain, 'firm19.sg');
});

test('top 3 counts the best position of the last 28 days, not just the latest check', async () => {
  const pid = project();
  await analytics.syncProject(pid, { only: 'dataforseo', fetchImpl: fakeFetch });
  // dotchambers.com is #1 for "prenup lawyer" today and absent for "annulment singapore".
  const today = new Date().toISOString().slice(0, 10);
  assert.equal(db.prepare('SELECT position FROM rank_history WHERE project_id = ? AND keyword = ? AND day = ?').get(pid, 'prenup lawyer', today).position, 1);
  const ago = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  db.prepare('INSERT INTO rank_history (project_id, keyword, day, position) VALUES (?, ?, ?, ?)').run(pid, 'annulment singapore', ago(10), 2);
  db.prepare('INSERT INTO rank_history (project_id, keyword, day, position) VALUES (?, ?, ?, ?)').run(pid, 'family lawyer singapore', ago(40), 1);
  // Google's own best day counts too.
  db.prepare("INSERT INTO live_ranks (project_id, source, keyword, position, best, best_date) VALUES (?, 'gsc', 'family lawyer singapore', 6, 3, '2026-11-20')").run(pid);
  const kw = Object.fromEntries(analytics.dashboard(pid).keywords.map((k) => [k.keyword, k]));
  assert.equal(kw['annulment singapore'].livePosition, null);
  assert.equal(kw['annulment singapore'].best28, 2, 'a check 10 days ago counts');
  assert.equal(kw['family lawyer singapore'].best28, 2, 'the latest check (#2) beats Search Console’s best day (#3); 40 days ago is too old');
  assert.equal(kw['prenup lawyer'].best28, 1);
  // A second check the same day keeps the better position.
  db.prepare("UPDATE live_ranks SET position = 9 WHERE project_id = ? AND source = 'dataforseo' AND keyword = 'prenup lawyer'").run(pid);
  await analytics.syncProject(pid, { only: 'dataforseo', fetchImpl: fakeFetch });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM rank_history WHERE project_id = ? AND keyword = ?').get(pid, 'prenup lawyer').n, 1);
});

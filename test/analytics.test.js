const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ExcelJS = require('exceljs');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-analytics-'));
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
process.env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify({
  client_email: 'portal@demo.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
});
process.env.SEMRUSH_API_KEY = 'test-key';

const { db } = require('../lib/db');
const analytics = require('../lib/analytics');
const { parseWorkbook } = require('../lib/excel');

function project() {
  const r = db.prepare("INSERT INTO projects (name, token) VALUES ('Demo', ?)").run(crypto.randomBytes(8).toString('hex'));
  return Number(r.lastInsertRowid);
}

test('reads months the way people write them', () => {
  assert.equal(analytics.toMonth('Oct 2026'), '2026-10');
  assert.equal(analytics.toMonth('October 2026'), '2026-10');
  assert.equal(analytics.toMonth('2026-10-05'), '2026-10');
  assert.equal(analytics.toMonth('10/2026'), '2026-10');
  assert.equal(analytics.toMonth(new Date(Date.UTC(2026, 9, 1))), '2026-10');
  assert.equal(analytics.toMonth('Phase 1'), null);
});

test('syncs Search Console, GA4 and SEMrush into monthly numbers', async () => {
  const pid = project();
  analytics.saveSettings(pid, {
    gscSite: 'sc-domain:example.com', ga4Property: '123456', start: '2026-10',
    semrush: { enabled: true, clientToggle: true, domain: 'example.com', database: 'sg' },
  });
  // A keyword sheet so the dashboard has tracked keywords to match.
  const ds = Number(db.prepare("INSERT INTO datasets (project_id, tab, name, kind, columns) VALUES (?, 'keywords', 'Keywords', 'table', ?)")
    .run(pid, JSON.stringify(['No.', 'Keyword', 'Existing Ranking', 'Actual Ranking (Month 1)'])).lastInsertRowid);
  const ins = db.prepare("INSERT INTO items (dataset_id, project_id, tab, kind, item_key, label, position, data) VALUES (?, ?, 'keywords', 'row', ?, ?, ?, ?)");
  ins.run(ds, pid, 'keywords:hearing aids', 'hearing aids', 0, JSON.stringify([1, 'hearing aids', '>100', 8]));
  ins.run(ds, pid, 'keywords:hearing test', 'hearing test', 1, JSON.stringify([2, 'hearing test', 40, 25]));

  const calls = [];
  const fakeFetch = async (url, opts = {}) => {
    calls.push(url);
    const json = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
    if (url.startsWith('https://oauth2.googleapis.com/token')) {
      const assertion = new URLSearchParams(opts.body).get('assertion');
      assert.equal(assertion.split('.').length, 3, 'signed JWT');
      return json({ access_token: 'tok', expires_in: 3600 });
    }
    if (url.includes('searchAnalytics')) {
      const body = JSON.parse(opts.body);
      if (body.dimensions[0] === 'date') {
        return json({ rows: [
          { keys: ['2026-10-01'], clicks: 10, impressions: 100, position: 20 },
          { keys: ['2026-10-02'], clicks: 30, impressions: 300, position: 10 },
          { keys: ['2026-11-01'], clicks: 80, impressions: 500, position: 8 },
        ] });
      }
      // Keyword positions are filtered to the client's country (Singapore by default).
      assert.equal(body.dimensionFilterGroups[0].filters[0].expression, 'sgp');
      if (body.dimensions[1] === 'date') {
        return json({ rows: [
          { keys: ['Hearing Aids', '2026-10-03'], clicks: 2, impressions: 40, position: 9.2 },
          { keys: ['Hearing Aids', '2026-10-05'], clicks: 3, impressions: 50, position: 4 },
          { keys: ['hearing test', '2026-10-04'], clicks: 0, impressions: 5, position: 15 },
          // One search, shown as a link in the AI Overview: counted as position 1 by Search Console.
          { keys: ['hearing test', '2026-10-06'], clicks: 0, impressions: 1, position: 1 },
        ] });
      }
      return json({ rows: [{ keys: ['Hearing Aids'], clicks: 12, impressions: 400, position: 7.4 }] });
    }
    if (url.includes('analyticsdata')) {
      const body = JSON.parse(opts.body);
      if (body.dimensions.length === 1) {
        return json({ rows: [
          { dimensionValues: [{ value: '202610' }], metricValues: [{ value: '200' }, { value: '5' }, { value: '0' }] },
          { dimensionValues: [{ value: '202611' }], metricValues: [{ value: '260' }, { value: '9' }, { value: '0' }] },
        ] });
      }
      return json({ rows: [
        { dimensionValues: [{ value: '202611' }, { value: 'chatgpt.com' }], metricValues: [{ value: '6' }] },
        { dimensionValues: [{ value: '202611' }, { value: 'perplexity.ai' }], metricValues: [{ value: '2' }] },
      ] });
    }
    if (url.startsWith('https://api.semrush.com/')) {
      return { ok: true, status: 200, text: async () => 'Keyword;Position;Search Volume;Url\nhearing aids;6;2900;https://example.com/hearing-aids\n' };
    }
    throw new Error(`unexpected ${url}`);
  };

  const r = await analytics.syncProject(pid, { fetchImpl: fakeFetch });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.synced, ['gsc', 'ga4', 'semrush']);

  const d = analytics.dashboard(pid);
  assert.equal(d.series.gsc.clicks['2026-10'], 40);
  assert.equal(d.series.gsc.impressions['2026-10'], 400);
  assert.equal(d.series.gsc.position['2026-10'], 12.5, 'impression-weighted average position');
  assert.equal(d.series.ga4.organic_key_events['2026-11'], 9);
  assert.equal(d.series.ga4.ai_sessions['2026-11'], 8);
  const kw = d.keywords.find((k) => k.keyword === 'hearing aids');
  assert.equal(kw.gscPosition, 7.4);
  assert.equal(kw.gscBest, 4, 'best single day');
  assert.equal(kw.start, 101, 'ranking when we started, from the sheet');
  assert.equal(kw.reported, 8);
  assert.equal(kw.reportedLabel, 'Month 1');
  // Read-only month-by-month report for the Performance view.
  assert.deepEqual(d.rankingReport.months.map((m) => m.label), ['Month 1']);
  assert.deepEqual(d.rankingReport.rows[0], { keyword: 'hearing aids', volume: null, start: '>100', months: [{ rank: 8, target: null }], next: null, ai: [] });
  assert.equal(kw.gscBestDate, '2026-10-05');
  assert.ok(Math.abs(kw.gscAvg28 - (9.2 * 40 + 4 * 50) / 90) < 1e-9, '28-day average weighted by searches');
  assert.equal(kw.gscImpr28, 90);
  const test2 = d.keywords.find((k) => k.keyword === 'hearing test');
  assert.equal(test2.gscPosition, null, 'no data this week');
  assert.equal(test2.gscBest, 15, 'a day with a single search is not the best day');
  assert.equal(kw.semrushPosition, 6);
  assert.deepEqual(d.timelines.seo.map((p) => [p.label, p.top10]), [['Start', 0], ['Month 1', 1]]);
});

test('keeps SEMrush out of the client view until it is allowed', async () => {
  const pid = project();
  analytics.saveSettings(pid, { semrush: { enabled: true, clientToggle: false, domain: 'example.com' } });
  db.prepare("INSERT INTO live_ranks (project_id, source, keyword, position) VALUES (?, 'semrush', 'x', 3)").run(pid);
  assert.equal(analytics.dashboard(pid).sources.semrush, false);
  assert.equal(analytics.dashboard(pid, { forAdmin: true }).sources.semrush, true);
});

test('imports monthly business numbers and Search Console exports from Excel', async () => {
  const pid = project();
  const wb = new ExcelJS.Workbook();
  const biz = wb.addWorksheet('Business');
  biz.addRow(['Month', 'Enquiries', 'Revenue (S$)']);
  biz.addRow([new Date(Date.UTC(2026, 9, 1)), 12, 'S$4,200']);
  biz.addRow(['Nov 2026', 18, 6100]);
  const dates = wb.addWorksheet('Dates');
  dates.addRow(['Date', 'Clicks', 'Impressions', 'CTR', 'Position']);
  dates.addRow(['2026-10-01', 5, 50, '10%', 9]);
  dates.addRow(['2026-10-02', 5, 150, '3%', 13]);
  const sheets = await parseWorkbook(Buffer.from(await wb.xlsx.writeBuffer()));
  const r = analytics.importMetricSheets(pid, sheets);
  assert.equal(r.found.length, 2);
  const d = analytics.dashboard(pid);
  assert.equal(d.series.manual.Enquiries['2026-10'], 12);
  assert.equal(d.series.manual['Revenue (S$)']['2026-10'], 4200);
  assert.equal(d.series.gsc.clicks['2026-10'], 10);
  assert.equal(d.series.gsc.position['2026-10'], 12);
});

test('parses SEMrush errors clearly', () => {
  assert.throws(() => analytics.parseSemrush('ERROR 50 :: NOTHING FOUND'), /SEMrush: ERROR 50/);
});

test('reads Google data through a connected Google account instead of a key', async () => {
  process.env.GOOGLE_CLIENT_ID = 'client-id';
  process.env.GOOGLE_CLIENT_SECRET = 'client-secret';
  analytics.setSecret('test-secret');
  const pid = project();
  analytics.saveSettings(pid, { gscSite: 'sc-domain:example.com' });

  const grants = [];
  const auth = [];
  const fakeFetch = async (url, opts = {}) => {
    const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
    if (url === 'https://oauth2.googleapis.com/token') {
      const b = new URLSearchParams(opts.body);
      grants.push(b.get('grant_type'));
      if (b.get('grant_type') === 'authorization_code') {
        assert.equal(b.get('code'), 'the-code');
        const idToken = `x.${Buffer.from(JSON.stringify({ email: 'seo@hubsolutions.one' })).toString('base64url')}.y`;
        return json({
          access_token: 'first', expires_in: 1, refresh_token: 'refresh-123', id_token: idToken,
          scope: 'openid email https://www.googleapis.com/auth/webmasters.readonly https://www.googleapis.com/auth/analytics.readonly https://www.googleapis.com/auth/drive.readonly',
        });
      }
      assert.equal(b.get('refresh_token'), 'refresh-123');
      return json({ access_token: 'refreshed', expires_in: 3600 });
    }
    if (url.startsWith('https://oauth2.googleapis.com/revoke')) { grants.push('revoke'); return json({}); }
    auth.push(opts.headers.Authorization);
    if (url.endsWith('/webmasters/v3/sites')) return json({ siteEntry: [{ siteUrl: 'sc-domain:example.com', permissionLevel: 'siteFullUser' }] });
    if (url.includes('accountSummaries')) return json({ accountSummaries: [{ displayName: 'Hearing Room', propertySummaries: [{ property: 'properties/987', displayName: 'Website' }] }] });
    if (url.includes('searchAnalytics')) return json({ rows: [] });
    if (url.startsWith('https://www.googleapis.com/drive/v3/files?')) {
      const q = new URL(url).searchParams.get('q');
      assert.match(q, /name contains 'Ranking\\'s'/, 'search text is escaped');
      return json({ files: [{ id: 'sheet1234567', name: "Ranking's 2026", mimeType: 'application/vnd.google-apps.spreadsheet', modifiedTime: '2026-10-20T00:00:00Z' }] });
    }
    if (url.includes('/drive/v3/files/sheet1234567/export')) return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
    if (url.includes('/drive/v3/files/sheet1234567?')) return json({ id: 'sheet1234567', name: "Ranking's 2026", mimeType: 'application/vnd.google-apps.spreadsheet' });
    throw new Error(`unexpected ${url}`);
  };

  const url = new URL(analytics.googleAuthUrl('https://portal.test/api/admin/google/callback', 'state-1'));
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.match(url.searchParams.get('scope'), /webmasters\.readonly/);

  assert.equal(await analytics.connectGoogle('the-code', 'https://portal.test/api/admin/google/callback', fakeFetch), 'seo@hubsolutions.one');
  assert.deepEqual(analytics.googleIdentity().mode, 'oauth');
  const stored = db.prepare("SELECT value FROM app_settings WHERE key = 'google_oauth'").get().value;
  assert.ok(!stored.includes('refresh-123'), 'refresh token is stored encrypted');

  const r = await analytics.syncProject(pid, { only: 'gsc', fetchImpl: fakeFetch });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(grants, ['authorization_code', 'refresh_token']);
  assert.ok(auth.every((a) => a === 'Bearer refreshed'));

  const props = await analytics.googleProperties(fakeFetch);
  assert.deepEqual(props.gsc, ['sc-domain:example.com']);
  assert.deepEqual(props.ga4, [{ id: '987', name: 'Website (Hearing Room)' }]);

  assert.equal(analytics.googleIdentity().sheets, true);
  const files = await analytics.listSpreadsheets("Ranking's", fakeFetch);
  assert.deepEqual(files.map((f) => f.name), ["Ranking's 2026"]);
  const file = await analytics.downloadSpreadsheet('sheet1234567', fakeFetch);
  assert.equal(file.buffer.length, 3);
  await assert.rejects(analytics.downloadSpreadsheet('../etc', fakeFetch), /Choose a spreadsheet/);

  await analytics.disconnectGoogle(fakeFetch);
  assert.equal(grants.at(-1), 'revoke');
  await assert.rejects(analytics.listSpreadsheets('', fakeFetch), /Connect your Google account/);
  assert.equal(analytics.googleIdentity().mode, 'service', 'falls back to the service account');
});

test('reads AI answer rankings from the keyword sheet', () => {
  const pid = project();
  const ds = Number(db.prepare("INSERT INTO datasets (project_id, tab, name, kind, columns) VALUES (?, 'keywords', 'Keywords', 'table', ?)")
    .run(pid, JSON.stringify(['Keyword', 'Actual Ranking (Month 1)', 'AI Overview (Month 1)', 'AI Overview (Month 2)', 'ChatGPT Mentioned', 'AI Overview notes'])).lastInsertRowid);
  const ins = db.prepare("INSERT INTO items (dataset_id, project_id, tab, kind, item_key, label, position, data) VALUES (?, ?, 'keywords', 'row', ?, ?, ?, ?)");
  ins.run(ds, pid, 'keywords:hearing aid specialist', 'hearing aid specialist', 0, JSON.stringify(['hearing aid specialist', 6, 3, '#1', 'Yes', 'first in the list']));
  ins.run(ds, pid, 'keywords:hearing aids', 'hearing aids', 1, JSON.stringify(['hearing aids', 30, 'No', 4, 'no', '']));
  ins.run(ds, pid, 'keywords:ear wax', 'ear wax', 2, JSON.stringify(['ear wax', '>100', '', '', '', '']));
  const rep = analytics.dashboard(pid).rankingReport;
  assert.deepEqual(rep.ai, [{ engine: 'Google AI Overview', label: 'Month 2', baseline: false }, { engine: 'ChatGPT', label: 'Latest', baseline: false }], 'latest month per engine, notes ignored');
  assert.deepEqual(rep.rows.map((r) => r.ai), [
    [{ shown: true, pos: 1 }, { shown: true, pos: null }],
    [{ shown: true, pos: 4 }, { shown: false, pos: null }],
    [null, null],
  ]);
});

test('checks Google AI Overview and the exact position with DataForSEO', async () => {
  process.env.DATAFORSEO_LOGIN = 'me@agency.test';
  process.env.DATAFORSEO_PASSWORD = 'pw';
  const pid = project();
  const ds = Number(db.prepare("INSERT INTO datasets (project_id, tab, name, kind, columns) VALUES (?, 'keywords', 'Keywords', 'table', ?)")
    .run(pid, JSON.stringify(['Keyword', 'Actual Ranking (Month 1)', 'AI Overview (Month 1)'])).lastInsertRowid);
  const ins = db.prepare("INSERT INTO items (dataset_id, project_id, tab, kind, item_key, label, position, data) VALUES (?, ?, 'keywords', 'row', ?, ?, ?, ?)");
  ins.run(ds, pid, 'keywords:hearing aid specialist', 'hearing aid specialist', 0, JSON.stringify(['hearing aid specialist', 9, 'No']));
  ins.run(ds, pid, 'keywords:hearing aids', 'hearing aids', 1, JSON.stringify(['hearing aids', 30, '']));
  analytics.saveSettings(pid, { dataforseo: { enabled: true, domain: 'https://www.thehearingroom.com.sg/', brand: 'The Hearing Room', location: 'Singapore' } });

  const bodies = [];
  const serp = {
    'hearing aid specialist': [
      { type: 'ai_overview', items: [{ type: 'ai_overview_element', text: 'A hearing aid specialist tests hearing…',
        references: [{ source: 'Google Maps', domain: 'www.google.com', title: 'The Hearing Room', url: 'https://maps.google.com/?cid=1' }, { domain: 'thehearingcentre.sg', title: 'The Hearing Centre' }] }],
        references: [{ domain: 'thehearingcentre.sg', title: 'The Hearing Centre' }] },
      { type: 'organic', rank_group: 1, domain: 'thehearingcentre.sg', url: 'https://thehearingcentre.sg/' },
      { type: 'organic', rank_group: 4, domain: 'www.thehearingroom.com.sg', url: 'https://www.thehearingroom.com.sg/hearing-aids/' },
    ],
    'hearing aids': [{ type: 'organic', rank_group: 1, domain: 'other.sg', url: 'https://other.sg/' }],
  };
  const fakeFetch = async (url, opts) => {
    assert.equal(url, 'https://api.dataforseo.com/v3/serp/google/organic/live/advanced');
    assert.equal(opts.headers.Authorization, `Basic ${Buffer.from('me@agency.test:pw').toString('base64')}`);
    const [task] = JSON.parse(opts.body);
    bodies.push(task);
    return { ok: true, status: 200, json: async () => ({ status_code: 20000, tasks: [{ status_code: 20000, cost: 0.0026, result: [{ items: serp[task.keyword] }] }] }) };
  };
  const r = await analytics.syncProject(pid, { only: 'dataforseo', fetchImpl: fakeFetch });
  assert.deepEqual(r.errors, []);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].location_name, 'Singapore');
  assert.equal(bodies[0].load_async_ai_overview, true);

  const d = analytics.dashboard(pid);
  assert.equal(d.sources.dataforseo, true);
  const specialist = d.keywords.find((k) => k.keyword === 'hearing aid specialist');
  assert.equal(specialist.livePosition, 4);
  // The live check replaces the sheet's AI Overview column: named first (via Google Maps).
  assert.match(d.rankingReport.ai[0].label, /^Checked /);
  const [first, second] = d.rankingReport.rows.map((x) => x.ai[0]);
  assert.equal(first.cited, true);
  assert.equal(first.pos, 2, 'second source Google cites, after The Hearing Centre');
  assert.deepEqual(first.sources, ['The Hearing Centre (thehearingcentre.sg)', 'Google Maps']);
  assert.equal(second.present, false, 'checked: Google showed no AI Overview for this keyword');
  assert.equal(analytics.getSettings(pid).dataforseo.lastCount, 2);
  assert.deepEqual(analytics.getSettings(pid).dataforseo.lastSummary, { aiPresent: 1, shown: 1, cited: 1, named: 0, first: 0, ranked: 1 });
  assert.equal(bodies[0].depth, 20);

  // "Test one keyword" explains what Google returned.
  const t = await analytics.dfsTest(pid, 'hearing aid specialist', fakeFetch);
  assert.equal(t.aiOverview, true);
  assert.equal(t.ai.cited, true);
  assert.equal(t.ai.pos, 2);
  assert.ok(t.aiSources.includes('Google Maps'));

  // A failed check is kept for the admin card.
  const failing = async () => ({ ok: false, status: 401, json: async () => ({ status_code: 40100, status_message: 'Unauthorized' }) });
  const bad = await analytics.syncProject(pid, { only: 'dataforseo', fetchImpl: failing });
  assert.match(bad.errors[0], /wrong login or password/);
  assert.match(analytics.getSettings(pid).dataforseo.lastError, /wrong login or password/);

  // Not due again for a week.
  bodies.length = 0;
  await analytics.syncProject(pid, { fetchImpl: fakeFetch });
  assert.equal(bodies.length, 0);
});

test('AI Overview: only real sources and the answer text count', () => {
  const brand = { domain: 'dotchambers.com', brand: 'DOT CHAMBERS LLC' };
  // "prenuptial agreement lawyer singapore": DOT Chambers is not among the sources.
  const prenup = {
    type: 'ai_overview',
    markdown: 'Find prenuptial agreement legal services in Singapore through PKWA Law Practice LLC or Yeo & Associates LLC.',
    references: [{ domain: 'pkwalaw.com', source: 'PKWA Law' }, { domain: 'familylawyersg.com', source: 'familylawyersg.com' }, { domain: 'yuenlaw.com.sg', source: 'Yuen Law LLC' }, { domain: 'yeoandassociates.com', source: 'Yeo & Associates' }],
    images: [{ url: 'https://www.dotchambers.com/logo.png', domain: 'www.dotchambers.com' }],
  };
  const p = analytics.aiOverviewPlace(prenup, brand);
  assert.equal(p.shown, false, 'an image or stray link is not a citation');
  assert.equal(p.sources.length, 4);
  // "best family lawyer singapore": a "Chambers" directory source is not DOT Chambers.
  const best = {
    type: 'ai_overview',
    items: [{ type: 'ai_overview_element', text: 'Top ranked family law firms: PKWA Law Practice LLC, Harry Elias Partnership LLP and DOT Chambers LLC, known for fixed fees.' }],
    references: [{ domain: 'pkwalaw.com', source: 'PKWA Law' }, { domain: 'chambers.com', source: 'Chambers', title: 'Family/Matrimonial: High Net Worth, Singapore | Chambers' }, { domain: 'dotchambers.com', source: 'DOT Chambers' }],
  };
  const b = analytics.aiOverviewPlace(best, brand);
  assert.equal(b.pos, 3, 'DOT Chambers is the third source, not "Chambers"');
  assert.equal(b.named, true);
  assert.match(b.snippet, /DOT Chambers LLC/);
});

test('DataForSEO: retries when busy, carries on past one bad keyword, and says what DataForSEO said', async () => {
  process.env.DATAFORSEO_LOGIN = 'me@agency.test';
  process.env.DATAFORSEO_PASSWORD = 'pw';
  analytics.setDfsRetryMs(1);
  const pid = project();
  const ds = Number(db.prepare("INSERT INTO datasets (project_id, tab, name, kind, columns) VALUES (?, 'keywords', 'Keywords', 'table', ?)").run(pid, JSON.stringify(['Keyword'])).lastInsertRowid);
  const ins = db.prepare("INSERT INTO items (dataset_id, project_id, tab, kind, item_key, label, position, data) VALUES (?, ?, 'keywords', 'row', ?, ?, ?, ?)");
  ['one', 'two', 'three', 'four', 'five'].forEach((k, i) => ins.run(ds, pid, `keywords:${k}`, k, i, JSON.stringify([k])));
  analytics.saveSettings(pid, { dataforseo: { enabled: true, domain: 'example.com', brand: 'Example' } });
  const ok = { ok: true, status: 200, json: async () => ({ status_code: 20000, tasks: [{ status_code: 20000, cost: 0.006, result: [{ items: [] }] }] }) };
  let busyOnce = true;
  const fetch1 = async (url, opts) => {
    const { keyword } = JSON.parse(opts.body)[0];
    if (keyword === 'two' && busyOnce) { busyOnce = false; return { ok: true, status: 200, json: async () => ({ status_code: 20000, tasks: [{ status_code: 40202, status_message: 'Rate-limit per minute exceeded.' }] }) }; }
    if (keyword === 'four') return { ok: true, status: 200, json: async () => ({ status_code: 20000, tasks: [{ status_code: 40501, status_message: 'Invalid Field: keyword.' }] }) };
    return ok;
  };
  const r = await analytics.syncProject(pid, { only: 'dataforseo', fetchImpl: fetch1 });
  const st = analytics.getSettings(pid).dataforseo;
  assert.equal(st.lastCount, 4, 'the busy keyword was retried; only the bad one is missing');
  assert.match(st.lastError, /1 keyword could not be checked \(“four”\): DataForSEO: Invalid Field: keyword\. \(code 40501\)/);
  assert.ok(st.lastErrorAt);
  assert.match(r.errors[0], /4 of 5 keywords were checked/);

  // An empty account stops the run, in DataForSEO's own words.
  const broke = async () => ({ ok: false, status: 402, json: async () => ({ status_code: 40210, status_message: 'You don’t have enough funds on your account.' }) });
  const r2 = await analytics.syncProject(pid, { only: 'dataforseo', fetchImpl: broke });
  assert.match(r2.errors[0], /DataForSEO says: You don’t have enough funds on your account\. \(code 40210\)/);
});

test('an AI column dated at the start of the campaign is a baseline, not the latest result', () => {
  const pid = project();
  const ds = Number(db.prepare("INSERT INTO datasets (project_id, tab, name, kind, columns) VALUES (?, 'keywords', 'Keywords', 'table', ?)")
    .run(pid, JSON.stringify(['Keyword', 'Google AI Overview · Current Ranking - 28-09-2026', 'ChatGpt Ranking · Current Ranking - 28-09-2026', 'ChatGPT (Month 2)'])).lastInsertRowid);
  db.prepare("INSERT INTO items (dataset_id, project_id, tab, kind, item_key, label, position, data) VALUES (?, ?, 'keywords', 'row', 'keywords:hearing aids', 'hearing aids', 0, ?)")
    .run(ds, pid, JSON.stringify(['hearing aids', 'NA', 'NA', 2]));
  const rep = analytics.dashboard(pid).rankingReport;
  assert.deepEqual(rep.ai, [
    { engine: 'Google AI Overview', label: 'When we started (28 Sep 2026)', baseline: true },
    { engine: 'ChatGPT', label: 'Month 2', baseline: false },
  ]);
  assert.deepEqual(rep.rows[0].ai, [{ shown: false, pos: null }, { shown: true, pos: 2 }]);
});

test('asks ChatGPT and records where the business is named and cited', async () => {
  process.env.DATAFORSEO_LOGIN = 'me@agency.test';
  process.env.DATAFORSEO_PASSWORD = 'pw';
  const pid = project();
  const ds = Number(db.prepare("INSERT INTO datasets (project_id, tab, name, kind, columns) VALUES (?, 'keywords', 'Keywords', 'table', ?)")
    .run(pid, JSON.stringify(['Keyword', 'Actual Ranking (Month 1)', 'ChatGpt Ranking · Current Ranking - 28-09-2026'])).lastInsertRowid);
  const ins = db.prepare("INSERT INTO items (dataset_id, project_id, tab, kind, item_key, label, position, data) VALUES (?, ?, 'keywords', 'row', ?, ?, ?, ?)");
  ins.run(ds, pid, 'keywords:family lawyer singapore', 'family lawyer singapore', 0, JSON.stringify(['family lawyer singapore', 40, 'NA']));
  ins.run(ds, pid, 'keywords:annulment singapore', 'annulment singapore', 1, JSON.stringify(['annulment singapore', 30, 'NA']));
  analytics.saveSettings(pid, { dataforseo: { domain: 'dotchambers.com', brand: 'DOT CHAMBERS LLC', location: 'Singapore' }, chatgpt: { enabled: true, source: 'keywords' } });

  // Shaped like the documented Live ChatGPT LLM Scraper result.
  const answers = {
    'family lawyer singapore': {
      markdown: 'Here are well-regarded family law firms in Singapore:\n\n1. **PKWA Law Practice LLC** - fixed fees.\n2. **DOT Chambers LLC** - transparent pricing for uncontested divorce.\n3. **Harry Elias Partnership LLP**.',
      sources: [{ type: 'chat_gpt_source', title: 'Divorce Lawyer Singapore', domain: 'www.pkwalaw.com', url: 'https://www.pkwalaw.com/?utm_source=chatgpt.com' },
        { type: 'chat_gpt_source', title: 'Family Lawyers | DOT Chambers', domain: 'www.dotchambers.com', url: 'https://www.dotchambers.com/family?utm_source=chatgpt.com' }],
      brand_entities: [{ type: 'chat_gpt_brand_entity', title: 'Harry Elias Partnership LLP', urls: [] },
        { type: 'chat_gpt_brand_entity', title: 'DOT Chambers LLC', urls: [{ url: 'https://www.dotchambers.com/', domain: 'www.dotchambers.com' }] },
        { type: 'chat_gpt_brand_entity', title: 'PKWA Law Practice LLC', urls: [{ domain: 'www.pkwalaw.com' }] }],
      items: [{ type: 'chat_gpt_text', rank_group: 1, markdown: '...' }],
    },
    'annulment singapore': { markdown: 'An annulment declares a marriage void...', sources: [], brand_entities: [], items: [] },
  };
  const bodies = [];
  const fakeFetch = async (url, opts) => {
    assert.equal(url, 'https://api.dataforseo.com/v3/ai_optimization/chat_gpt/llm_scraper/live/advanced');
    const [task] = JSON.parse(opts.body);
    bodies.push(task);
    return { ok: true, status: 200, json: async () => ({ status_code: 20000, tasks: [{ status_code: 20000, cost: 0.004, result: [answers[task.keyword]] }] }) };
  };
  const r = await analytics.syncProject(pid, { only: 'chatgpt', fetchImpl: fakeFetch });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(bodies.map((b) => [b.keyword, b.location_name, b.language_code, b.force_web_search]), [
    ['family lawyer singapore', 'Singapore', 'en', true], ['annulment singapore', 'Singapore', 'en', true]]);

  const rep = analytics.dashboard(pid).rankingReport;
  const j = rep.ai.findIndex((a) => a.engine === 'ChatGPT');
  assert.equal(rep.ai[j].live, true, 'the live answer replaces the "when we started" ChatGPT column');
  const fam = rep.rows[0].ai[j];
  assert.equal(fam.named, true);
  assert.equal(fam.pos, 2, 'second business named in the answer, after PKWA');
  assert.deepEqual(fam.brands, ['PKWA Law Practice LLC', 'DOT Chambers LLC', 'Harry Elias Partnership LLP'], 'in the order the answer names them');
  assert.equal(fam.cited, true);
  assert.equal(fam.citePos, 2);
  assert.match(fam.snippet, /DOT Chambers LLC/);
  const ann = rep.rows[1].ai[j];
  assert.equal(ann.shown, false);
  assert.deepEqual(analytics.getSettings(pid).chatgpt.lastSummary, { named: 1, first: 0, cited: 1 });

  // Not asked again for a week.
  bodies.length = 0;
  await analytics.syncProject(pid, { fetchImpl: fakeFetch });
  assert.equal(bodies.length, 0);
});

test('ChatGPT can ask the Prompts list instead of the keywords', async () => {
  process.env.DATAFORSEO_LOGIN = 'me@agency.test';
  process.env.DATAFORSEO_PASSWORD = 'pw';
  const pid = project();
  const ds = Number(db.prepare("INSERT INTO datasets (project_id, tab, name, kind, columns) VALUES (?, 'prompts', 'Prompts', 'table', ?)").run(pid, JSON.stringify(['No.', 'Prompt'])).lastInsertRowid);
  db.prepare("INSERT INTO items (dataset_id, project_id, tab, kind, item_key, label, position, data) VALUES (?, ?, 'prompts', 'row', 'prompts:x', 'x', 0, ?)")
    .run(ds, pid, JSON.stringify([1, 'Who are the best family lawyers in Singapore?']));
  analytics.saveSettings(pid, { dataforseo: { domain: 'dotchambers.com', brand: 'DOT Chambers' }, chatgpt: { source: 'prompts' } });
  const fakeFetch = async () => ({ ok: true, status: 200, json: async () => ({ status_code: 20000, tasks: [{ status_code: 20000, cost: 0.004, result: [{
    markdown: 'Top picks: DOT Chambers and PKWA Law.', sources: [],
    items: [{ type: 'chat_gpt_local_businesses', items: [{ type: 'chat_gpt_local_businesses_element', title: 'DOT Chambers LLC', domain: 'dotchambers.com' }, { type: 'chat_gpt_local_businesses_element', title: 'PKWA Law' }] }],
  }] }] }) });
  await analytics.syncProject(pid, { only: 'chatgpt', fetchImpl: fakeFetch });
  const cp = analytics.dashboard(pid).chatgptPrompts;
  assert.equal(cp.rows.length, 1);
  assert.equal(cp.rows[0].prompt, 'Who are the best family lawyers in Singapore?');
  assert.equal(cp.rows[0].pos, 1, 'named first, from the local business list');
});

test('DataForSEO codes: 40101 is a search engine error to retry, 40203 is the daily cost limit', async () => {
  process.env.DATAFORSEO_LOGIN = 'me@agency.test';
  process.env.DATAFORSEO_PASSWORD = 'pw';
  analytics.setDfsRetryMs(1);
  const pid = project();
  const ds = Number(db.prepare("INSERT INTO datasets (project_id, tab, name, kind, columns) VALUES (?, 'keywords', 'Keywords', 'table', ?)").run(pid, JSON.stringify(['Keyword'])).lastInsertRowid);
  db.prepare("INSERT INTO items (dataset_id, project_id, tab, kind, item_key, label, position, data) VALUES (?, ?, 'keywords', 'row', 'keywords:one', 'one', 0, ?)").run(ds, pid, JSON.stringify(['one']));
  analytics.saveSettings(pid, { dataforseo: { enabled: true, domain: 'example.com' } });
  let calls = 0;
  const flaky = async () => {
    calls++;
    if (calls === 1) return { ok: true, status: 200, json: async () => ({ status_code: 20000, tasks: [{ status_code: 40101, status_message: 'Internal SE Server Error.' }] }) };
    return { ok: true, status: 200, json: async () => ({ status_code: 20000, tasks: [{ status_code: 20000, cost: 0.006, result: [{ items: [] }] }] }) };
  };
  const r = await analytics.syncProject(pid, { only: 'dataforseo', fetchImpl: flaky });
  assert.deepEqual(r.errors, [], '40101 is retried, not reported as a wrong password');
  const limit = async () => ({ ok: true, status: 200, json: async () => ({ status_code: 40203, status_message: 'The cost limit has been exceeded.' }) });
  const r2 = await analytics.syncProject(pid, { only: 'dataforseo', fetchImpl: limit });
  assert.match(r2.errors[0], /daily spending limit/);
});

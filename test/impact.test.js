const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-impact-'));
process.env.ADMIN_PASSWORD = 'pw';

const { db } = require('../lib/db');
const impact = require('../lib/impact');
const app = require('../server');

const project = (name) => Number(db.prepare("INSERT INTO projects (name, token) VALUES (?, ?)").run(name, crypto.randomBytes(8).toString('hex')).lastInsertRowid);
const month = (d = new Date()) => d.toISOString().slice(0, 7);

test('the portal logs counts, and hours come from the team’s estimates', () => {
  db.exec('DELETE FROM ai_activity');
  const a = project('Dot Chambers');
  const b = project('Hearing Room');
  impact.log(a, 'google_check', 30); // 30 × 2 min
  impact.log(a, 'chat_answer', 3); // 3 × 10 min
  impact.log(b, 'chatgpt_check', 10); // 10 × 3 min
  impact.log(b, 'nonsense', 5); // ignored
  impact.log(b, 'google_check', 0); // ignored

  let s = impact.summary();
  assert.equal(s.thisMonth.month, month());
  assert.equal(s.thisMonth.aiHours, 1); // 30 + 30 min
  assert.equal(s.thisMonth.automationHours, 1); // 60 min
  assert.equal(s.thisMonth.hours, 2);
  assert.deepEqual(s.byClient.map((c) => [c.name, c.minutes]), [['Dot Chambers', 90], ['Hearing Room', 30]]);
  assert.equal(s.months.length, 6);

  impact.saveSettings({ minutes: { google_check: 4, chat_answer: 'x', competitor_refresh: -3 } });
  s = impact.summary();
  assert.equal(s.settings.minutes.google_check, 4);
  assert.equal(s.settings.minutes.chat_answer, 10); // bad value falls back to the default
  assert.equal(s.settings.minutes.competitor_refresh, 10);
  assert.equal(s.thisMonth.automationHours, 2);
  impact.saveSettings({ minutes: {} });
});

test('hand entries: time saved counts, training and process changes are evidence only', () => {
  db.exec('DELETE FROM ai_activity');
  assert.throws(() => impact.addEntry({ kind: 'time', minutes: 0, note: 'x' }), /minutes/);
  assert.throws(() => impact.addEntry({ kind: 'time', minutes: 60, note: '  ' }), /note/);
  assert.throws(() => impact.addEntry({ kind: 'bogus', minutes: 60, note: 'x' }), /kind/);
  assert.throws(() => impact.addEntry({ kind: 'time', minutes: 60, note: 'x', date: '15/12/2026' }), /date/);
  impact.addEntry({ kind: 'time', minutes: 180, note: 'Tender reply drafted with AI', by: 'Susan' });
  impact.addEntry({ kind: 'training', minutes: 120, note: 'Team session on the results assistant' });
  impact.addEntry({ kind: 'process', note: 'Monthly reports now drafted by AI, reviewed by account manager' });
  const s = impact.summary();
  assert.equal(s.thisMonth.manualHours, 3);
  assert.equal(s.thisMonth.hours, 3);
  assert.equal(s.entries.length, 3);
  assert.deepEqual(s.byKind.map((k) => k.kind), ['time']);
});

test('admin endpoints: summary, settings, entries, CSV; clients cannot see it', async (t) => {
  db.exec('DELETE FROM ai_activity');
  const pid = project('Csv Client');
  impact.log(pid, 'competitor_refresh', 4);
  const server = app.listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  const call = async (method, url, body) => {
    const res = await fetch(base + url, { method, headers: { cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const c = res.headers.get('set-cookie');
    if (c) cookie = c.split(';')[0];
    const text = await res.text();
    return { status: res.status, text, body: res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : null };
  };
  assert.equal((await call('GET', '/api/admin/impact')).status, 401);
  assert.equal((await call('GET', '/api/admin/impact.csv')).status, 401);
  await call('POST', '/api/admin/login', { password: 'pw' });

  let r = await call('GET', '/api/admin/impact');
  assert.equal(r.status, 200);
  assert.equal(r.body.thisMonth.automationHours, 0.7); // 40 min

  r = await call('POST', '/api/admin/impact/entries', { kind: 'time', minutes: 90, note: '=HYPERLINK("x") proposal, "quoted"', projectId: pid, by: 'Ann' });
  assert.equal(r.status, 200);
  assert.equal(r.body.entries.length, 1);
  assert.equal((await call('POST', '/api/admin/impact/entries', { kind: 'time', minutes: 90, note: '' })).status, 400);

  r = await call('PUT', '/api/admin/impact/settings', { before: { teamSize: '4', clients: 12, notes: 'Rankings checked by hand every Monday', bogus: 1 } });
  assert.deepEqual(r.body.settings.before, { teamSize: 4, clients: 12, notes: 'Rankings checked by hand every Monday' });
  assert.ok(r.body.settings.beforeSavedAt);

  const csv = await call('GET', '/api/admin/impact.csv');
  assert.equal(csv.status, 200);
  const lines = csv.text.replace(/^﻿/, '').trim().split('\r\n');
  assert.equal(lines.length, 3);
  assert.match(lines[1], /Csv Client,Competitor sites benchmarked,automation,4,site,10,40,/);
  assert.match(lines[2], /"'=HYPERLINK\(""x""\) proposal, ""quoted"""/); // no formula injection

  const autoId = db.prepare("SELECT id FROM ai_activity WHERE kind = 'competitor_refresh'").get().id;
  assert.equal((await call('DELETE', `/api/admin/impact/entries/${autoId}`)).status, 404); // the portal's own log stays
  r = await call('DELETE', `/api/admin/impact/entries/${r.body.entries[0].id}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.entries.length, 0);
});

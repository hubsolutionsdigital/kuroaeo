/* AI impact log: a running record of the work the portal's AI and automation
 * does, so the team can show (with dates and numbers) how much manual work it
 * replaces. The portal logs counts as it works; minutes are worked out when
 * read, from per-task estimates the team sets and can change at any time.
 * The team also logs other AI use, training and process changes by hand. */

const { db } = require('./db');

db.exec(`
  CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS ai_activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
    at TEXT NOT NULL DEFAULT (datetime('now')),
    kind TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 1,
    minutes REAL,
    note TEXT NOT NULL DEFAULT '',
    by TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS ai_activity_at ON ai_activity (at);
`);

// What the portal logs by itself. `type` keeps AI and plain automation apart,
// so the numbers never claim more AI than there is.
const KINDS = {
  chat_answer: { label: 'Client questions answered by the results assistant', unit: 'answer', type: 'ai', minutes: 10 },
  chatgpt_check: { label: 'ChatGPT answers checked for client mentions', unit: 'question', type: 'ai', minutes: 3 },
  google_check: { label: 'Google rankings checked', unit: 'keyword', type: 'automation', minutes: 2 },
  competitor_refresh: { label: 'Competitor sites benchmarked', unit: 'site', type: 'automation', minutes: 10 },
  data_sync: { label: 'Search Console / Analytics reports pulled', unit: 'report', type: 'automation', minutes: 15 },
  feedback_round: { label: 'Client feedback rounds collected and summarised', unit: 'round', type: 'automation', minutes: 30 },
};

// What the team logs by hand.
const MANUAL = {
  time: 'Time saved with AI (other work)',
  training: 'Staff training on AI',
  process: 'Process change',
};

const BEFORE_FIELDS = [
  ['teamSize', 'Delivery team size (people)'],
  ['clients', 'Active SEO/AEO clients'],
  ['clientsPerManager', 'Clients per account manager'],
  ['reportHours', 'Hours to prepare one monthly client report'],
  ['rankCheckHours', 'Hours a month spent checking rankings by hand'],
  ['feedbackHours', 'Hours a month spent chasing and collating client feedback'],
  ['notes', 'Notes on how the work was done before'],
];

const KEY = 'ai_impact';
const read = () => {
  try { return JSON.parse(db.prepare('SELECT value FROM app_settings WHERE key = ?').get(KEY)?.value || '{}') || {}; } catch { return {}; }
};
const write = (v) => db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(KEY, JSON.stringify(v));

function settings() {
  const s = read();
  const minutes = {};
  for (const [k, d] of Object.entries(KINDS)) {
    const v = Number(s.minutes?.[k]);
    minutes[k] = Number.isFinite(v) && v >= 0 ? v : d.minutes;
  }
  return { minutes, before: s.before || {}, beforeSavedAt: s.beforeSavedAt || null };
}

function saveSettings({ minutes, before } = {}) {
  const s = read();
  if (minutes && typeof minutes === 'object') {
    s.minutes = {};
    for (const k of Object.keys(KINDS)) {
      const v = Number(minutes[k]);
      if (Number.isFinite(v) && v >= 0 && v <= 600) s.minutes[k] = Math.round(v * 10) / 10;
    }
  }
  if (before && typeof before === 'object') {
    s.before = {};
    for (const [k] of BEFORE_FIELDS) {
      const v = before[k];
      if (v === undefined || v === null || v === '') continue;
      s.before[k] = k === 'notes' ? String(v).slice(0, 2000) : Number(v);
      if (k !== 'notes' && !Number.isFinite(s.before[k])) delete s.before[k];
    }
    s.beforeSavedAt = new Date().toISOString();
  }
  write(s);
  return settings();
}

// Called by the portal as it works. Never lets a logging problem break the work.
function log(projectId, kind, count = 1) {
  const n = Math.round(Number(count));
  if (!KINDS[kind] || !(n > 0)) return;
  try {
    db.prepare('INSERT INTO ai_activity (project_id, kind, count) VALUES (?, ?, ?)').run(projectId || null, kind, n);
  } catch (err) {
    console.error('AI impact log:', err.message);
  }
}

function addEntry({ projectId, kind, minutes, note, date, by } = {}) {
  if (!MANUAL[kind]) throw new Error('Choose what kind of entry this is.');
  const m = Number(minutes);
  if (kind !== 'process' && !(m > 0)) throw new Error('Enter the minutes (more than 0).');
  if (Number.isFinite(m) && (m < 0 || m > 100000)) throw new Error('That number of minutes looks wrong.');
  const text = String(note || '').trim().slice(0, 1000);
  if (!text) throw new Error('Add a short note on what was done.');
  let at = null;
  if (date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) throw new Error('Use a date like 2026-12-15.');
    at = `${date} 12:00:00`;
  }
  const pid = projectId ? Number(projectId) : null;
  if (pid && !db.prepare('SELECT 1 FROM projects WHERE id = ?').get(pid)) throw new Error('That project no longer exists.');
  const r = db.prepare(`INSERT INTO ai_activity (project_id, at, kind, count, minutes, note, by)
    VALUES (?, COALESCE(?, datetime('now')), ?, 1, ?, ?, ?)`).run(pid, at, kind, Number.isFinite(m) && m > 0 ? m : 0, text, String(by || '').slice(0, 80));
  return Number(r.lastInsertRowid);
}

function removeEntry(id) {
  // Only hand-made entries can be removed; the portal's own log stays as it is.
  return db.prepare(`DELETE FROM ai_activity WHERE id = ? AND kind IN (${Object.keys(MANUAL).map(() => '?').join(',')})`)
    .run(Number(id), ...Object.keys(MANUAL)).changes > 0;
}

const monthOf = (at) => String(at).slice(0, 7);
function lastMonths(n, now = new Date()) {
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    out.push(d.toISOString().slice(0, 7));
  }
  return out;
}

function rows(from) {
  return db.prepare(`SELECT a.*, p.name AS project FROM ai_activity a LEFT JOIN projects p ON p.id = a.project_id
    WHERE a.at >= ? ORDER BY a.at, a.id`).all(from);
}

const minutesOf = (r, mins) => (KINDS[r.kind] ? r.count * mins[r.kind] : Number(r.minutes) || 0);

function summary({ months = 6, now = new Date() } = {}) {
  const st = settings();
  const list = lastMonths(Math.min(Math.max(Number(months) || 6, 1), 24), now);
  const all = rows(`${list[0]}-01`);
  const byMonth = Object.fromEntries(list.map((m) => [m, { month: m, ai: 0, automation: 0, manual: 0 }]));
  const thisMonth = list[list.length - 1];
  const kinds = {};
  const clients = {};
  for (const r of all) {
    const m = monthOf(r.at);
    if (!byMonth[m]) continue;
    const min = minutesOf(r, st.minutes);
    const type = KINDS[r.kind] ? KINDS[r.kind].type : r.kind === 'time' ? 'manual' : null;
    if (type) byMonth[m][type] += min;
    if (m !== thisMonth || !type) continue;
    const k = kinds[r.kind] || (kinds[r.kind] = { kind: r.kind, count: 0, minutes: 0 });
    k.count += KINDS[r.kind] ? r.count : 1;
    k.minutes += min;
    if (r.project_id && KINDS[r.kind]) {
      const c = clients[r.project_id] || (clients[r.project_id] = { projectId: r.project_id, name: r.project || '', minutes: 0 });
      c.minutes += min;
    }
  }
  const round = (x) => Math.round(x * 10) / 10;
  const series = list.map((m) => ({ ...byMonth[m], ai: round(byMonth[m].ai), automation: round(byMonth[m].automation), manual: round(byMonth[m].manual) }));
  const cur = series[series.length - 1];
  const total = (s) => s.ai + s.automation + s.manual;
  const entries = db.prepare(`SELECT a.id, a.at, a.kind, a.minutes, a.note, a.by, p.name AS project FROM ai_activity a
    LEFT JOIN projects p ON p.id = a.project_id WHERE a.kind IN (${Object.keys(MANUAL).map(() => '?').join(',')})
    ORDER BY a.at DESC, a.id DESC LIMIT 50`).all(...Object.keys(MANUAL));
  const first = db.prepare('SELECT MIN(at) AS at FROM ai_activity').get().at;
  return {
    kinds: KINDS,
    manualKinds: MANUAL,
    beforeFields: BEFORE_FIELDS,
    settings: st,
    months: series,
    thisMonth: { month: thisMonth, hours: round(total(cur) / 60), aiHours: round(cur.ai / 60), automationHours: round(cur.automation / 60), manualHours: round(cur.manual / 60) },
    allHours: round(series.reduce((a, s) => a + total(s), 0) / 60),
    byKind: Object.values(kinds).map((k) => ({ ...k, minutes: round(k.minutes) })).sort((a, b) => b.minutes - a.minutes),
    byClient: Object.values(clients).map((c) => ({ ...c, minutes: round(c.minutes) })).sort((a, b) => b.minutes - a.minutes),
    entries,
    loggingSince: first,
  };
}

// Every line of the log, for award or audit evidence.
function csv() {
  const st = settings();
  const q = (v) => {
    const s = String(v ?? '');
    return /[",\n\r]/.test(s) || /^[=+\-@]/.test(s) ? `"${s.replace(/^([=+\-@])/, "'$1").replace(/"/g, '""')}"` : s;
  };
  const head = ['Date (UTC)', 'Client', 'Activity', 'Type', 'Count', 'Unit', 'Minutes per unit', 'Minutes saved', 'Note', 'Logged by'];
  const lines = [head.map(q).join(',')];
  for (const r of rows('0000')) {
    const k = KINDS[r.kind];
    lines.push([
      r.at, r.project || '', k ? k.label : MANUAL[r.kind] || r.kind, k ? k.type : r.kind === 'time' ? 'ai (logged by team)' : r.kind,
      k ? r.count : '', k ? k.unit : '', k ? st.minutes[r.kind] : '', Math.round(minutesOf(r, st.minutes) * 10) / 10, r.note, r.by,
    ].map(q).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

module.exports = { KINDS, MANUAL, BEFORE_FIELDS, log, addEntry, removeEntry, settings, saveSettings, summary, csv };

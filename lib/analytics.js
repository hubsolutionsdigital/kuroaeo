/* Performance data for the client dashboard:
 * - Google Search Console and GA4, through a connected Google account or a service account
 * - optional SEMrush live rankings
 * - monthly numbers uploaded from Excel (business results, GSC exports)
 * - SEO / AEO timelines built from the uploaded ranking sheets
 * Monthly values are stored per project as (source, metric, month 'YYYY-MM', value). */

const crypto = require('crypto');
const { db, transaction } = require('./db');
const { primaryColumn, normalizeKey } = require('./excel');

db.exec(`
  CREATE TABLE IF NOT EXISTS metrics (
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    source TEXT NOT NULL,
    metric TEXT NOT NULL,
    month TEXT NOT NULL,
    value REAL NOT NULL,
    PRIMARY KEY (project_id, source, metric, month)
  );
  CREATE TABLE IF NOT EXISTS live_ranks (
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    source TEXT NOT NULL,
    keyword TEXT NOT NULL,
    position REAL,
    url TEXT NOT NULL DEFAULT '',
    volume REAL,
    clicks REAL,
    impressions REAL,
    fetched_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (project_id, source, keyword)
  );
`);
// Every live Google check's position per keyword and day, so the dashboard
// can show the best position of the last 28 days, not just the latest check.
db.exec(`
  CREATE TABLE IF NOT EXISTS rank_history (
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    keyword TEXT NOT NULL,
    day TEXT NOT NULL,
    position REAL,
    PRIMARY KEY (project_id, keyword, day)
  );
`);
const projectCols = db.prepare('PRAGMA table_info(projects)').all().map((c) => c.name);
const liveCols = db.prepare('PRAGMA table_info(live_ranks)').all().map((c) => c.name);
if (!liveCols.includes('best')) db.exec('ALTER TABLE live_ranks ADD COLUMN best REAL');
if (!liveCols.includes('ai_pos')) db.exec('ALTER TABLE live_ranks ADD COLUMN ai_pos REAL');
if (!liveCols.includes('ai_shown')) db.exec('ALTER TABLE live_ranks ADD COLUMN ai_shown INTEGER');
// What the AI Overview showed for the keyword: its sources and the sentence naming the business.
if (!liveCols.includes('ai_detail')) db.exec("ALTER TABLE live_ranks ADD COLUMN ai_detail TEXT NOT NULL DEFAULT ''");
// Search Console average over the last 28 days and the searches it is based on.
if (!liveCols.includes('avg28')) db.exec('ALTER TABLE live_ranks ADD COLUMN avg28 REAL');
if (!liveCols.includes('impr28')) db.exec('ALTER TABLE live_ranks ADD COLUMN impr28 REAL');
// Everything the check returned that competitors can be found in: the top 20
// Google results, the AI Overview's sources and text, and the businesses and
// sources in a ChatGPT answer. Read by lib/competitors.js.
if (!liveCols.includes('serp')) db.exec("ALTER TABLE live_ranks ADD COLUMN serp TEXT NOT NULL DEFAULT ''");
if (!liveCols.includes('best_date')) db.exec("ALTER TABLE live_ranks ADD COLUMN best_date TEXT NOT NULL DEFAULT ''");
if (!projectCols.includes('analytics')) db.exec("ALTER TABLE projects ADD COLUMN analytics TEXT NOT NULL DEFAULT '{}'");

const parseJSON = (s, fallback) => { try { return JSON.parse(s); } catch { return fallback; } };

function getSettings(projectId) {
  const row = db.prepare('SELECT analytics FROM projects WHERE id = ?').get(projectId);
  return row ? parseJSON(row.analytics, {}) : {};
}
function saveSettings(projectId, settings) {
  db.prepare('UPDATE projects SET analytics = ? WHERE id = ?').run(JSON.stringify(settings), projectId);
}


/* ---------- Google Sheets: pick a spreadsheet instead of uploading .xlsx ---------- */

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const SHEET_MIME = 'application/vnd.google-apps.spreadsheet';

function requireSheets() {
  const id = googleIdentity();
  if (id.mode !== 'oauth') throw new Error('Connect your Google account first (Admin → Performance → Connect Google account).');
  if (!id.sheets) throw new Error('Google Sheets access was not granted. Click “Reconnect Google” and tick the Google Drive box.');
}

// Spreadsheets in the connected account's Drive, most recently changed first.
async function listSpreadsheets(query = '', fetchImpl = fetch) {
  requireSheets();
  const esc = String(query).replace(/[\\']/g, '\\$&').slice(0, 100);
  const q = [`(mimeType = '${SHEET_MIME}' or mimeType = '${XLSX_MIME}')`, 'trashed = false', esc ? `name contains '${esc}'` : null].filter(Boolean).join(' and ');
  const url = `https://www.googleapis.com/drive/v3/files?${new URLSearchParams({
    q, orderBy: 'modifiedTime desc', pageSize: '100', fields: 'files(id,name,mimeType,modifiedTime)',
    supportsAllDrives: 'true', includeItemsFromAllDrives: 'true',
  })}`;
  const r = await googleJSON(url, undefined, [DRIVE_SCOPE], fetchImpl);
  return (r.files || []).map((f) => ({ id: f.id, name: f.name, modifiedTime: f.modifiedTime, isGoogleSheet: f.mimeType === SHEET_MIME }));
}

// The spreadsheet as an .xlsx file, so it goes through the same reader as uploads.
async function downloadSpreadsheet(fileId, fetchImpl = fetch) {
  requireSheets();
  if (!/^[\w-]{10,200}$/.test(String(fileId))) throw new Error('Choose a spreadsheet.');
  const meta = await googleJSON(`https://www.googleapis.com/drive/v3/files/${fileId}?fields=id,name,mimeType&supportsAllDrives=true`, undefined, [DRIVE_SCOPE], fetchImpl);
  const token = await googleToken([DRIVE_SCOPE], fetchImpl);
  const url = meta.mimeType === SHEET_MIME
    ? `https://www.googleapis.com/drive/v3/files/${fileId}/export?mimeType=${encodeURIComponent(XLSX_MIME)}`
    : `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media&supportsAllDrives=true`;
  const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error((data.error && data.error.message) || `Google Drive: HTTP ${res.status}`);
  }
  return { name: meta.name, buffer: Buffer.from(await res.arrayBuffer()) };
}

/* ---------- months ---------- */

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const pad = (n) => String(n).padStart(2, '0');

// "Oct 2026", "October 2026", "2026-10", "10/2026", a Date or an Excel date -> "2026-10".
function toMonth(v) {
  if (v instanceof Date) return `${v.getUTCFullYear()}-${pad(v.getUTCMonth() + 1)}`;
  const s = String(v ?? '').trim().toLowerCase();
  let m = s.match(/^(\d{4})[-/.](\d{1,2})(?:[-/.]\d{1,2})?$/);
  if (m) return `${m[1]}-${pad(m[2])}`;
  m = s.match(/^(\d{1,2})[-/.](\d{4})$/);
  if (m) return `${m[2]}-${pad(m[1])}`;
  m = s.match(/^\d{1,2}[-/.](\d{1,2})[-/.](\d{4})$/);
  if (m) return `${m[2]}-${pad(m[1])}`;
  m = s.match(/^([a-z]{3})[a-z]*\.?[\s-]+'?(\d{2,4})$/);
  if (m && MONTHS.includes(m[1])) return `${m[2].length === 2 ? `20${m[2]}` : m[2]}-${pad(MONTHS.indexOf(m[1]) + 1)}`;
  return null;
}
const monthLabel = (ym) => { const [y, m] = ym.split('-'); return `${MONTHS[Number(m) - 1].replace(/^./, (c) => c.toUpperCase())} ${y}`; };
function addMonths(ym, n) {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
}

function putMetrics(projectId, source, rows) {
  const stmt = db.prepare(`
    INSERT INTO metrics (project_id, source, metric, month, value) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (project_id, source, metric, month) DO UPDATE SET value = excluded.value
  `);
  transaction(() => { for (const r of rows) if (Number.isFinite(r.value)) stmt.run(projectId, source, r.metric, r.month, r.value); });
  return rows.length;
}

/* ---------- Google access ----------
 * Either "Sign in with Google" (an agency Google account connected once in
 * Admin; its refresh token is stored encrypted) or a service account key. */

db.exec('CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
const getSetting = (k) => parseJSON(db.prepare('SELECT value FROM app_settings WHERE key = ?').get(k)?.value, null);
const putSetting = (k, v) => db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(k, JSON.stringify(v));
const dropSetting = (k) => db.prepare('DELETE FROM app_settings WHERE key = ?').run(k);

const GOOGLE_SCOPES = [
  'openid', 'email',
  'https://www.googleapis.com/auth/webmasters.readonly',
  'https://www.googleapis.com/auth/analytics.readonly',
  // Optional: pick a Google Sheet to import instead of uploading an .xlsx.
  'https://www.googleapis.com/auth/drive.readonly',
];
const REQUIRED_SCOPES = GOOGLE_SCOPES.slice(2, 4);
const DRIVE_SCOPE = GOOGLE_SCOPES[4];

let sealKey = null;
function setSecret(secret) { sealKey = crypto.createHash('sha256').update(`google-oauth:${secret}`).digest(); }
function seal(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', sealKey, iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}
function unseal(b64) {
  const buf = Buffer.from(b64, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', sealKey, buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
}

function oauthClient() {
  const id = process.env.GOOGLE_CLIENT_ID;
  const secret = process.env.GOOGLE_CLIENT_SECRET;
  return id && secret ? { id: id.trim(), secret: secret.trim() } : null;
}

function serviceAccount() {
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!raw) return null;
  const text = raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
  const json = parseJSON(text, null);
  if (!json || !json.client_email || !json.private_key) return null;
  return json;
}

// Who the portal reads Google data as: { mode: 'oauth' | 'service' | null, email }.
function googleIdentity() {
  const conn = getSetting('google_oauth');
  if (conn && oauthClient()) return { mode: 'oauth', email: conn.email, connectedAt: conn.connectedAt, sheets: (conn.scopes || []).includes(DRIVE_SCOPE) };
  const sa = serviceAccount();
  return sa ? { mode: 'service', email: sa.client_email } : { mode: null, email: null };
}

function googleAuthUrl(redirectUri, state) {
  const c = oauthClient();
  if (!c) throw new Error('Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in Railway first.');
  return `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
    client_id: c.id, redirect_uri: redirectUri, response_type: 'code', scope: GOOGLE_SCOPES.join(' '),
    access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state,
  })}`;
}

const tokenCache = new Map();

async function connectGoogle(code, redirectUri, fetchImpl = fetch) {
  const c = oauthClient();
  const res = await fetchImpl('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: c.id, client_secret: c.secret, redirect_uri: redirectUri, grant_type: 'authorization_code' }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`Google sign-in failed: ${data.error_description || data.error || res.status}`);
  if (!data.refresh_token) throw new Error('Google did not return a long-term token. Remove the portal under myaccount.google.com → Security → Third-party access, then connect again.');
  const granted = String(data.scope || '').split(' ');
  const missing = REQUIRED_SCOPES.filter((s) => !granted.includes(s));
  if (missing.length) throw new Error('Please tick both Search Console and Analytics on the Google permission screen.');
  // The id_token comes straight from Google over TLS, so its payload can be read as is.
  const claims = parseJSON(Buffer.from(String(data.id_token || '').split('.')[1] || '', 'base64url').toString('utf8'), {});
  putSetting('google_oauth', { email: claims.email || '', refresh: seal(data.refresh_token), scopes: granted, connectedAt: new Date().toISOString() });
  tokenCache.clear();
  tokenCache.set('oauth', { token: data.access_token, exp: Date.now() + (data.expires_in || 3600) * 1000 });
  return claims.email || '';
}

async function disconnectGoogle(fetchImpl = fetch) {
  const conn = getSetting('google_oauth');
  dropSetting('google_oauth');
  tokenCache.clear();
  if (!conn) return;
  try {
    await fetchImpl(`https://oauth2.googleapis.com/revoke?${new URLSearchParams({ token: unseal(conn.refresh) })}`, { method: 'POST' });
  } catch { /* already revoked or unreadable; the local copy is gone either way */ }
}

async function oauthToken(conn, fetchImpl) {
  const cached = tokenCache.get('oauth');
  if (cached && cached.exp > Date.now() + 60000) return cached.token;
  const c = oauthClient();
  let refresh;
  try { refresh = unseal(conn.refresh); } catch { throw new Error('The Google connection can no longer be read (the admin password or SESSION_SECRET changed). Connect Google again in Admin → Performance.'); }
  const res = await fetchImpl('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: c.id, client_secret: c.secret, refresh_token: refresh, grant_type: 'refresh_token' }),
  });
  const data = await res.json();
  if (!res.ok) {
    if (data.error === 'invalid_grant') throw new Error('The Google connection has expired or was removed. Connect Google again in Admin → Performance.');
    throw new Error(`Google sign-in failed: ${data.error_description || data.error || res.status}`);
  }
  tokenCache.set('oauth', { token: data.access_token, exp: Date.now() + (data.expires_in || 3600) * 1000 });
  return data.access_token;
}

async function googleToken(scopes, fetchImpl = fetch) {
  const conn = getSetting('google_oauth');
  if (conn && oauthClient()) return oauthToken(conn, fetchImpl);
  const sa = serviceAccount();
  if (!sa) throw new Error('Google is not connected yet. Click “Connect Google account” in Admin → Performance.');
  const key = scopes.join(' ');
  const cached = tokenCache.get(key);
  if (cached && cached.exp > Date.now() + 60000) return cached.token;
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
    iss: sa.client_email, scope: key, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
  })}`;
  const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(sa.private_key.replace(/\\n/g, '\n'), 'base64url');
  const res = await fetchImpl('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${sig}` }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`Google sign-in failed: ${data.error_description || data.error || res.status}`);
  tokenCache.set(key, { token: data.access_token, exp: Date.now() + (data.expires_in || 3600) * 1000 });
  return data.access_token;
}

async function googleJSON(url, body, scopes, fetchImpl = fetch) {
  const token = await googleToken(scopes, fetchImpl);
  const opts = body === undefined
    ? { headers: { Authorization: `Bearer ${token}` } }
    : { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  const res = await fetchImpl(url, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (data.error && data.error.message) || `HTTP ${res.status}`;
    const who = googleIdentity().email;
    throw new Error(res.status === 403 && who ? `${msg} Make sure ${who} has access to this property.` : msg);
  }
  return data;
}

// The Search Console sites and GA4 properties the connected account can see, for the pickers.
async function googleProperties(fetchImpl = fetch) {
  const out = { gsc: [], ga4: [], errors: [] };
  const scopes = REQUIRED_SCOPES;
  try {
    const r = await googleJSON('https://www.googleapis.com/webmasters/v3/sites', undefined, scopes, fetchImpl);
    out.gsc = (r.siteEntry || []).filter((s) => s.permissionLevel !== 'siteUnverifiedUser').map((s) => s.siteUrl).sort();
  } catch (err) { out.errors.push(`Search Console: ${err.message}`); }
  try {
    let pageToken = '';
    do {
      const r = await googleJSON(`https://analyticsadmin.googleapis.com/v1beta/accountSummaries?pageSize=200${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`, undefined, scopes, fetchImpl);
      for (const a of r.accountSummaries || []) {
        for (const p of a.propertySummaries || []) out.ga4.push({ id: String(p.property || '').replace('properties/', ''), name: `${p.displayName} (${a.displayName})` });
      }
      pageToken = r.nextPageToken || '';
    } while (pageToken);
  } catch (err) { out.errors.push(`GA4 list (enable the “Google Analytics Admin API” to pick from a list): ${err.message}`); }
  return out;
}

const isoDay = (d) => d.toISOString().slice(0, 10);
function syncWindow(settings) {
  const end = new Date();
  end.setUTCDate(end.getUTCDate() - 2); // Search Console data lags ~2 days
  const start = settings.start ? `${addMonths(settings.start, -12)}-01` : isoDay(new Date(Date.UTC(end.getUTCFullYear() - 1, end.getUTCMonth(), 1)));
  return { startDate: start, endDate: isoDay(end) };
}

/* Search Console: monthly clicks, impressions, CTR and average position, plus
 * each keyword's recent position in the client's country. */
const GSC_MIN_DAY_IMPRESSIONS = 3;
const COUNTRIES = { sg: 'sgp', my: 'mys', au: 'aus', uk: 'gbr', us: 'usa', hk: 'hkg' };
// ISO alpha-3 code Search Console filters by; '' means all countries.
function gscCountry(settings) {
  if (settings.country !== undefined) return settings.country;
  return COUNTRIES[(settings.semrush && settings.semrush.database) || 'sg'] || 'sgp';
}
function gscMonthly(rows) {
  const by = {};
  for (const r of rows || []) {
    const month = r.keys[0].slice(0, 7);
    const m = by[month] || (by[month] = { clicks: 0, impressions: 0, posW: 0 });
    m.clicks += r.clicks || 0;
    m.impressions += r.impressions || 0;
    m.posW += (r.position || 0) * (r.impressions || 0);
  }
  const out = [];
  for (const [month, m] of Object.entries(by)) {
    out.push({ metric: 'clicks', month, value: m.clicks });
    out.push({ metric: 'impressions', month, value: m.impressions });
    if (m.impressions) {
      out.push({ metric: 'ctr', month, value: (m.clicks / m.impressions) * 100 });
      out.push({ metric: 'position', month, value: m.posW / m.impressions });
    }
  }
  return out;
}

async function syncGSC(projectId, settings, fetchImpl = fetch) {
  const site = encodeURIComponent(settings.gscSite);
  const url = `https://www.googleapis.com/webmasters/v3/sites/${site}/searchAnalytics/query`;
  const scopes = ['https://www.googleapis.com/auth/webmasters.readonly'];
  const win = syncWindow(settings);
  const daily = await googleJSON(url, { ...win, dimensions: ['date'], rowLimit: 25000 }, scopes, fetchImpl);
  putMetrics(projectId, 'gsc', gscMonthly(daily.rows));
  // Per keyword: the average over the last 7 days and the best single day in
  // the last 28, both for searches from the client's country only.
  const daysBack = (n) => { const d = new Date(win.endDate); d.setUTCDate(d.getUTCDate() - n + 1); return isoDay(d); };
  const country = gscCountry(settings);
  const filters = country ? { dimensionFilterGroups: [{ filters: [{ dimension: 'country', operator: 'equals', expression: country }] }] } : {};
  const recent = await googleJSON(url, { startDate: daysBack(7), endDate: win.endDate, dimensions: ['query'], rowLimit: 5000, ...filters }, scopes, fetchImpl);
  const byDay = await googleJSON(url, { startDate: daysBack(28), endDate: win.endDate, dimensions: ['query', 'date'], rowLimit: 25000, ...filters }, scopes, fetchImpl);
  const kw = new Map();
  const entry = (q) => { const k = normalizeKey(q); if (!kw.has(k)) kw.set(k, { position: null, clicks: null, impressions: null, best: null, bestDate: '', posW: 0, impr28: 0 }); return kw.get(k); };
  for (const r of recent.rows || []) Object.assign(entry(r.keys[0]), { position: r.position, clicks: r.clicks, impressions: r.impressions });
  for (const r of byDay.rows || []) {
    const e = entry(r.keys[0]);
    // A day with one or two searches says little: a single appearance as a
    // link in Google's AI Overview counts as position 1 in Search Console.
    if ((r.impressions || 0) >= GSC_MIN_DAY_IMPRESSIONS && (e.best === null || r.position < e.best)) { e.best = r.position; e.bestDate = r.keys[1]; }
    // The 28-day average, weighted by searches like Search Console's own.
    e.posW += (r.position || 0) * (r.impressions || 0);
    e.impr28 += r.impressions || 0;
  }
  const stmt = db.prepare(`
    INSERT INTO live_ranks (project_id, source, keyword, position, clicks, impressions, best, best_date, avg28, impr28, fetched_at) VALUES (?, 'gsc', ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
  `);
  transaction(() => {
    db.prepare("DELETE FROM live_ranks WHERE project_id = ? AND source = 'gsc'").run(projectId);
    for (const [k, e] of kw) stmt.run(projectId, k, e.position, e.clicks, e.impressions, e.best, e.bestDate, e.impr28 ? e.posW / e.impr28 : null, e.impr28);
  });
  return (daily.rows || []).length;
}

/* GA4: organic sessions, key events (enquiries, bookings…) and revenue, plus
 * visits referred by AI assistants. */
const AI_SOURCES = 'chatgpt|openai|perplexity|gemini|bard|copilot|claude|deepseek|you\\.com';
function ga4Rows(report) {
  return (report.rows || []).map((r) => ({
    dims: r.dimensionValues.map((d) => d.value),
    vals: r.metricValues.map((m) => Number(m.value) || 0),
  }));
}
const ymOf = (v) => `${v.slice(0, 4)}-${v.slice(4, 6)}`;
function ga4Monthly(organic, ai) {
  const out = [];
  for (const r of ga4Rows(organic)) {
    const month = ymOf(r.dims[0]);
    out.push({ metric: 'organic_sessions', month, value: r.vals[0] });
    out.push({ metric: 'organic_key_events', month, value: r.vals[1] });
    out.push({ metric: 'organic_revenue', month, value: r.vals[2] });
  }
  const aiBy = {};
  for (const r of ga4Rows(ai)) aiBy[ymOf(r.dims[0])] = (aiBy[ymOf(r.dims[0])] || 0) + r.vals[0];
  for (const [month, value] of Object.entries(aiBy)) out.push({ metric: 'ai_sessions', month, value });
  return out;
}

async function syncGA4(projectId, settings, fetchImpl = fetch) {
  const prop = String(settings.ga4Property).replace(/^properties\//, '').trim();
  const url = `https://analyticsdata.googleapis.com/v1beta/properties/${prop}:runReport`;
  const scopes = ['https://www.googleapis.com/auth/analytics.readonly'];
  const win = syncWindow(settings);
  const dateRanges = [{ startDate: win.startDate, endDate: 'today' }];
  const organic = await googleJSON(url, {
    dateRanges,
    dimensions: [{ name: 'yearMonth' }],
    metrics: [{ name: 'sessions' }, { name: 'keyEvents' }, { name: 'totalRevenue' }],
    dimensionFilter: { filter: { fieldName: 'sessionDefaultChannelGroup', stringFilter: { value: 'Organic Search' } } },
  }, scopes, fetchImpl);
  const ai = await googleJSON(url, {
    dateRanges,
    dimensions: [{ name: 'yearMonth' }, { name: 'sessionSource' }],
    metrics: [{ name: 'sessions' }],
    dimensionFilter: { filter: { fieldName: 'sessionSource', stringFilter: { matchType: 'PARTIAL_REGEXP', value: AI_SOURCES, caseSensitive: false } } },
  }, scopes, fetchImpl);
  return putMetrics(projectId, 'ga4', ga4Monthly(organic, ai));
}

/* SEMrush: where the domain ranks today for its keywords (organic database). */
function parseSemrush(text) {
  const lines = String(text).trim().split(/\r?\n/);
  if (!lines.length || /^ERROR/i.test(lines[0])) throw new Error(`SEMrush: ${lines[0] || 'empty response'}`);
  const head = lines[0].split(';').map((h) => h.trim().toLowerCase());
  const col = (re) => head.findIndex((h) => re.test(h));
  const ki = col(/keyword/); const pi = col(/^position$/); const vi = col(/volume/); const ui = col(/url/);
  return lines.slice(1).map((l) => l.split(';')).map((c) => ({
    keyword: normalizeKey(c[ki] || ''), position: Number(c[pi]) || null, volume: Number(c[vi]) || null, url: ui >= 0 ? c[ui] : '',
  })).filter((r) => r.keyword);
}

async function syncSemrush(projectId, settings, fetchImpl = fetch) {
  const key = process.env.SEMRUSH_API_KEY;
  if (!key) throw new Error('SEMrush is not set up (SEMRUSH_API_KEY).');
  const domain = String(settings.semrush?.domain || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!domain) throw new Error('Add the website domain for SEMrush.');
  const params = new URLSearchParams({
    type: 'domain_organic', key, domain, database: settings.semrush?.database || 'sg',
    display_limit: '1000', export_columns: 'Ph,Po,Nq,Ur',
  });
  const res = await fetchImpl(`https://api.semrush.com/?${params}`);
  const rows = parseSemrush(await res.text());
  const stmt = db.prepare(`
    INSERT INTO live_ranks (project_id, source, keyword, position, url, volume, fetched_at) VALUES (?, 'semrush', ?, ?, ?, ?, datetime('now'))
    ON CONFLICT (project_id, source, keyword) DO UPDATE SET position = excluded.position, url = excluded.url, volume = excluded.volume, fetched_at = excluded.fetched_at
  `);
  transaction(() => {
    db.prepare("DELETE FROM live_ranks WHERE project_id = ? AND source = 'semrush'").run(projectId);
    for (const r of rows) stmt.run(projectId, r.keyword, r.position, r.url, r.volume);
  });
  return rows.length;
}

/* ---------- DataForSEO: Google's live results and AI Overview, per keyword ----------
 * One live check per tracked keyword: the exact Google position of the
 * client's site, and whether (and where) the business is named in Google's
 * AI Overview. Needs DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD. */

const DFS_URL = 'https://api.dataforseo.com/v3/serp/google/organic/live/advanced';
let dfsRetryMs = 3000; // shortened in tests
const DFS_DEPTH = 20; // results per check: positions 1-20 (deeper checks cost more)
const DFS_COST = 0.006; // about US$ per keyword check at this depth, including the AI Overview add-on
const dfsConfigured = () => Boolean(process.env.DATAFORSEO_LOGIN && process.env.DATAFORSEO_PASSWORD);
const bareDomain = (s) => String(s || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[/?#].*$/, '');
const squash = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

// Where the business appears in an AI Overview, with the evidence:
// - cited: one of the sources Google lists, and its place in that list;
// - named: the answer text itself mentions the business (or its website).
// Only the sources (references) and the answer text are read, not images or
// other links, so a logo or a stray link never counts.
function aiOverviewPlace(item, { domain, brand }) {
  if (!item) return null;
  const refs = [];
  const texts = [];
  const visit = (node, depth = 0) => {
    if (!node || typeof node !== 'object' || depth > 6) return;
    if (Array.isArray(node)) { node.forEach((n) => visit(n, depth + 1)); return; }
    // Answer text, including the titles of list items such as "Top Hearing
    // Aid Specialists": The Hearing Room…; sources are read separately.
    for (const k of ['markdown', 'text', 'title']) if (typeof node[k] === 'string') texts.push(node[k]);
    if (Array.isArray(node.references)) refs.push(...node.references);
    if (Array.isArray(node.items)) node.items.forEach((n) => visit(n, depth + 1));
  };
  // The overview's own source list first (the order Google shows), then any
  // sources cited only by one of its paragraphs.
  if (Array.isArray(item.references)) refs.push(...item.references);
  visit({ items: item.items, markdown: item.markdown, text: item.text });
  const sources = [];
  const seen = new Set();
  for (const r of refs) {
    if (!r || typeof r !== 'object') continue;
    const d = bareDomain(r.domain || r.url);
    const label = (r.source || r.title || d || '').trim();
    const key = d && !/(^|\.)google\./.test(d) ? d : squash(label);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    sources.push({ domain: d, label, title: r.title || '' });
  }
  const want = bareDomain(domain);
  const name = String(brand || '').replace(/\b(llc|llp|pte|ltd|limited|inc)\.?\b/gi, '').replace(/\s+/g, ' ').trim();
  const nameRe = name.length > 3 ? new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+')}\\b`, 'i') : null;
  const isUs = (x) => (want && (x.domain === want || x.domain.endsWith(`.${want}`))) || (nameRe && (nameRe.test(x.label) || nameRe.test(x.title)));
  const idx = sources.findIndex(isUs);
  const answer = texts.join('\n').replace(/\s+/g, ' ');
  const m = (nameRe && answer.match(nameRe)) || (want && answer.toLowerCase().includes(want) ? { index: answer.toLowerCase().indexOf(want), 0: want } : null);
  const snippet = m ? `${m.index > 80 ? '…' : ''}${answer.slice(Math.max(0, m.index - 80), m.index + m[0].length + 80).trim()}${m.index + m[0].length + 80 < answer.length ? '…' : ''}` : '';
  return {
    shown: idx >= 0 || Boolean(m),
    pos: idx >= 0 ? idx + 1 : null,
    cited: idx >= 0,
    named: Boolean(m),
    sources: sources.slice(0, 12).map((x) => (x.domain && !/(^|\.)google\./.test(x.domain) ? `${x.label}${x.label.toLowerCase().includes(x.domain) ? '' : ` (${x.domain})`}` : x.label)),
    snippet,
  };
}

function dfsResult(task, { domain, brand }) {
  const items = (((task.result || [])[0] || {}).items) || [];
  const want = bareDomain(domain);
  const organic = items.filter((i) => i.type === 'organic')
    .find((i) => { const d = bareDomain(i.domain || i.url); return d === want || d.endsWith(`.${want}`); });
  const ai = items.find((i) => i.type === 'ai_overview');
  return {
    serp: serpSnapshot(items, ai),
    position: organic ? (organic.rank_group ?? organic.rank_absolute ?? null) : null,
    url: organic ? organic.url || '' : '',
    ai: ai ? { ...aiOverviewPlace(ai, { domain, brand }), present: true } : { shown: false, pos: null, present: false },
  };
}

// What competitors are read from later: the organic results in order, and the
// AI Overview's sources (in Google's order) and answer text.
function serpSnapshot(items, ai) {
  const organic = [];
  for (const i of items) {
    if (i.type !== 'organic') continue;
    const d = bareDomain(i.domain || i.url);
    if (d) organic.push({ d, r: i.rank_group ?? i.rank_absolute ?? organic.length + 1, u: String(i.url || '').slice(0, 300) });
  }
  let aio = null;
  if (ai) {
    const refs = [];
    const texts = [];
    const visit = (node, depth = 0) => {
      if (!node || typeof node !== 'object' || depth > 6) return;
      if (Array.isArray(node)) { node.forEach((n) => visit(n, depth + 1)); return; }
      for (const k of ['markdown', 'text', 'title']) if (typeof node[k] === 'string') texts.push(node[k]);
      if (Array.isArray(node.references)) refs.push(...node.references);
      if (Array.isArray(node.items)) node.items.forEach((n) => visit(n, depth + 1));
    };
    if (Array.isArray(ai.references)) refs.push(...ai.references);
    visit({ items: ai.items, markdown: ai.markdown, text: ai.text });
    const seen = new Set();
    const src = [];
    for (const r of refs) {
      if (!r || typeof r !== 'object') continue;
      const d = bareDomain(r.domain || r.url);
      const l = String(r.source || r.title || '').trim().slice(0, 120);
      const key = d || squash(l);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      src.push({ d, l });
    }
    aio = { src: src.slice(0, 20), text: [...new Set(texts)].join('\n').replace(/\s+/g, ' ').slice(0, 6000) };
  }
  return { organic: organic.slice(0, DFS_DEPTH), aio };
}

// One live Google check for one keyword.
async function dfsTask(keyword, cfg, fetchImpl = fetch) {
  return dfsPost(DFS_URL, { keyword, location_name: cfg.location || 'Singapore', language_code: 'en', device: cfg.device || 'desktop', depth: DFS_DEPTH, load_async_ai_overview: true }, fetchImpl);
}

// One live DataForSEO task (each live call takes exactly one task).
async function dfsPost(url, body, fetchImpl = fetch) {
  const auth = `Basic ${Buffer.from(`${process.env.DATAFORSEO_LOGIN}:${process.env.DATAFORSEO_PASSWORD}`).toString('base64')}`;
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: JSON.stringify([body]),
    });
  } catch (err) { throw new Error(`DataForSEO could not be reached: ${err.message}`); }
  const data = await res.json().catch(() => ({}));
  const task = (data.tasks || [])[0];
  if (res.ok && task && task.status_code === 20000) return task;
  // DataForSEO's own words and code, so the team sees exactly what it said.
  const code = (task && task.status_code && task.status_code !== 20000 ? task.status_code : data.status_code) || res.status;
  const said = `${(task && task.status_code !== 20000 && task.status_message) || data.status_message || `HTTP ${res.status}`} (code ${code})`;
  const err = new Error(`DataForSEO: ${said}`);
  // Codes from DataForSEO's list of response codes (docs: appendix/errors).
  const settings = 'app.dataforseo.com → API settings';
  if (res.status === 401 || code === 40100) {
    err.message = `DataForSEO: wrong login or password: ${said}. Use the API login and API password from app.dataforseo.com → API Access, not your account password.`;
    err.fatal = true;
  } else if (code === 40200 || code === 40210) {
    err.message = `DataForSEO says: ${said}. Check the balance at app.dataforseo.com, and that DATAFORSEO_LOGIN in Railway is the account you topped up.`;
    err.fatal = true;
  } else if (code === 40203) {
    err.message = `DataForSEO says: ${said}. This is the daily spending limit on your account, not your balance: raise it in ${settings}.`;
    err.fatal = true;
  } else if (code === 40205 || code === 40206) {
    err.message = `DataForSEO says: ${said}. Raise the duplicate task limit in ${settings}, or check again later.`;
    err.fatal = true;
  } else if (code === 40207) {
    err.message = `DataForSEO says: ${said}. Remove the IP whitelist in app.dataforseo.com → API Access, or add Railway's IP.`;
    err.fatal = true;
  } else if (code === 40104 || code === 40201) {
    err.message = `DataForSEO says: ${said}`;
    err.fatal = true;
  } else if (res.status === 429 || code === 40202 || code === 40209 || code === 40101 || code === 40103 || code === 40107) {
    err.retry = true; // busy, or a one-off failure on DataForSEO's side
  }
  throw err;
}

// The team's "Test one keyword": what Google returned, and why the business was or was not matched.
async function dfsTest(projectId, keyword, fetchImpl = fetch) {
  if (!dfsConfigured()) throw new Error('DataForSEO is not set up yet: add DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD in Railway → Variables, then redeploy.');
  const cfg = getSettings(projectId).dataforseo || {};
  const domain = bareDomain(cfg.domain);
  if (!domain) throw new Error('Add the website domain first, then press Save.');
  const task = await dfsTask(keyword, cfg, fetchImpl);
  const items = (((task.result || [])[0] || {}).items) || [];
  const ai = items.find((i) => i.type === 'ai_overview');
  const sources = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node.domain || node.url) sources.push(`${node.title || node.source || ''} (${bareDomain(node.domain || node.url)})`.trim());
    for (const [k, v] of Object.entries(node)) if (k !== 'markdown' && typeof v === 'object') walk(v);
  };
  if (ai) walk(ai);
  const r = dfsResult(task, { domain, brand: cfg.brand });
  return {
    keyword, cost: task.cost,
    itemTypes: [...new Set(items.map((i) => i.type))],
    aiOverview: Boolean(ai),
    aiSources: r.ai.sources || [...new Set(sources)].slice(0, 15),
    ai: r.ai, position: r.position, url: r.url,
    topResults: items.filter((i) => i.type === 'organic').slice(0, 5).map((i) => `${i.rank_group}. ${bareDomain(i.domain || i.url)}`),
  };
}

async function syncDataForSEO(projectId, settings, fetchImpl = fetch, keywordsList = null) {
  if (!dfsConfigured()) throw new Error('DataForSEO is not set up (DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD).');
  const cfg = settings.dataforseo || {};
  const domain = bareDomain(cfg.domain);
  if (!domain) throw new Error('Add the website domain for DataForSEO.');
  const keywords = keywordsList || trackedKeywords(projectId);
  if (!keywords.length) throw new Error('Upload the keyword sheet first.');
  const results = [];
  const failed = [];
  let cost = 0;
  let fatal = null;
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const check = async (keyword) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const task = await dfsTask(keyword, cfg, fetchImpl);
        cost += Number(task.cost) || 0;
        results.push({ keyword, ...dfsResult(task, { domain, brand: cfg.brand }) });
        return;
      } catch (err) {
        // Too many requests at once: wait and try that keyword again.
        if (err.retry && attempt < 3) { await pause(dfsRetryMs * (attempt + 1)); continue; }
        throw err;
      }
    }
  };
  // Two at a time. One keyword failing does not stop the others; a wrong
  // login or an empty account does.
  const queue = [...keywords];
  await Promise.all(Array.from({ length: 2 }, async () => {
    while (queue.length && !fatal) {
      const k = queue.shift();
      try { await check(k); } catch (err) { if (err.fatal) fatal = err; else failed.push({ keyword: k, message: err.message }); }
    }
  }));
  const fail = (err) => {
    const st = getSettings(projectId);
    st.dataforseo = { ...(st.dataforseo || {}), lastError: err.message, lastErrorAt: new Date().toISOString() };
    saveSettings(projectId, st);
    return err;
  };
  const failure = fatal || (failed.length ? new Error(`${failed.length} ${failed.length === 1 ? 'keyword' : 'keywords'} could not be checked (${failed.slice(0, 3).map((f) => `“${f.keyword}”`).join(', ')}${failed.length > 3 ? '…' : ''}): ${failed[0].message}`) : null);
  if (failure && !results.length) throw fail(failure);
  const stmt = db.prepare(`
    INSERT INTO live_ranks (project_id, source, keyword, position, url, ai_pos, ai_shown, ai_detail, serp, fetched_at) VALUES (?, 'dataforseo', ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT (project_id, source, keyword) DO UPDATE SET position = excluded.position, url = excluded.url, ai_pos = excluded.ai_pos, ai_shown = excluded.ai_shown, ai_detail = excluded.ai_detail, serp = excluded.serp, fetched_at = excluded.fetched_at
  `);
  const today = new Date().toISOString().slice(0, 10);
  const hist = db.prepare(`
    INSERT INTO rank_history (project_id, keyword, day, position) VALUES (?, ?, ?, ?)
    ON CONFLICT (project_id, keyword, day) DO UPDATE SET position = CASE
      WHEN excluded.position IS NULL THEN rank_history.position
      WHEN rank_history.position IS NULL OR excluded.position < rank_history.position THEN excluded.position
      ELSE rank_history.position END
  `);
  transaction(() => {
    for (const r of results) {
      const detail = { present: r.ai.present, cited: Boolean(r.ai.cited), named: Boolean(r.ai.named), sources: r.ai.sources || [], snippet: r.ai.snippet || '' };
      stmt.run(projectId, normalizeKey(r.keyword), r.position, r.url, r.ai.pos, r.ai.shown ? 1 : 0, JSON.stringify(detail), JSON.stringify({ ...r.serp, keyword: r.keyword }));
      // Two checks on one day keep the better position.
      hist.run(projectId, normalizeKey(r.keyword), today, r.position);
    }
  });
  const fresh = getSettings(projectId);
  fresh.dataforseo = {
    ...(fresh.dataforseo || {}),
    lastRun: new Date().toISOString(), lastCost: Math.round(cost * 10000) / 10000, lastCount: results.length,
    // What the check found, so the team can see it worked even when the business is not named yet.
    lastSummary: {
      aiPresent: results.filter((r) => r.ai.present).length,
      shown: results.filter((r) => r.ai.shown).length,
      cited: results.filter((r) => r.ai.cited).length,
      named: results.filter((r) => r.ai.named).length,
      first: results.filter((r) => r.ai.pos === 1).length,
      ranked: results.filter((r) => r.position !== null).length,
    },
    lastError: failure ? `${failure.message} (${results.length} of ${keywords.length} keywords were checked)` : null,
    lastErrorAt: failure ? new Date().toISOString() : null,
  };
  saveSettings(projectId, fresh);
  if (failure) throw new Error(`${failure.message} (${results.length} of ${keywords.length} keywords were checked)`);
  return results.length;
}

// The tracked keywords from the latest keyword sheet.
function trackedKeywords(projectId) {
  const d = db.prepare("SELECT id, columns FROM datasets WHERE project_id = ? AND tab = 'keywords' AND kind = 'table' ORDER BY id DESC LIMIT 1").get(projectId);
  if (!d) return [];
  const pi = primaryColumn(parseJSON(d.columns, []), 'keywords');
  const seen = new Set();
  return db.prepare('SELECT data FROM items WHERE dataset_id = ? ORDER BY position').all(d.id)
    .map((r) => String(parseJSON(r.data, [])[pi] ?? '').trim())
    .filter((k) => k && !seen.has(normalizeKey(k)) && seen.add(normalizeKey(k)));
}

/* ---------- ChatGPT answers (DataForSEO LLM Scraper, live) ----------
 * Asks ChatGPT each tracked keyword (or prompt), as a person in the chosen
 * location would, with web search on, and records whether the business is
 * named in the answer, in which place among the businesses named, and
 * whether its website is cited. About US$0.004 per answer. */

const GPT_URL = 'https://api.dataforseo.com/v3/ai_optimization/chat_gpt/llm_scraper/live/advanced';
const GPT_COST = 0.004;

async function chatgptTask(prompt, cfg, fetchImpl = fetch) {
  return dfsPost(GPT_URL, { keyword: prompt, location_name: cfg.location || 'Singapore', language_code: 'en', force_web_search: true }, fetchImpl);
}

// Where the business is in a ChatGPT answer. The businesses ChatGPT names
// are its brand entities and local business listings, put in the order they
// first appear in the answer; the sources are the pages it cited.
function chatgptPlace(result, { domain, brand }) {
  if (!result) return { present: false, shown: false, pos: null };
  const want = bareDomain(domain);
  const name = String(brand || '').replace(/\b(llc|llp|pte|ltd|limited|inc)\.?\b/gi, '').replace(/\s+/g, ' ').trim();
  const nameRe = name.length > 3 ? new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+')}\\b`, 'i') : null;
  const ours = (title, domains) => (want && domains.some((d) => d === want || d.endsWith(`.${want}`))) || (nameRe && nameRe.test(title || ''));
  const items = result.items || [];
  const answer = [result.markdown, ...items.map((i) => i.markdown)].filter((t) => typeof t === 'string').join('\n');
  const lower = answer.toLowerCase();

  const named = new Map(); // key -> { title, domains, at }
  const add = (title, domains) => {
    const t = String(title || '').trim();
    if (!t) return;
    const key = squash(t);
    const doms = domains.map(bareDomain).filter(Boolean);
    const prev = named.get(key);
    if (prev) { prev.domains.push(...doms); return; }
    // Where the answer first names it, also without "LLC", "Pte Ltd"…
    const bare = t.replace(/[,.]?\s*\b(llc|llp|pte\.?|ltd\.?|limited|inc\.?)(\s+(llc|llp|pte\.?|ltd\.?|limited|inc\.?))*\s*$/i, "").trim();
    const hits = [t, bare].filter(Boolean).map((x) => lower.indexOf(x.toLowerCase())).filter((i) => i >= 0);
    const at = hits.length ? Math.min(...hits) : -1;
    named.set(key, { title: t, domains: doms, at: at < 0 ? Infinity : at, order: named.size });
  };
  for (const b of result.brand_entities || []) add(b.title, (b.urls || []).map((u) => u.domain || u.url));
  for (const it of items) {
    for (const b of it.brand_entities || []) add(b.title, (b.urls || []).map((u) => u.domain || u.url));
    if (it.type === 'chat_gpt_local_businesses') for (const lb of it.items || []) add(lb.title, [lb.domain || lb.url]);
  }
  const brands = [...named.values()].sort((a, b) => a.at - b.at || a.order - b.order);
  const bIdx = brands.findIndex((b) => ours(b.title, b.domains));

  const sources = [];
  const seen = new Set();
  for (const src of [...(result.sources || []), ...items.flatMap((i) => i.sources || [])]) {
    const d = bareDomain(src.domain || src.url);
    if (!d || seen.has(d)) continue;
    seen.add(d);
    sources.push({ domain: d, title: src.title || d });
  }
  const sIdx = sources.findIndex((x) => x.domain === want || x.domain.endsWith(`.${want}`));

  const m = (nameRe && answer.match(nameRe)) || null;
  const flat = answer.replace(/\s+/g, ' ');
  const fm = nameRe ? flat.match(nameRe) : null;
  const snippet = fm ? `${fm.index > 80 ? '…' : ''}${flat.slice(Math.max(0, fm.index - 80), fm.index + fm[0].length + 100).trim()}${fm.index + fm[0].length + 100 < flat.length ? '…' : ''}` : '';
  const isNamed = bIdx >= 0 || Boolean(m);
  return {
    present: true,
    shown: isNamed || sIdx >= 0,
    named: isNamed,
    pos: bIdx >= 0 ? bIdx + 1 : null, // place among the businesses named
    cited: sIdx >= 0,
    citePos: sIdx >= 0 ? sIdx + 1 : null,
    brands: brands.slice(0, 12).map((b) => b.title),
    sources: sources.slice(0, 12).map((x) => `${x.title} (${x.domain})`),
    snippet,
    // For competitors: every business named, in order, with its websites,
    // every source domain, and the answer text.
    serp: {
      brands: brands.slice(0, 25).map((b) => ({ t: b.title, d: [...new Set(b.domains)].slice(0, 5) })),
      src: sources.slice(0, 25).map((x) => x.domain),
      text: flat.slice(0, 6000),
    },
  };
}

// The prompts in the latest Prompts upload (their first text column).
function trackedPrompts(projectId) {
  const out = [];
  const seen = new Set();
  for (const d of db.prepare("SELECT id, columns FROM datasets WHERE id IN (SELECT MAX(id) FROM datasets WHERE project_id = ? AND tab = 'prompts' AND kind = 'table' GROUP BY name)").all(projectId)) {
    const pi = primaryColumn(parseJSON(d.columns, []), 'prompts');
    for (const r of db.prepare('SELECT data FROM items WHERE dataset_id = ? ORDER BY position').all(d.id)) {
      const t = String(parseJSON(r.data, [])[pi] ?? '').trim();
      if (t && !seen.has(normalizeKey(t))) { seen.add(normalizeKey(t)); out.push(t); }
    }
  }
  return out;
}

const chatgptList = (projectId, cfg) => ((cfg && cfg.source) === 'prompts' ? trackedPrompts(projectId) : trackedKeywords(projectId));

async function syncChatGPT(projectId, settings, fetchImpl = fetch) {
  if (!dfsConfigured()) throw new Error('DataForSEO is not set up (DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD).');
  const cfg = settings.chatgpt || {};
  const site = settings.dataforseo || {};
  const domain = bareDomain(cfg.domain || site.domain);
  if (!domain) throw new Error('Add the website domain first (on the Google AI Overview card).');
  const list = chatgptList(projectId, cfg);
  if (!list.length) throw new Error(cfg.source === 'prompts' ? 'Upload the Prompts sheet first.' : 'Upload the keyword sheet first.');
  const target = { domain, brand: cfg.brand || site.brand };
  const results = [];
  const failed = [];
  let fatal = null;
  let cost = 0;
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const queue = [...list];
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (queue.length && !fatal) {
      const q = queue.shift();
      for (let attempt = 0; ; attempt++) {
        try {
          const task = await chatgptTask(q, { location: cfg.location || site.location }, fetchImpl);
          cost += Number(task.cost) || 0;
          results.push({ prompt: q, ...chatgptPlace((task.result || [])[0], target) });
          break;
        } catch (err) {
          if (err.retry && attempt < 2) { await pause(dfsRetryMs * (attempt + 1)); continue; }
          if (err.fatal) fatal = err; else failed.push({ prompt: q, message: err.message });
          break;
        }
      }
    }
  }));
  const failure = fatal || (failed.length ? new Error(`${failed.length} could not be checked (${failed.slice(0, 3).map((f) => `“${f.prompt}”`).join(', ')}${failed.length > 3 ? '…' : ''}): ${failed[0].message}`) : null);
  const st = getSettings(projectId);
  if (!results.length && failure) {
    st.chatgpt = { ...(st.chatgpt || {}), lastError: failure.message, lastErrorAt: new Date().toISOString() };
    saveSettings(projectId, st);
    throw failure;
  }
  const stmt = db.prepare(`
    INSERT INTO live_ranks (project_id, source, keyword, position, url, ai_pos, ai_shown, ai_detail, serp, fetched_at) VALUES (?, 'chatgpt', ?, ?, '', ?, ?, ?, ?, datetime('now'))
    ON CONFLICT (project_id, source, keyword) DO UPDATE SET position = excluded.position, ai_pos = excluded.ai_pos, ai_shown = excluded.ai_shown, ai_detail = excluded.ai_detail, serp = excluded.serp, fetched_at = excluded.fetched_at
  `);
  transaction(() => {
    for (const r of results) {
      stmt.run(projectId, normalizeKey(r.prompt), r.pos, r.citePos, r.shown ? 1 : 0, JSON.stringify({
        prompt: r.prompt, present: true, named: r.named, cited: r.cited, citePos: r.citePos, brands: r.brands, sources: r.sources, snippet: r.snippet,
      }), JSON.stringify({ ...(r.serp || {}), prompt: r.prompt }));
    }
  });
  st.chatgpt = {
    ...(st.chatgpt || {}),
    lastRun: new Date().toISOString(), lastCount: results.length, lastCost: Math.round(cost * 10000) / 10000,
    lastSummary: { named: results.filter((r) => r.named).length, first: results.filter((r) => r.pos === 1).length, cited: results.filter((r) => r.cited).length },
    lastError: failure ? `${failure.message} (${results.length} of ${list.length} were checked)` : null,
    lastErrorAt: failure ? new Date().toISOString() : null,
  };
  saveSettings(projectId, st);
  if (failure) throw new Error(`${failure.message} (${results.length} of ${list.length} were checked)`);
  return results.length;
}

async function chatgptTest(projectId, prompt, fetchImpl = fetch) {
  if (!dfsConfigured()) throw new Error('DataForSEO is not set up yet: add DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD in Railway → Variables, then redeploy.');
  const settings = getSettings(projectId);
  const cfg = settings.chatgpt || {};
  const site = settings.dataforseo || {};
  const task = await chatgptTask(prompt, { location: cfg.location || site.location }, fetchImpl);
  const r = (task.result || [])[0] || {};
  return { prompt, cost: task.cost, ...chatgptPlace(r, { domain: cfg.domain || site.domain, brand: cfg.brand || site.brand }), answer: String(r.markdown || '').slice(0, 1500) };
}

function dfsDue(cfg) {
  if (!cfg || !cfg.enabled) return false;
  if (!cfg.lastRun) return true;
  const gap = cfg.frequency === 'daily' ? 20 * 3600 * 1000 : cfg.frequency === '2days' ? 44 * 3600 * 1000 : 6.5 * 24 * 3600 * 1000;
  return Date.now() - Date.parse(cfg.lastRun) > gap;
}

async function syncProject(projectId, { only, fetchImpl = fetch } = {}) {
  const settings = getSettings(projectId);
  const result = { synced: [], errors: [] };
  // Each finished job goes in the AI impact log (counts only).
  const logImpact = (name, n) => {
    const impact = require('./impact');
    if (name === 'dataforseo') impact.log(projectId, 'google_check', n);
    else if (name === 'chatgpt') impact.log(projectId, 'chatgpt_check', n);
    else if (name === 'competitors') impact.log(projectId, 'competitor_refresh', n);
    else impact.log(projectId, 'data_sync', 1);
  };
  const run = async (name, cond, fn) => {
    if (!cond || (only && only !== name)) return;
    try { logImpact(name, await fn()); result.synced.push(name); } catch (err) { result.errors.push(`${name.toUpperCase()}: ${err.message}`); }
  };
  await run('gsc', settings.gscSite, () => syncGSC(projectId, settings, fetchImpl));
  await run('ga4', settings.ga4Property, () => syncGA4(projectId, settings, fetchImpl));
  await run('semrush', settings.semrush && settings.semrush.enabled, () => syncSemrush(projectId, settings, fetchImpl));
  // Weekly (or daily) live checks; "Check now" in admin runs them straight away.
  await run('dataforseo', only === 'dataforseo' || dfsDue(settings.dataforseo), () => syncDataForSEO(projectId, settings, fetchImpl));
  await run('chatgpt', only === 'chatgpt' || dfsDue(settings.chatgpt), () => syncChatGPT(projectId, settings, fetchImpl));
  // Competitors' authority, links and Google footprint (weekly), then a dated
  // snapshot of the head-to-head for the trend and "overtook" lines.
  const competitors = require('./competitors');
  await run('competitors', only === 'competitors' || (!only && competitors.due(projectId)), () => competitors.syncAuthority(projectId, fetchImpl));
  if (result.synced.some((x) => ['dataforseo', 'chatgpt', 'competitors'].includes(x))) competitors.snapshot(projectId);
  const fresh = getSettings(projectId);
  fresh.lastSync = new Date().toISOString();
  fresh.lastErrors = result.errors;
  saveSettings(projectId, fresh);
  return result;
}

/* Daily refresh for every project with a connection. */
function startScheduler() {
  const tick = async () => {
    for (const p of db.prepare("SELECT id, analytics FROM projects WHERE analytics != '{}'").all()) {
      const s = parseJSON(p.analytics, {});
      const due = !s.lastSync || Date.now() - Date.parse(s.lastSync) > 20 * 3600 * 1000;
      if (due && (s.gscSite || s.ga4Property || (s.semrush && s.semrush.enabled))) await syncProject(p.id).catch(() => {});
      else {
        if (dfsDue(s.dataforseo)) await syncProject(p.id, { only: 'dataforseo' }).catch(() => {});
        if (dfsDue(s.chatgpt)) await syncProject(p.id, { only: 'chatgpt' }).catch(() => {});
        if (require('./competitors').due(p.id)) await syncProject(p.id, { only: 'competitors' }).catch(() => {});
      }
    }
  };
  setTimeout(tick, 30 * 1000).unref();
  setInterval(tick, 3600 * 1000).unref();
}

/* ---------- monthly numbers from Excel ---------- */

// A Search Console "Dates" export (Date, Clicks, Impressions, CTR, Position) or
// any sheet with a Month column and one column per business metric.
function importMetricSheets(projectId, sheets) {
  let count = 0;
  const found = [];
  for (const sh of sheets) {
    const cols = sh.columns.map((c) => c.toLowerCase());
    const di = cols.findIndex((c) => /^(month|date|period|top dates|dates)$/.test(c));
    if (di < 0 || !sh.rows.length) continue;
    const gsc = cols.includes('clicks') && cols.includes('impressions');
    if (gsc) {
      const rows = [];
      for (const r of sh.rows) {
        const month = toMonth(String(r[di] ?? '').slice(0, 10));
        if (!month) continue;
        rows.push({
          keys: [`${month}-01`],
          clicks: Number(r[cols.indexOf('clicks')]) || 0,
          impressions: Number(r[cols.indexOf('impressions')]) || 0,
          position: Number(r[cols.indexOf('position')]) || 0,
        });
      }
      count += putMetrics(projectId, 'gsc', gscMonthly(rows));
      found.push(`${sh.name}: Search Console clicks and impressions`);
      continue;
    }
    const rows = [];
    for (const r of sh.rows) {
      const month = toMonth(r[di]);
      if (!month) continue;
      sh.columns.forEach((c, i) => {
        if (i === di) return;
        const v = typeof r[i] === 'number' ? r[i] : Number(String(r[i] ?? '').replace(/[$,%\s]|S\$/g, ''));
        if (r[i] !== null && r[i] !== '' && Number.isFinite(v)) rows.push({ metric: c.trim().slice(0, 60), month, value: v });
      });
    }
    if (rows.length) {
      count += putMetrics(projectId, 'manual', rows);
      found.push(`${sh.name}: ${[...new Set(rows.map((r) => r.metric))].join(', ')}`);
    }
  }
  return { count, found };
}

/* ---------- SEO / AEO timelines from the ranking sheets ---------- */

const ACTUAL_RE = /(actual|current|existing|latest).*(rank|position)|^(rank|ranking|position|google rank(ing)?|current position)$/i;
const AI_COL_RE = /(ai overview|chatgpt|gemini|perplexity|copilot|ai mode)/i;
// AI answers columns in the ranking sheet, e.g. "AI Overview (Month 4)":
// 1 = named first, Yes = shown, blank / No = not shown.
const AI_SKIP_RE = /note|comment|url|link|source|screenshot|volume/i;
function aiEngine(header) {
  const h = header.toLowerCase();
  if (/ai overview/.test(h)) return 'Google AI Overview';
  if (/ai mode/.test(h)) return 'Google AI Mode';
  if (/chatgpt/.test(h)) return 'ChatGPT';
  if (/gemini/.test(h)) return 'Gemini';
  if (/perplexity/.test(h)) return 'Perplexity';
  if (/copilot/.test(h)) return 'Copilot';
  return null;
}
function aiPlace(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return v >= 1 && v <= 100 ? { shown: true, pos: v } : { shown: false, pos: null };
  const s = String(v).trim();
  const m = s.match(/^#?\s*(\d{1,3})(?!\d)/);
  if (m && Number(m[1]) >= 1) return { shown: true, pos: Number(m[1]) };
  if (/^(yes|y|✓|✔|cited|mentioned|appears?|shown|listed|featured|included)\b/i.test(s)) return { shown: true, pos: null };
  return { shown: false, pos: null };
}

const rankNum = (v) => {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return v;
  if (/^\s*>\s*\d+/.test(String(v))) return 101;
  const n = Number(String(v).trim());
  return Number.isFinite(n) ? n : null;
};
const buckets = (vals) => ({
  top3: vals.filter((r) => r !== null && r <= 3).length,
  top10: vals.filter((r) => r !== null && r <= 10).length,
  top30: vals.filter((r) => r !== null && r <= 30).length,
  top100: vals.filter((r) => r !== null && r <= 100).length,
  total: vals.length,
});

function rankingTimelines(projectId) {
  const sets = db.prepare("SELECT id, name, period, columns, created_at FROM datasets WHERE project_id = ? AND tab = 'keywords' AND kind = 'table' ORDER BY id").all(projectId);
  const points = new Map(); // label -> { order, buckets }
  const ai = new Map();
  const add = (map, key, order, label, value) => {
    if (!map.has(key) || map.get(key).order <= order) map.set(key, { order, label, ...value });
  };
  for (const d of sets) {
    const cols = parseJSON(d.columns, []);
    const rows = db.prepare('SELECT data FROM items WHERE dataset_id = ?').all(d.id).map((r) => parseJSON(r.data, []));
    if (!rows.length) continue;
    const engineCols = cols.map((c, i) => (AI_COL_RE.test(c) && /rank|position|mention|cited/i.test(c) ? i : -1)).filter((i) => i >= 0);
    const googleCols = cols.map((c, i) => (ACTUAL_RE.test(c) && !engineCols.includes(i) ? i : -1)).filter((i) => i >= 0);
    for (const c of googleCols) {
      const vals = rows.map((r) => rankNum(r[c]));
      if (!vals.some((v) => v !== null)) continue;
      const m = cols[c].match(/month\s*(\d+)/i);
      const key = m ? `m${m[1]}` : (/existing|baseline|start/i.test(cols[c]) ? 'm0' : `v:${d.period || d.created_at}`);
      const order = m ? Number(m[1]) : key === 'm0' ? 0 : 1000 + d.id;
      add(points, key, order, m ? `Month ${m[1]}` : key === 'm0' ? 'Start' : (d.period || 'Latest'), buckets(vals));
    }
    for (const c of engineCols) {
      const appear = rows.filter((r) => { const v = r[c]; return v !== null && v !== undefined && v !== '' && !/^(na|n\/a|no|-|–|>\s*\d+)$/i.test(String(v).trim()); }).length;
      const engine = (cols[c].match(AI_COL_RE) || [''])[0].replace(/^./, (x) => x.toUpperCase());
      const label = d.period || 'Latest';
      add(ai, `${engine}|${label}`, d.id, label, { engine, appear, total: rows.length });
    }
  }
  return {
    seo: [...points.values()].sort((a, b) => a.order - b.order),
    aeo: [...ai.values()].sort((a, b) => a.order - b.order),
  };
}

/* ---------- what the client dashboard needs ---------- */

function dashboard(projectId, { forAdmin = false } = {}) {
  const settings = getSettings(projectId);
  const series = {};
  for (const r of db.prepare('SELECT source, metric, month, value FROM metrics WHERE project_id = ? ORDER BY month').all(projectId)) {
    ((series[r.source] ||= {})[r.metric] ||= {})[r.month] = r.value;
  }
  // Tracked keywords with Google's own position (GSC) and, when switched on, SEMrush.
  const latestKw = db.prepare(`
    SELECT d.id, d.name, d.period, d.columns FROM datasets d WHERE d.project_id = ? AND d.tab = 'keywords' AND d.kind = 'table' ORDER BY d.id DESC LIMIT 1
  `).get(projectId);
  // Each keyword's ranking when we started (the sheet's existing/current
  // ranking column) and the latest month-end ranking we reported.
  let keywords = [];
  let report = null;
  const sheetRank = new Map();
  if (latestKw) {
    const cols = parseJSON(latestKw.columns, []);
    const pi = primaryColumn(cols, 'keywords');
    const google = cols.map((c, i) => (ACTUAL_RE.test(c) && !AI_COL_RE.test(c) ? i : -1)).filter((i) => i >= 0);
    const startCol = google.find((i) => !/month\s*\d/i.test(cols[i]));
    const monthCols = google.map((i) => ({ i, m: Number((cols[i].match(/month\s*(\d+)/i) || [])[1]) })).filter((x) => x.m).sort((a, b) => b.m - a.m);
    // Read-only month-by-month report for the Performance view: every
    // reported month with the projection for it, and the next projection.
    const volCol = cols.findIndex((c) => /search\s*vol|volume/i.test(c));
    const phaseCols = cols.map((c, i) => {
      const m = c.match(/phase\s*(\d+)[^\d]*month\s*(\d+)(?:\s*[-–]\s*(\d+))?/i);
      return m ? { i, phase: Number(m[1]), from: Number(m[2]), to: Number(m[3] || m[2]) } : null;
    }).filter(Boolean);
    const kwRowsRaw = db.prepare('SELECT data FROM items WHERE dataset_id = ? ORDER BY position').all(latestKw.id).map((r) => parseJSON(r.data, []));
    const reported = monthCols.filter((x) => kwRowsRaw.some((row) => rankNum(row[x.i]) !== null)).sort((a, b) => a.m - b.m);
    const phaseFor = (m) => phaseCols.find((ph) => m >= ph.from && m <= ph.to);
    const lastM = reported.length ? reported[reported.length - 1].m : 0;
    // The next phase that starts after the last reported month, so the
    // projection column looks ahead instead of repeating this month's target.
    const ahead = phaseCols.filter((ph) => ph.from > lastM).sort((a, b) => a.from - b.from)[0];
    const nextPhase = ahead || phaseFor(lastM + 1) || null;
    // Latest month of each AI engine that has any values.
    // "ChatGpt Ranking · Current Ranking - 28-09-2026" is the ranking when the
    // campaign started, not the latest: it only counts when no month exists.
    const aiCols = cols.map((c, i) => {
      const m = Number((c.match(/month\s*(\d+)/i) || [])[1]) || 0;
      const date = (c.match(/(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/) || []);
      const baseline = !m && /current|existing|start|baseline|before/i.test(c);
      return { i, engine: !AI_SKIP_RE.test(c) && AI_COL_RE.test(c) ? aiEngine(c) : null, m, baseline,
        date: date[0] && Number(date[2]) >= 1 && Number(date[2]) <= 12 ? `${Number(date[1])} ${monthLabel(`${date[3]}-${String(date[2]).padStart(2, '0')}`)}` : '' };
    }).filter((x) => x.engine && kwRowsRaw.some((row) => aiPlace(row[x.i]) !== null));
    const order = (x) => (x.m ? x.m : x.baseline ? -1 : 9999);
    const aiLatest = [];
    for (const x of aiCols.sort((a, b) => order(b) - order(a))) {
      if (!aiLatest.some((y) => y.engine === x.engine)) aiLatest.push(x);
    }
    const ENGINE_ORDER = ['Google AI Overview', 'Google AI Mode', 'ChatGPT', 'Gemini', 'Perplexity', 'Copilot'];
    aiLatest.sort((a, b) => ENGINE_ORDER.indexOf(a.engine) - ENGINE_ORDER.indexOf(b.engine));
    report = {
      ai: aiLatest.map((x) => ({ engine: x.engine, baseline: x.baseline, label: x.m ? `Month ${x.m}` : x.baseline ? `When we started${x.date ? ` (${x.date})` : ''}` : 'Latest' })),
      name: latestKw.name,
      period: latestKw.period,
      startLabel: startCol !== undefined ? cols[startCol] : null,
      months: reported.map((x) => ({ m: x.m, label: `Month ${x.m}` })),
      next: nextPhase ? { label: cols[nextPhase.i] } : null,
      rows: kwRowsRaw.filter((row) => String(row[pi] ?? '').trim()).map((row) => ({
        keyword: String(row[pi]).trim(),
        volume: volCol >= 0 ? row[volCol] ?? null : null,
        start: startCol !== undefined ? row[startCol] ?? null : null,
        months: reported.map((x) => ({ rank: row[x.i] ?? null, target: phaseFor(x.m) ? row[phaseFor(x.m).i] ?? null : null })),
        next: nextPhase ? row[nextPhase.i] ?? null : null,
        ai: aiLatest.map((x) => aiPlace(row[x.i])),
      })),
    };
    const seen = new Set();
    for (const row of kwRowsRaw) {
      const k = String(row[pi] ?? '').trim();
      const n = normalizeKey(k);
      if (!k || seen.has(n)) continue;
      seen.add(n);
      keywords.push(k);
      const rep = monthCols.find((x) => rankNum(row[x.i]) !== null);
      sheetRank.set(n, {
        start: startCol !== undefined ? rankNum(row[startCol]) : null,
        reported: rep ? rankNum(row[rep.i]) : null,
        reportedLabel: rep ? `Month ${rep.m}` : null,
      });
    }
  }
  const live = {};
  for (const r of db.prepare('SELECT source, keyword, position, url, volume, clicks, impressions, best, best_date, avg28, impr28, ai_pos, ai_shown, ai_detail, fetched_at FROM live_ranks WHERE project_id = ?').all(projectId)) {
    (live[r.source] ||= {})[r.keyword] = r;
  }
  // DataForSEO's live AI Overview check is fresher than the sheet's monthly
  // AI Overview column, so it takes that column's place.
  const dfs = live.dataforseo;
  if (report && dfs) {
    const checked = Object.values(dfs).map((r) => r.fetched_at).sort().pop();
    const label = `Checked ${new Date(`${checked.replace(' ', 'T')}Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })}`;
    const j = report.ai.findIndex((a) => a.engine === 'Google AI Overview');
    const place = (kw) => {
      const r = dfs[normalizeKey(kw)];
      if (!r) return null;
      const d = parseJSON(r.ai_detail, {});
      return { shown: Boolean(r.ai_shown), pos: r.ai_pos ?? null, live: true, present: d.present, cited: d.cited, named: d.named, sources: d.sources || [], snippet: d.snippet || '' };
    };
    if (j >= 0) {
      report.ai[j] = { engine: 'Google AI Overview', label, live: true };
      for (const row of report.rows) row.ai[j] = place(row.keyword) ?? row.ai[j];
    } else {
      report.ai.unshift({ engine: 'Google AI Overview', label, live: true });
      for (const row of report.rows) row.ai.unshift(place(row.keyword));
    }
  }
  // ChatGPT answers: for tracked keywords they take the place of the sheet's
  // ChatGPT column; for tracked prompts they get their own list.
  const gpt = live.chatgpt;
  const gptLabel = gpt ? `Checked ${new Date(`${Object.values(gpt).map((r) => r.fetched_at).sort().pop().replace(' ', 'T')}Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })}` : '';
  const gptPlace = (r) => {
    if (!r) return null;
    const d = parseJSON(r.ai_detail, {});
    return { live: true, mention: true, present: true, shown: Boolean(r.ai_shown), pos: r.position ?? null, named: d.named, cited: d.cited, citePos: d.citePos ?? null, brands: d.brands || [], sources: d.sources || [], snippet: d.snippet || '', prompt: d.prompt };
  };
  const gptMode = (settings.chatgpt && settings.chatgpt.source) === 'prompts' ? 'prompts' : 'keywords';
  if (report && gpt && gptMode === 'keywords') {
    const j = report.ai.findIndex((a) => a.engine === 'ChatGPT');
    const entry = { engine: 'ChatGPT', label: gptLabel, live: true, mention: true };
    if (j >= 0) {
      report.ai[j] = entry;
      for (const row of report.rows) row.ai[j] = gptPlace(gpt[normalizeKey(row.keyword)]) ?? row.ai[j];
    } else {
      const at = report.ai.findIndex((a) => a.engine !== 'Google AI Overview' && a.engine !== 'Google AI Mode');
      const k = at < 0 ? report.ai.length : at;
      report.ai.splice(k, 0, entry);
      for (const row of report.rows) row.ai.splice(k, 0, gptPlace(gpt[normalizeKey(row.keyword)]));
    }
  }
  const chatgptPrompts = gpt && gptMode === 'prompts'
    ? { label: gptLabel, rows: trackedPrompts(projectId).map((q) => ({ prompt: q, ...(gptPlace(gpt[normalizeKey(q)]) || { checked: false }) })) }
    : null;
  // Best position of the last 28 days per keyword: the best live check, and
  // Google's best day in Search Console (days with at least 3 searches).
  const liveBest = new Map(db.prepare("SELECT keyword, MIN(position) AS pos, MIN(day) AS first FROM rank_history WHERE project_id = ? AND position IS NOT NULL AND day >= date('now', '-28 days') GROUP BY keyword").all(projectId).map((r) => [r.keyword, r.pos]));
  const best28 = (n) => {
    const c = [];
    if (liveBest.has(n)) c.push({ pos: liveBest.get(n), source: 'live' });
    const g = live.gsc?.[n];
    if (g && g.best !== null && g.best !== undefined) c.push({ pos: g.best, source: 'gsc', date: g.best_date || null });
    const d = dfs?.[n];
    if (d && d.position !== null) c.push({ pos: d.position, source: 'live' });
    return c.sort((a, b) => a.pos - b.pos)[0] || null;
  };
  const kwRows = keywords.map((k) => {
    const n = normalizeKey(k);
    return { keyword: k, gsc: live.gsc?.[n] || null, semrush: live.semrush?.[n] || null, dfs: dfs?.[n] || null };
  });
  const showSemrush = Boolean(settings.semrush && settings.semrush.enabled && (forAdmin || settings.semrush.clientToggle));
  return {
    start: settings.start || null,
    country: gscCountry(settings),
    rankingReport: report,
    chatgptPrompts,
    sources: {
      gsc: Boolean(series.gsc), ga4: Boolean(series.ga4), manual: Boolean(series.manual),
      semrush: showSemrush && Boolean(live.semrush),
      dataforseo: Boolean(dfs),
    },
    lastSync: settings.lastSync || null,
    series,
    timelines: rankingTimelines(projectId),
    keywords: kwRows.map((r) => ({
      keyword: r.keyword,
      gscPosition: r.gsc ? r.gsc.position : null,
      gscImpressions: r.gsc ? r.gsc.impressions : null,
      gscAvg28: r.gsc ? r.gsc.avg28 : null,
      gscImpr28: r.gsc ? r.gsc.impr28 : null,
      liveAiCited: r.dfs ? Boolean(parseJSON(r.dfs.ai_detail, {}).cited || parseJSON(r.dfs.ai_detail, {}).named) : null,
      gscClicks: r.gsc ? r.gsc.clicks : null,
      gscBest: r.gsc ? r.gsc.best : null,
      start: sheetRank.get(normalizeKey(r.keyword))?.start ?? null,
      reported: sheetRank.get(normalizeKey(r.keyword))?.reported ?? null,
      reportedLabel: sheetRank.get(normalizeKey(r.keyword))?.reportedLabel ?? null,
      gscBestDate: r.gsc ? r.gsc.best_date || null : null,
      semrushPosition: showSemrush && r.semrush ? r.semrush.position : null,
      semrushUrl: showSemrush && r.semrush ? r.semrush.url : null,
      livePosition: r.dfs ? r.dfs.position : null,
      best28: best28(normalizeKey(r.keyword))?.pos ?? null,
      best28Source: best28(normalizeKey(r.keyword))?.source ?? null,
      liveUrl: r.dfs ? r.dfs.url || null : null,
    })),
    liveFetchedAt: {
      gsc: live.gsc ? Object.values(live.gsc)[0]?.fetched_at : null,
      semrush: showSemrush && live.semrush ? Object.values(live.semrush)[0]?.fetched_at : null,
      dataforseo: dfs ? Object.values(dfs).map((r) => r.fetched_at).sort().pop() : null,
    },
    chatgpt: forAdmin ? { ...(settings.chatgpt || {}), configured: dfsConfigured(), keywords: trackedKeywords(projectId).length, prompts: trackedPrompts(projectId).length, costPerCheck: GPT_COST } : undefined,
    dataforseo: forAdmin ? { ...(settings.dataforseo || {}), configured: dfsConfigured(), keywords: trackedKeywords(projectId).length, costPerCheck: (settings.dataforseo && settings.dataforseo.lastCount && settings.dataforseo.lastCost) ? settings.dataforseo.lastCost / settings.dataforseo.lastCount : DFS_COST, depth: DFS_DEPTH } : undefined,
  };
}

module.exports = {
  getSettings, saveSettings, serviceAccount, syncProject,
  setSecret, oauthClient, googleIdentity, googleAuthUrl, connectGoogle, disconnectGoogle, googleProperties,
  listSpreadsheets, downloadSpreadsheet, dfsConfigured, trackedKeywords, DFS_COST,
  dfsPost, bareDomain, squash, chatgptList, parseJSON,
  aiOverviewPlace, dfsResult, dfsTest, DFS_DEPTH,
  setDfsRetryMs: (ms) => { dfsRetryMs = ms; },
  chatgptPlace, chatgptTest, trackedPrompts, GPT_COST, startScheduler, importMetricSheets, dashboard,
  // exported for tests
  toMonth, monthLabel, gscMonthly, ga4Monthly, parseSemrush, rankingTimelines,
};

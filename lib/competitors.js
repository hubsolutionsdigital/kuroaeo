/* Competitive position: how the client compares with up to 19 competitors.
 *
 * Most of it costs nothing extra: the weekly (or daily) Google checks and
 * ChatGPT answers already return every website in Google's top 20, every
 * source in the AI Overview and every business ChatGPT names, and that is
 * stored with each check (live_ranks.serp). Competitors are read from it when
 * the page is shown, so adding or renaming a competitor needs no new check.
 *
 * Authority, links and Google footprint come from one weekly refresh for all
 * domains together (about US$0.08). A dated snapshot after every check feeds
 * the "overtook" lines and, later, the trend. */

const { db } = require('./db');
const { normalizeKey } = require('./excel');
const analytics = require('./analytics');

const { bareDomain, squash, parseJSON } = analytics;

db.exec(`
  CREATE TABLE IF NOT EXISTS comp_history (
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    day TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (project_id, day)
  );
`);

const MAX_COMPETITORS = 19; // 20 businesses with the client
const GOOGLE_DEPTH = 20;
const API = 'https://api.dataforseo.com/v3';

/* ---------- who is who ---------- */

const LEGAL = /[,.]?\s*\b(llc|llp|pte\.?|ltd\.?|limited|inc\.?|sdn\.?\s*bhd\.?|co\.?)(\s+(llc|llp|pte\.?|ltd\.?|limited|inc\.?))*\s*$/i;
const cleanName = (s) => String(s || '').replace(LEGAL, '').replace(/\s+/g, ' ').trim();
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function cleanList(list) {
  const out = [];
  const seen = new Set();
  for (const c of Array.isArray(list) ? list : []) {
    const domain = bareDomain(c && c.domain);
    const name = String((c && c.name) || '').trim().slice(0, 120) || domain;
    if (!name || !domain || seen.has(domain)) continue;
    seen.add(domain);
    const aliases = (Array.isArray(c.aliases) ? c.aliases : String(c.aliases || '').split(','))
      .map((a) => String(a).trim().slice(0, 120)).filter(Boolean).slice(0, 6);
    out.push({
      name, domain, aliases,
      social: String(c.social || '').trim().slice(0, 500),
      gbp: String(c.gbp || '').trim().slice(0, 500),
      priority: Boolean(c.priority),
    });
    if (out.length >= MAX_COMPETITORS) break;
  }
  return out;
}

function brandsOf(projectId) {
  const settings = analytics.getSettings(projectId);
  const p = db.prepare('SELECT name, client_name, website FROM projects WHERE id = ?').get(projectId) || {};
  const site = settings.dataforseo || {};
  const you = {
    key: bareDomain(site.domain || p.website) || 'you',
    domain: bareDomain(site.domain || p.website),
    name: site.brand || p.client_name || p.name || 'You',
    aliases: [],
    you: true,
  };
  const list = cleanList((settings.competition || {}).list).filter((c) => c.domain !== you.domain);
  return [you, ...list.map((c) => ({ ...c, key: c.domain, you: false }))];
}

// Does a website or a name belong to this brand? Names are matched as whole
// words, also without "Pte Ltd", "LLC"…, and only when long enough to be safe.
function matcher(b) {
  const want = bareDomain(b.domain);
  const all = [...new Set([b.name, ...(b.aliases || [])].map(cleanName))];
  const names = all.filter((n) => n.length > 3);
  // Short capital-letter names such as "SGH" or "NUH" are matched only in capitals.
  const acronyms = all.filter((n) => n.length >= 2 && n.length <= 3 && /^[A-Z0-9&]+$/.test(n));
  const bound = (n, flags) => new RegExp(`(^|[^\\p{L}\\p{N}])${esc(n).replace(/ /g, '\\s+')}($|[^\\p{L}\\p{N}])`, flags);
  const res = [...names.map((n) => bound(n, 'iu')), ...acronyms.map((n) => bound(n, 'u'))];
  const sq = names.map(squash).filter((n) => n.length > 5);
  const dom = (d) => Boolean(want && d && (d === want || d.endsWith(`.${want}`)));
  const name = (t) => Boolean(t) && (res.some((re) => re.test(t)) || sq.some((n) => squash(t) === n));
  return { dom, name, inText: (text) => Boolean(text) && (res.some((re) => re.test(text)) || (want && text.toLowerCase().includes(want))) };
}

/* ---------- reading the stored checks ---------- */

function storedChecks(projectId) {
  const rows = db.prepare("SELECT source, keyword, serp, fetched_at FROM live_ranks WHERE project_id = ? AND source IN ('dataforseo', 'chatgpt') AND serp != ''").all(projectId);
  const google = new Map();
  const chatgpt = new Map();
  for (const r of rows) {
    const s = parseJSON(r.serp, null);
    if (!s) continue;
    if (r.source === 'dataforseo') google.set(r.keyword, { ...s, at: r.fetched_at });
    else chatgpt.set(r.keyword, { ...s, at: r.fetched_at });
  }
  return { google, chatgpt };
}

// Where one brand is for one Google check.
function googlePlace(m, s) {
  const hit = (s.organic || []).find((o) => m.dom(o.d));
  let aio = null;
  if (s.aio) {
    const i = (s.aio.src || []).findIndex((x) => m.dom(x.d) || m.name(x.l));
    const named = m.inText(s.aio.text || '');
    aio = { cited: i >= 0, pos: i >= 0 ? i + 1 : null, named, in: i >= 0 || named };
  }
  return { pos: hit ? hit.r : null, url: hit ? hit.u : '', aio };
}

// Where one brand is in one ChatGPT answer.
function chatgptPlace(m, s) {
  const i = (s.brands || []).findIndex((b) => m.name(b.t) || (b.d || []).some(m.dom));
  const cited = (s.src || []).some(m.dom);
  const named = i >= 0 || m.inText(s.text || '');
  return { pos: i >= 0 ? i + 1 : null, named, cited, in: named || cited };
}

/* ---------- the report ---------- */

const log = (v) => Math.log1p(Math.max(0, v || 0));
// Share of each part in the overall score. A part nobody has data for yet is
// left out and the rest count proportionally more.
const WEIGHTS = [
  ['ai', 25, 'AI answers', (b) => b.ai.total],
  ['sov', 20, 'Share of voice', (b) => b.sov],
  ['google', 20, 'Google rankings', (b) => b.google.visibility],
  ['authority', 15, 'Authority', (b) => b.authority.rank],
  ['links', 10, 'Referring domains', (b) => (b.authority.referringDomains == null ? null : log(b.authority.referringDomains))],
  ['content', 10, 'Google footprint', (b) => (b.authority.keywords == null ? null : log(b.authority.keywords))],
];

function report(projectId, { at } = {}) {
  const brands = brandsOf(projectId);
  const settings = analytics.getSettings(projectId);
  const comp = settings.competition || {};
  const { google, chatgpt } = storedChecks(projectId);
  const tracked = analytics.trackedKeywords(projectId);
  const labelOf = new Map(tracked.map((k) => [normalizeKey(k), k]));
  // In the order of the client's keyword sheet.
  const sheetOrder = new Map(tracked.map((k, i) => [normalizeKey(k), i]));
  const gKeys = [...google.keys()].filter((k) => !tracked.length || labelOf.has(k)).sort((x, y) => (sheetOrder.get(x) ?? 1e9) - (sheetOrder.get(y) ?? 1e9));
  const cKeys = [...chatgpt.keys()];
  const matchers = brands.map(matcher);
  const auth = comp.authority || {};

  const perBrand = brands.map((b, bi) => {
    const m = matchers[bi];
    const g = gKeys.map((k) => googlePlace(m, google.get(k)));
    const c = cKeys.map((k) => chatgptPlace(m, chatgpt.get(k)));
    const ranked = g.filter((x) => x.pos !== null);
    const aioShown = gKeys.filter((k) => google.get(k).aio).length;
    const aioIn = g.filter((x) => x.aio && x.aio.in).length;
    const gptIn = c.filter((x) => x.in).length;
    const slots = gKeys.length + aioShown + cKeys.length;
    const appearances = g.filter((x) => x.pos !== null && x.pos <= 10).length + aioIn + gptIn;
    const a = auth[b.domain] || {};
    return {
      key: b.key, name: b.name, domain: b.domain, you: b.you, priority: Boolean(b.priority),
      social: b.social || '', gbp: b.gbp || '',
      google: {
        checked: gKeys.length,
        top3: ranked.filter((x) => x.pos <= 3).length,
        top10: ranked.filter((x) => x.pos <= 10).length,
        ranked: ranked.length,
        avgPos: ranked.length ? Math.round((ranked.reduce((s, x) => s + x.pos, 0) / ranked.length) * 10) / 10 : null,
        // 1 point for #1, falling to 0.05 for #20: a single number for "how visible in Google".
        visibility: Math.round(ranked.reduce((s, x) => s + (GOOGLE_DEPTH + 1 - x.pos) / GOOGLE_DEPTH, 0) * 100) / 100,
      },
      ai: {
        aio: aioIn, aioShown,
        chatgpt: gptIn, chatgptFirst: c.filter((x) => x.pos === 1).length, chatgptChecked: cKeys.length,
        total: aioIn + gptIn,
      },
      sov: slots ? Math.round((appearances / slots) * 1000) / 10 : null,
      authority: {
        rank: a.rank ?? null, referringDomains: a.referringDomains ?? null, backlinks: a.backlinks ?? null,
        keywords: a.keywords ?? null, traffic: a.traffic ?? null,
      },
      _g: g, _c: c,
    };
  });

  // Overall score: each part as a share of the best brand's, weighted.
  const used = WEIGHTS.filter(([, , , f]) => {
    const vals = perBrand.map(f).filter((v) => v !== null && v !== undefined);
    return vals.length && Math.max(...vals) > 0;
  });
  const wsum = used.reduce((s, [, w]) => s + w, 0);
  for (const b of perBrand) {
    b.parts = {};
    let total = 0;
    for (const [k, w, , f] of used) {
      const max = Math.max(...perBrand.map((x) => f(x) ?? 0));
      const share = max > 0 ? (f(b) ?? 0) / max : 0;
      b.parts[k] = Math.round(share * 100);
      total += w * share;
    }
    b._exact = wsum ? (total / wsum) * 100 : null;
    b.score = b._exact === null ? null : Math.round(b._exact);
  }
  // Every business gets its own place: the exact (unrounded) score first,
  // then AI answers, share of voice, authority and Google footprint break a tie.
  const tie = (b) => [b._exact ?? -1, b.ai.total, b.sov ?? -1, b.authority.rank ?? -1, b.authority.keywords ?? -1];
  const order = [...perBrand].sort((x, y) => {
    const a = tie(x);
    const c = tie(y);
    for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - c[i]) > 1e-9) return c[i] - a[i];
    return x.name.localeCompare(y.name);
  });
  order.forEach((b, i) => { b.rank = b.score === null ? null : i + 1; });

  // Keyword by keyword: each brand's Google position and AI presence.
  const keywords = gKeys.map((k, i) => ({
    key: k,
    keyword: labelOf.get(k) || google.get(k).keyword || k,
    aioShown: Boolean(google.get(k).aio),
    brands: perBrand.map((b) => ({ pos: b._g[i].pos, aio: b._g[i].aio ? b._g[i].aio.in : null, url: b._g[i].url })),
  }));
  const questions = cKeys.map((k, i) => ({
    key: k,
    prompt: chatgpt.get(k).prompt || labelOf.get(k) || k,
    brands: perBrand.map((b) => ({ pos: b._c[i].pos, named: b._c[i].named, cited: b._c[i].cited })),
  }));
  // Keywords asked of ChatGPT are shown on the keyword row as well.
  for (const row of keywords) {
    const q = questions.find((x) => x.key === row.key);
    row.chatgpt = q ? q.brands.map((x) => x.named || x.cited) : null;
  }

  const times = [...google.values(), ...chatgpt.values()].map((x) => x.at).filter(Boolean).sort();
  const out = {
    ready: brands.length > 1 && (gKeys.length > 0 || cKeys.length > 0),
    competitors: brands.length - 1,
    weights: used.map(([k, w, label]) => ({ key: k, weight: Math.round((w / wsum) * 100), label })),
    brands: perBrand.map(({ _g, _c, _exact, ...b }) => b),
    order: order.map((b) => b.key),
    keywords,
    questions: questions.filter((q) => !keywords.some((k) => k.key === q.key)),
    updated: {
      checks: times.length ? times[times.length - 1] : null,
      authority: comp.lastRun || null,
    },
  };
  out.previous = previousWeek(projectId, out, at);
  out.wins = wins(projectId, out, at);
  return out;
}

// Each business's position two weeks ago, from the dated snapshots: the
// latest one at least 14 days old, or the oldest earlier one while the
// comparison is newer than that. move > 0 means it moved up.
const COMPARE_DAYS = 14;
function previousWeek(projectId, rep, at) {
  if (!rep.ready) return null;
  const today = (at || new Date().toISOString()).slice(0, 10);
  const weekAgo = new Date(Date.parse(`${today}T00:00:00Z`) - COMPARE_DAYS * 86400000).toISOString().slice(0, 10);
  const ref = db.prepare('SELECT day, data FROM comp_history WHERE project_id = ? AND day <= ? ORDER BY day DESC LIMIT 1').get(projectId, weekAgo)
    || db.prepare('SELECT day, data FROM comp_history WHERE project_id = ? AND day < ? ORDER BY day ASC LIMIT 1').get(projectId, today);
  if (!ref) return null;
  const old = parseJSON(ref.data, {});
  const list = (old.brands || []).filter((b) => b && b.key);
  if (!list.length) return null;
  const days = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${ref.day}T00:00:00Z`)) / 86400000);
  const label = days === 1 ? 'yesterday' : days >= 13 && days <= 16 ? '2 weeks ago' : days <= 12 ? `${days} days ago` : `on ${shortDate(ref.day)}`;
  const byKey = new Map(list.map((b) => [b.key, b]));
  for (const b of rep.brands) {
    const o = byKey.get(b.key);
    b.prev = o ? { rank: o.rank ?? null, score: o.score ?? null } : null;
    b.move = o && o.rank && b.rank ? o.rank - b.rank : null;
  }
  return { day: ref.day, days, label, total: list.length };
}

/* ---------- the wins card ---------- */

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const shortDate = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

function wins(projectId, rep, at) {
  const you = rep.brands.find((b) => b.you);
  const others = rep.brands.filter((b) => !b.you);
  if (!you || !others.length) return [];
  const lines = [];
  const n = others.length;
  if (you.rank !== null) {
    lines.push(you.rank === 1
      ? `Leading all ${plural(n, 'competitor', 'competitors')} on overall competitive score.`
      : `#${you.rank} of ${rep.brands.length} on overall competitive score.`);
  }
  const aheadOn = (f) => others.filter((o) => f(you) > f(o)).length;
  const aiAhead = aheadOn((b) => b.ai.total);
  if (you.ai.total > 0 && aiAhead > 0) lines.push(`Ahead of ${aiAhead} of ${n} competitors on AI answers: named or cited in ${plural(you.ai.total, 'answer', 'answers')}.`);
  const gAhead = aheadOn((b) => b.google.visibility);
  if (you.google.visibility > 0 && gAhead > 0) lines.push(`Ahead of ${gAhead} of ${n} competitors in Google for your keywords, with ${plural(you.google.top10, 'keyword', 'keywords')} on page 1.`);
  if (you.ai.chatgptFirst > 0) lines.push(`Named first by ChatGPT for ${you.ai.chatgptFirst} of ${you.ai.chatgptChecked} questions.`);
  const youIdx = rep.brands.indexOf(you);
  const only = rep.keywords.filter((k) => (k.brands[youIdx].aio || (k.chatgpt && k.chatgpt[youIdx]))
    && !k.brands.some((x, i) => i !== youIdx && (x.aio || (k.chatgpt && k.chatgpt[i])))).length
    + rep.questions.filter((q) => q.brands[youIdx].named && !q.brands.some((x, i) => i !== youIdx && x.named)).length;
  if (only > 0) lines.push(`The only business in the AI answer for ${plural(only, 'search', 'searches')}, with no competitor named.`);

  // Overtakes since an earlier snapshot (about a month back, or the oldest).
  const today = (at || new Date().toISOString()).slice(0, 10);
  const monthAgo = new Date(Date.parse(`${today}T00:00:00Z`) - 25 * 86400000).toISOString().slice(0, 10);
  const ref = db.prepare('SELECT day, data FROM comp_history WHERE project_id = ? AND day <= ? ORDER BY day DESC LIMIT 1').get(projectId, monthAgo)
    || db.prepare('SELECT day, data FROM comp_history WHERE project_id = ? AND day < ? ORDER BY day ASC LIMIT 1').get(projectId, today);
  if (ref) {
    const old = parseJSON(ref.data, {});
    let best = null;
    for (const o of others) {
      const oi = rep.brands.indexOf(o);
      let count = 0;
      for (const k of rep.keywords) {
        const now = k.brands[youIdx].pos;
        const was = old.kw && old.kw[k.key];
        if (now === null || !was) continue;
        const themNow = k.brands[oi].pos ?? GOOGLE_DEPTH + 1;
        const youWas = was[you.key] ?? GOOGLE_DEPTH + 1;
        const themWas = was[o.key] ?? GOOGLE_DEPTH + 1;
        if (now < themNow && youWas >= themWas) count++;
      }
      if (count && (!best || count > best.count)) best = { name: o.name, count };
    }
    if (best) lines.push(`Overtook ${best.name} in Google on ${plural(best.count, 'keyword', 'keywords')} since ${shortDate(ref.day)}.`);
    const oldRank = (old.brands || []).find((b) => b.key === you.key);
    if (oldRank && oldRank.rank && you.rank && you.rank < oldRank.rank) lines.push(`Up from #${oldRank.rank} to #${you.rank} overall since ${shortDate(ref.day)}.`);
  }
  return lines.slice(0, 5);
}

/* ---------- snapshots ---------- */

function snapshot(projectId, at) {
  const rep = report(projectId, { at });
  if (!rep.ready) return null;
  const kw = {};
  for (const k of rep.keywords) {
    kw[k.key] = {};
    rep.brands.forEach((b, i) => { if (k.brands[i].pos !== null) kw[k.key][b.key] = k.brands[i].pos; });
  }
  const data = {
    brands: rep.brands.map((b) => ({ key: b.key, name: b.name, you: b.you, score: b.score, rank: b.rank, ai: b.ai.total, sov: b.sov, top10: b.google.top10, visibility: b.google.visibility })),
    kw,
  };
  const day = (at || new Date().toISOString()).slice(0, 10);
  db.prepare('INSERT INTO comp_history (project_id, day, data) VALUES (?, ?, ?) ON CONFLICT (project_id, day) DO UPDATE SET data = excluded.data').run(projectId, day, JSON.stringify(data));
  return data;
}

/* ---------- authority, links and Google footprint (weekly) ---------- */

function due(projectId) {
  const s = analytics.getSettings(projectId);
  const comp = s.competition || {};
  if (!cleanList(comp.list).length || !analytics.dfsConfigured()) return false;
  if (!((s.dataforseo && s.dataforseo.enabled) || (s.chatgpt && s.chatgpt.enabled))) return false;
  const last = Math.max(Date.parse(comp.lastRun || 0) || 0, Date.parse(comp.lastAttempt || 0) || 0);
  const gap = comp.lastError ? 20 * 3600 * 1000 : 6.5 * 24 * 3600 * 1000;
  return Date.now() - last > gap;
}

async function syncAuthority(projectId, fetchImpl = fetch) {
  if (!analytics.dfsConfigured()) throw new Error('DataForSEO is not set up (DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD).');
  const brands = brandsOf(projectId);
  const targets = brands.map((b) => b.domain).filter(Boolean);
  if (targets.length < 2) throw new Error('Add at least one competitor first.');
  const settings = analytics.getSettings(projectId);
  const location = (settings.dataforseo && settings.dataforseo.location) || 'Singapore';
  const data = {};
  const put = (target, fields) => {
    const d = bareDomain(target);
    const key = targets.find((t) => t === d || d.endsWith(`.${t}`) || t.endsWith(`.${d}`));
    if (key) data[key] = { ...(data[key] || {}), ...fields };
  };
  const errors = [];
  let cost = 0;
  const call = async (path, body, read) => {
    try {
      const task = await analytics.dfsPost(`${API}${path}`, body, fetchImpl);
      cost += Number(task.cost) || 0;
      for (const it of (((task.result || [])[0] || {}).items) || []) read(it);
    } catch (err) {
      if (err.fatal && !/\b40204\b/.test(err.message)) throw err;
      errors.push(/\b(40204|40201)\b/.test(err.message) && path.startsWith('/backlinks')
        ? 'Authority and links need the Backlinks API switched on in your DataForSEO account (app.dataforseo.com → Backlinks API).'
        : err.message);
    }
  };
  await call('/backlinks/bulk_ranks/live', { targets, rank_scale: 'one_hundred' }, (it) => put(it.target, { rank: it.rank ?? null }));
  await call('/backlinks/bulk_referring_domains/live', { targets }, (it) => put(it.target, { referringDomains: it.referring_main_domains ?? it.referring_domains ?? null }));
  await call('/backlinks/bulk_backlinks/live', { targets }, (it) => put(it.target, { backlinks: it.backlinks ?? null }));
  await call('/dataforseo_labs/google/bulk_traffic_estimation/live', { targets, location_name: location, language_code: 'en', item_types: ['organic'] },
    (it) => { const o = (it.metrics && it.metrics.organic) || {}; put(it.target, { keywords: o.count ?? null, traffic: o.etv != null ? Math.round(o.etv) : null }); });

  const fresh = analytics.getSettings(projectId);
  const comp = fresh.competition || {};
  const now = new Date().toISOString();
  const got = Object.keys(data).length;
  fresh.competition = {
    ...comp,
    authority: { ...(comp.authority || {}), ...Object.fromEntries(Object.entries(data).map(([k, v]) => [k, { ...((comp.authority || {})[k] || {}), ...v, at: now }])) },
    lastAttempt: now,
    lastRun: got ? now : comp.lastRun || null,
    lastCost: Math.round(cost * 10000) / 10000,
    lastError: errors.length ? [...new Set(errors)].join(' ') : null,
  };
  analytics.saveSettings(projectId, fresh);
  if (!got && errors.length) throw new Error([...new Set(errors)].join(' '));
  if (errors.length) throw new Error(`Partly updated: ${[...new Set(errors)].join(' ')}`);
  return got;
}

/* ---------- suggestions for the admin, from checks already made (free) ---------- */

const NOT_COMPETITORS = /(^|\.)(wikipedia\.org|facebook\.com|instagram\.com|youtube\.com|linkedin\.com|reddit\.com|tiktok\.com|x\.com|twitter\.com|quora\.com|google\.[a-z.]+|yelp\.com|tripadvisor\.[a-z.]+|gov\.sg|edu\.sg|medium\.com|pinterest\.com|amazon\.[a-z.]+|lazada\.[a-z.]+|shopee\.[a-z.]+)$/;

function suggestions(projectId) {
  const brands = brandsOf(projectId);
  const taken = new Set(brands.map((b) => b.domain));
  const you = matcher(brands[0]);
  const { google, chatgpt } = storedChecks(projectId);
  const sites = new Map();
  const bump = (d, field) => {
    if (!d || taken.has(d) || NOT_COMPETITORS.test(d) || you.dom(d)) return;
    const s = sites.get(d) || { domain: d, top10: 0, aio: 0, chatgpt: 0, name: '' };
    s[field]++;
    sites.set(d, s);
  };
  for (const s of google.values()) {
    const seen = new Set();
    for (const o of s.organic || []) if (o.r <= 10 && !seen.has(o.d)) { seen.add(o.d); bump(o.d, 'top10'); }
    for (const x of (s.aio && s.aio.src) || []) bump(x.d, 'aio');
  }
  for (const s of chatgpt.values()) {
    for (const b of s.brands || []) {
      const d = (b.d || []).map(bareDomain).find(Boolean);
      if (d) { bump(d, 'chatgpt'); const e = sites.get(d); if (e && !e.name) e.name = cleanName(b.t); }
    }
  }
  return [...sites.values()]
    .map((s) => ({ ...s, score: s.top10 * 2 + s.aio * 2 + s.chatgpt * 3 }))
    // A business ChatGPT names is far more likely a competitor than a
    // directory or news site that only ranks in Google.
    .sort((a, b) => (b.chatgpt > 0) - (a.chatgpt > 0) || b.score - a.score)
    .slice(0, 12);
}

function saveList(projectId, list) {
  const s = analytics.getSettings(projectId);
  const cleaned = cleanList(list);
  const site = bareDomain((s.dataforseo || {}).domain);
  s.competition = { ...(s.competition || {}), list: cleaned.filter((c) => c.domain !== site) };
  analytics.saveSettings(projectId, s);
  return s.competition.list;
}

// Checks made since full results were kept (older ones hold only the client's place).
const hasFullChecks = (projectId) => Boolean(db.prepare("SELECT 1 FROM live_ranks WHERE project_id = ? AND source IN ('dataforseo', 'chatgpt') AND serp != '' LIMIT 1").get(projectId));

// 'ready': competitors saved and checked, so the client lands on the comparison.
// 'saved': competitors saved, waiting for the first check: the tab is shown
// with a short "on its way" note, and the client still lands on Home.
function hasData(projectId) {
  const s = analytics.getSettings(projectId);
  if (!cleanList((s.competition || {}).list).length) return false;
  return hasFullChecks(projectId) ? 'ready' : 'saved';
}

module.exports = { report, snapshot, syncAuthority, suggestions, saveList, hasData, hasFullChecks, due, cleanList, MAX_COMPETITORS };

/* Competitive position: the client's first screen once competitors are set
 * up. A summary layer: every number links through to Performance. */

let compData = null;
async function loadCompetition(force) {
  if (compData && !force) return compData;
  compData = await api('GET', `/api/c/${encodeURIComponent(token)}/competition`);
  return compData;
}

const fmtNum = (v) => (v === null || v === undefined ? '–' : compact(v));
const shortDay = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const when = (s) => (s ? timeAgo(String(s).replace('T', ' ').slice(0, 19)) : '');

function brandLabel(b, { short } = {}) {
  return h('span', { class: 'brand-name' },
    b.you ? h('span', { class: 'you-tag' }, 'You') : null,
    h('span', null, b.name),
    !short && b.priority && !b.you ? h('span', { class: 'chip warn', title: 'One of your main competitors' }, 'Main competitor') : null);
}

// Movement since about a week ago: ▲ up, ▼ down, or no change.
function moveBadge(b, prev, { long } = {}) {
  if (!prev || !b.prev || !b.prev.rank || !b.rank) return null;
  const n = b.move;
  const was = `#${b.prev.rank}${prev.total !== undefined ? ` of ${prev.total}` : ''} ${prev.label}`;
  if (!n) return h('span', { class: 'move same', title: `Same as ${prev.label}` }, long ? `No change from ${prev.label} (#${b.prev.rank})` : '=');
  const up = n > 0;
  const k = Math.abs(n);
  return h('span', { class: `move ${up ? 'up' : 'down'}`, title: `Was ${was}` },
    long ? `${up ? '▲ Up' : '▼ Down'} ${k} ${k === 1 ? 'place' : 'places'} from ${was}` : `${up ? '▲' : '▼'}${k}`);
}

function renderCompete(root) {
  root.replaceChildren(h('div', { class: 'spinner' }));
  loadCompetition().then((d) => drawCompete(root, d), (err) => root.replaceChildren(h('div', { class: 'card empty' }, err.message)));
}

function drawCompete(root, d) {
  if (!d.ready) {
    root.replaceChildren(h('div', { class: 'card empty' },
      h('div', { class: 'big' }, '🏆'), h('strong', null, 'Your competitor comparison is on its way'),
      h('div', { class: 'muted', style: { margin: '6px auto 0', maxWidth: '520px' } },
        `${S.agency} is setting up the competitors to compare you with. Once the first checks are done, you will see how you compare in Google and in AI answers.`)));
    return;
  }
  const byKey = new Map(d.brands.map((b) => [b.key, b]));
  const ordered = d.order.map((k) => byKey.get(k));
  const you = d.brands.find((b) => b.you);
  const n = d.brands.length;
  const goPerf = () => setView('performance');

  const head = h('div', { style: { marginBottom: '14px' } },
    h('h2', { style: { margin: 0, fontSize: '22px' } }, 'How you compare with your competitors'),
    h('div', { class: 'muted small', style: { marginTop: '4px' } },
      `Your website against ${d.competitors} ${d.competitors === 1 ? 'competitor' : 'competitors'} in Google, Google’s AI Overview and ChatGPT, for the keywords and questions we track for you`,
      d.updated.checks ? ` · checked ${when(d.updated.checks)}` : '', '.'));

  // Headline: rank and score, beside the wins.
  const rankTile = h('div', { class: 'card card-pad rank-hero' },
    h('div', { class: 'muted small' }, 'Your position'),
    h('div', { class: 'rank-big' }, you.rank ? `#${you.rank}` : '–', h('span', null, ` of ${n}`)),
    d.previous ? h('div', null, moveBadge(you, d.previous, { long: true })) : null,
    h('div', { class: 'muted small', style: { marginTop: '8px' } }, 'Overall competitive score'),
    h('div', { class: 'rank-score' }, you.score ?? '–', h('span', null, ' / 100')),
    d.previous && you.prev && you.prev.score !== null && you.score !== null && you.prev.score !== you.score
      ? h('div', { class: 'muted small' }, `${you.score > you.prev.score ? '▲' : '▼'} ${Math.abs(you.score - you.prev.score)} from ${you.prev.score} ${d.previous.label}`) : null);
  const winsCard = h('div', { class: 'card summary wins' },
    h('div', { class: 'summary-label' }, 'Highlights'),
    d.wins.length ? h('ul', null, d.wins.map((w) => h('li', null, w))) : h('p', null, 'The first comparison is ready. Highlights appear here as results come in.'));

  // Scoreboard.
  const board = h('div', { class: 'card card-pad' },
    h('h3', { style: { margin: '0 0 10px' } }, 'Overall competitive score'),
    h('div', { class: 'scoreboard' }, ordered.map((b) => h('div', { class: `score-row${b.you ? ' you' : ''}` },
      h('div', { class: 'score-rank' }, b.rank ? `#${b.rank}` : ''),
      h('div', { class: 'score-name' }, brandLabel(b)),
      h('div', { class: 'score-bar', role: 'img', 'aria-label': `${b.name}: ${b.score} out of 100` }, h('span', { style: { width: `${Math.max(2, b.score || 0)}%` } })),
      h('div', { class: 'score-val' }, b.score ?? '–'),
      h('div', { class: 'score-move' }, moveBadge(b, d.previous))))),
    d.previous ? h('div', { class: 'muted small', style: { marginTop: '8px' } },
      `▲ moved up and ▼ moved down since ${d.previous.label === 'last week' ? `last week (${shortDay(d.previous.day)})` : d.previous.label}; = no change.`) : null,
    h('div', { class: 'muted small', style: { marginTop: '10px' } },
      'Each part compares every business with the strongest in that part, then the parts are combined: ',
      d.weights.map((w) => `${w.label} ${w.weight}%`).join(' · '), '.'));

  // Head to head.
  const best = (f, low) => {
    const vals = d.brands.map(f).filter((v) => v !== null && v !== undefined);
    if (!vals.length) return null;
    return low ? Math.min(...vals) : Math.max(...vals);
  };
  const cols = [
    { label: 'AI answers', sub: 'AI Overview + ChatGPT', f: (b) => b.ai.total, cell: (b) => [h('strong', null, String(b.ai.total)), h('div', { class: 'muted small' }, `${b.ai.aio} AI Overview · ${b.ai.chatgpt} ChatGPT`)], click: goPerf },
    { label: 'Share of voice', sub: 'Of all places to appear', f: (b) => b.sov, cell: (b) => (b.sov === null ? '–' : `${b.sov}%`) },
    { label: 'Google page 1', sub: `Of ${you.google.checked} keywords`, f: (b) => b.google.top10, cell: (b) => [h('strong', null, String(b.google.top10)), h('div', { class: 'muted small' }, `${b.google.top3} in the top 3`)], click: goPerf },
    { label: 'Avg. Google position', sub: 'Where in the top 20', f: (b) => b.google.avgPos, low: true, cell: (b) => (b.google.avgPos === null ? h('span', { class: 'muted' }, 'Not in top 20') : [String(b.google.avgPos), h('div', { class: 'muted small' }, `on ${b.google.ranked} ${b.google.ranked === 1 ? 'keyword' : 'keywords'}`)]), click: goPerf },
    { label: 'Authority', sub: '0–100, from links', f: (b) => b.authority.rank, cell: (b) => fmtNum(b.authority.rank) },
    { label: 'Referring domains', sub: 'Websites linking in', f: (b) => b.authority.referringDomains, cell: (b) => fmtNum(b.authority.referringDomains) },
    { label: 'Google footprint', sub: 'Keywords ranking', f: (b) => b.authority.keywords, cell: (b) => fmtNum(b.authority.keywords) },
  ].filter((c) => d.brands.some((b) => c.f(b) !== null && c.f(b) !== undefined));
  for (const c of cols) c.best = best(c.f, c.low);
  const table = h('div', { class: 'card card-pad' },
    h('h3', { style: { margin: '0 0 4px' } }, 'Head to head'),
    h('div', { class: 'muted small', style: { marginBottom: '10px' } }, 'The best in each column is highlighted. Click a number to see the detail in Performance.'),
    h('div', { class: 'table-wrap' }, h('table', { class: 'data h2h' },
      h('thead', null, h('tr', null, h('th', null, 'Business'), h('th', null, 'Position', h('div', { class: 'th-sub' }, d.previous ? `This week vs ${d.previous.label}` : 'This week')), h('th', null, 'Score'), cols.map((c) => h('th', null, c.label, h('div', { class: 'th-sub' }, c.sub))))),
      h('tbody', null, ordered.map((b) => h('tr', { class: b.you ? 'you' : null },
        h('td', { class: 'primary' }, brandLabel(b), h('div', { class: 'muted small' }, b.domain)),
        h('td', { class: 'nowrap' }, h('strong', null, b.rank ? `#${b.rank}` : '–'), ' ', moveBadge(b, d.previous),
          d.previous && b.prev && b.prev.rank ? h('div', { class: 'muted small' }, `was #${b.prev.rank}`) : d.previous ? h('div', { class: 'muted small' }, 'new') : null),
        h('td', null, h('strong', null, b.score ?? '–')),
        cols.map((c) => {
          const v = c.f(b);
          const top = v !== null && v !== undefined && v === c.best && (c.low || v > 0);
          return h('td', { class: `${top ? 'best' : ''}${c.click ? ' clickable' : ''}`, onclick: c.click || null, title: top ? 'Best of all' : null }, c.cell(b));
        })))))));

  // Keyword by keyword.
  const brandsInTable = ordered;
  const idx = brandsInTable.map((b) => d.brands.indexOf(b));
  const kwCard = d.keywords.length ? h('div', { class: 'card card-pad' },
    h('h3', { style: { margin: '0 0 4px' } }, 'Keyword by keyword'),
    h('div', { class: 'muted small', style: { marginBottom: '10px' } },
      'Position in Google’s normal results (top 20). ✨ named or cited in Google’s AI Overview · 💬 named or cited by ChatGPT. The best position for each keyword is highlighted.'),
    h('div', { class: 'table-wrap', style: { maxHeight: '480px' } }, h('table', { class: 'data h2h kw' },
      h('thead', null, h('tr', null, h('th', null, 'Keyword'), brandsInTable.map((b) => h('th', { class: b.you ? 'you' : null }, brandLabel(b, { short: true }))))),
      h('tbody', null, d.keywords.map((k) => {
        const positions = idx.map((i) => k.brands[i].pos).filter((p) => p !== null);
        const top = positions.length ? Math.min(...positions) : null;
        return h('tr', { class: 'clickable', onclick: goPerf },
          h('td', { class: 'primary' }, k.keyword),
          idx.map((i, j) => {
            const x = k.brands[i];
            return h('td', { class: `nowrap${brandsInTable[j].you ? ' you' : ''}${x.pos !== null && x.pos === top ? ' best' : ''}` },
              x.pos !== null ? rankBadge(x.pos) : h('span', { class: 'muted' }, '–'),
              x.aio ? h('span', { class: 'ai-mark', title: 'In Google’s AI Overview' }, '✨') : null,
              k.chatgpt && k.chatgpt[i] ? h('span', { class: 'ai-mark', title: 'Named or cited by ChatGPT' }, '💬') : null);
          }));
      }))))) : null;

  const qCard = d.questions.length ? h('div', { class: 'card card-pad' },
    h('h3', { style: { margin: '0 0 4px' } }, 'Questions asked of ChatGPT'),
    h('div', { class: 'muted small', style: { marginBottom: '10px' } }, 'Who ChatGPT names (and in which place among the businesses it lists), or cites as a source.'),
    h('div', { class: 'table-wrap', style: { maxHeight: '420px' } }, h('table', { class: 'data h2h' },
      h('thead', null, h('tr', null, h('th', null, 'Question'), brandsInTable.map((b) => h('th', { class: b.you ? 'you' : null }, brandLabel(b, { short: true }))))),
      h('tbody', null, d.questions.map((q) => h('tr', null,
        h('td', { class: 'primary' }, q.prompt),
        idx.map((i, j) => {
          const x = q.brands[i];
          const txt = x.pos ? `Named #${x.pos}` : x.named ? 'Named' : x.cited ? 'Cited' : '–';
          return h('td', { class: `nowrap${brandsInTable[j].you ? ' you' : ''}${x.pos === 1 ? ' best' : ''}` }, x.named || x.cited ? txt : h('span', { class: 'muted' }, '–'));
        }))))))) : null;

  const notes = h('div', { class: 'muted small', style: { padding: '0 4px' } },
    h('p', null, h('strong', null, 'How this is measured. '),
      'Google positions and AI answers come from live checks from your market, made the same way for every business. Share of voice is how often each business appears out of every place it could: page 1 of Google, the AI Overview and ChatGPT’s answer, for each keyword and question. Authority is a 0–100 score based on the websites linking to each business, and the Google footprint is the number of keywords each website ranks for.',
      d.updated.authority ? ` Authority and links updated ${when(d.updated.authority)}.` : ''),
    h('p', null, 'AI answers vary from one search to the next, so each check is a dated snapshot. Click any number to see the detail in Performance.'));

  root.replaceChildren(head,
    h('div', { class: 'compete-top' }, rankTile, winsCard),
    board, table, kwCard || '', qCard || '', notes);
}

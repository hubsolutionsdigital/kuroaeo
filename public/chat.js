/* Results assistant: a floating "Ask about your results" panel. The
 * conversation lives in this browser tab only (sessionStorage). */

const CHAT_KEY = `chat:${token}`;
const C = { open: false, busy: false, messages: [], abort: null };

function chatLoad() {
  try { C.messages = JSON.parse(sessionStorage.getItem(CHAT_KEY) || '[]').filter((m) => m && m.content); } catch { C.messages = []; }
}
function chatSave() {
  try { sessionStorage.setItem(CHAT_KEY, JSON.stringify(C.messages.slice(-30))); } catch { /* private mode */ }
}

// Plain text with **bold** and "- " lists, built as elements (never as HTML).
function chatInline(text) {
  return String(text).split(/(\*\*[^*]+\*\*)/g).filter(Boolean)
    .map((part) => (/^\*\*[^*]+\*\*$/.test(part) ? h('strong', null, part.slice(2, -2)) : part));
}
function chatFormat(text) {
  const out = [];
  let list = null;
  for (const raw of String(text).split('\n')) {
    const line = raw.trimEnd();
    const item = line.match(/^\s*(?:[-*•]|\d+[.)])\s+(.*)$/);
    if (item) {
      if (!list) { list = h(/^\s*\d/.test(line) ? 'ol' : 'ul'); out.push(list); }
      list.append(h('li', null, chatInline(item[1])));
    } else if (!line.trim()) {
      list = null;
    } else {
      list = null;
      out.push(h('p', null, chatInline(line.replace(/^#+\s*/, ''))));
    }
  }
  return out;
}

function chatSuggestions() {
  const q = ['How is my website doing overall?', 'Which keywords have improved the most?'];
  if (S.competition === 'ready') q.push('How do I compare with my competitors?');
  q.push('Am I showing up in AI answers like ChatGPT?', 'What does “average position” mean?');
  return q;
}

function renderChat() {
  document.querySelectorAll('.chat-fab, .chat-panel').forEach((el) => el.remove());
  if (!S.chat) return;
  if (!C.open) {
    document.body.append(h('button', {
      class: 'chat-fab', type: 'button', 'aria-label': 'Ask about your results',
      onclick: () => { C.open = true; renderChat(); },
    }, h('span', { 'aria-hidden': 'true' }, '💬'), h('span', { class: 'chat-fab-label' }, 'Ask about your results')));
    return;
  }
  const log = h('div', { class: 'chat-log', 'aria-live': 'polite' });
  const input = h('textarea', { class: 'chat-input', rows: 1, maxlength: 1000, placeholder: 'Ask a question about your results…', 'aria-label': 'Your question' });
  const send = h('button', { class: 'btn primary chat-send', type: 'submit', 'aria-label': 'Send' }, '➤');
  const form = h('form', { class: 'chat-form' }, input, send);

  const bubble = (m) => h('div', { class: `chat-msg ${m.role}${m.error ? ' error' : ''}` },
    m.role === 'assistant' ? chatFormat(m.content) : m.content);
  const draw = () => {
    log.replaceChildren();
    if (!C.messages.length) {
      log.append(h('div', { class: 'chat-msg assistant' },
        h('p', null, `Hi! I can explain your search results: rankings, traffic, AI answers${S.competition === 'ready' ? ' and how you compare with competitors' : ''}. What would you like to know?`)),
      h('div', { class: 'chat-suggest' }, chatSuggestions().map((q) => h('button', { type: 'button', class: 'chip info', onclick: () => ask(q) }, q))));
    }
    for (const m of C.messages) log.append(bubble(m));
    log.scrollTop = log.scrollHeight;
    send.disabled = C.busy;
  };

  async function ask(question) {
    const q = String(question || '').trim();
    if (!q || C.busy) return;
    C.busy = true;
    C.messages.push({ role: 'user', content: q });
    const answer = { role: 'assistant', content: '' };
    C.messages.push(answer);
    chatSave();
    draw();
    const live = log.lastElementChild;
    live.classList.add('typing');
    live.replaceChildren(h('span', { class: 'chat-dots' }, h('i'), h('i'), h('i')));
    const history = C.messages.slice(0, -1).filter((m) => !m.error).map(({ role, content }) => ({ role, content }));
    C.abort = new AbortController();
    try {
      const res = await fetch(`/api/c/${encodeURIComponent(token)}/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: history }), signal: C.abort.signal,
      });
      if (!res.ok) {
        let msg = `Request failed (${res.status})`;
        try { msg = (await res.json()).error || msg; } catch { /* empty */ }
        throw new Error(msg);
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (!line.trim()) continue;
          const o = JSON.parse(line);
          if (o.reset) answer.content = '';
          if (o.t) answer.content += o.t;
          if (o.error) { answer.content = o.error; answer.error = true; }
          live.classList.remove('typing');
          live.classList.toggle('error', Boolean(answer.error));
          live.replaceChildren(...chatFormat(answer.content));
          log.scrollTop = log.scrollHeight;
        }
      }
      if (!answer.content) throw new Error('No answer came back. Please try again.');
    } catch (err) {
      if (err.name !== 'AbortError') { answer.content = err.message; answer.error = true; }
    }
    if (!answer.content) C.messages.pop();
    C.busy = false;
    C.abort = null;
    chatSave();
    if (C.open) draw();
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const q = input.value;
    input.value = '';
    input.style.height = '';
    ask(q);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); }
  });
  input.addEventListener('input', () => { input.style.height = ''; input.style.height = `${Math.min(input.scrollHeight, 120)}px`; });

  const close = () => { C.open = false; renderChat(); };
  const panel = h('section', { class: 'chat-panel', role: 'dialog', 'aria-label': 'Ask about your results' },
    h('header', { class: 'chat-head' },
      h('div', null, h('strong', null, 'Ask about your results'),
        h('div', { class: 'chat-sub' }, 'Answers come from the data in this portal')),
      h('div', { class: 'row-flex', style: { gap: '4px' } },
        C.messages.length ? h('button', {
          class: 'btn ghost sm', type: 'button', title: 'Start a new conversation', disabled: C.busy,
          onclick: () => { C.messages = []; chatSave(); renderChat(); },
        }, 'New chat') : null,
        h('button', { class: 'btn ghost sm', type: 'button', 'aria-label': 'Close', onclick: close }, '✕'))),
    log, form,
    h('div', { class: 'chat-note' }, `AI answers can be wrong. For anything important, check with ${S.agency}.`));
  panel.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  document.body.append(panel);
  draw();
  input.focus();
}

chatLoad();

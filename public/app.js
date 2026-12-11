'use strict';

// Review screen. Plain JavaScript, no libraries. Text from documents is only ever added as
// text nodes (never as HTML), because it comes from OCR and from whoever sent the file.

const app = document.getElementById('app');
const whoEl = document.getElementById('who');
let me = null; // { user, permissions, open } once signed in
const can = (permission) => Boolean(me && me.permissions.includes(permission));
const JSON_HEADERS = { 'Content-Type': 'application/json' };

const STATUS_LABELS = { verified: 'Verified', confirm: 'Please confirm', review: 'Needs review', missing: 'Missing', empty: 'Not on document' };
const DOC_TYPES = [['unknown', 'Choose type…'], ['bill_of_lading', 'Bill of lading'], ['invoice', 'Commercial invoice'], ['packing_list', 'Packing list']];
const DOC_TYPE_NAMES = Object.fromEntries(DOC_TYPES);
const AUDIT_NAMES = {
  'document.received': 'Received', 'document.failed': 'Could not be read', 'document.type_changed': 'Document type changed',
  'document.read': 'Read', 'document.recovered': 'Reading restarted',
  'field.corrected': 'Corrected', 'field.confirmed': 'Accepted', 'document.approved': 'Approved',
};
// An action or field name this screen has no wording for is still shown as readable words, never as a code.
const humanize = (text) => { const words = String(text).replace(/[._]+/g, ' ').trim(); return words.charAt(0).toUpperCase() + words.slice(1); };

function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

async function api(path, options) {
  const response = await fetch(path, options);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || `Request failed (${response.status})`);
    error.status = response.status;
    // An expired or missing session sends the person to the sign-in form, wherever they were.
    if (response.status === 401 && !path.startsWith('/api/login') && !path.startsWith('/api/me')) showSignIn();
    throw error;
  }
  return body;
}

// replaceChildren() turns null into the text "null", so empty slots are dropped first.
const fill = (parent, ...children) => parent.replaceChildren(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));

// Reading happens in the background, so screens showing an unfinished document refresh themselves.
// A refresh only runs if the person is still on the same screen.
const POLL_MS = 2000;
const PAGE_SIZE = 50;
let routeToken = 0;
const later = (token, fn) => setTimeout(() => { if (token === routeToken) fn(); }, POLL_MS);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// "8 Dec 2026, 09:23": the month is a word, so 8/12 can never be read as 12 August. Fixed on purpose rather than
// following each phone's regional format.
const TIME_FORMAT = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const formatTime = (iso) => { const date = new Date(iso); return Number.isNaN(date.getTime()) ? String(iso) : TIME_FORMAT.format(date); };
// People who ask their device for less motion get instant scrolling instead of animated scrolling.
const scrollBehavior = () => (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth');
// Keeps a CSS variable equal to an element's height. The stylesheet uses it to keep a focused field clear of the
// pinned page and the pinned bar, whatever height they have on this screen (WCAG 2.2 "Focus Not Obscured").
function trackHeight(el, name) {
  const root = document.documentElement;
  if (!root || !root.style || typeof root.style.setProperty !== 'function') return;
  const update = () => root.style.setProperty(name, `${el.offsetHeight}px`);
  update();
  if (typeof ResizeObserver === 'function') new ResizeObserver(update).observe(el);
}
function forgetHeights() {
  const root = document.documentElement;
  if (root && root.style && typeof root.style.removeProperty === 'function') { root.style.removeProperty('--bar-height'); root.style.removeProperty('--viewer-height'); }
}
let nextIssueHandler = null; // set by the document screen so the N key can jump to the next item; null on every other screen
const setTitle = (text) => { document.title = text ? `${text} · Logistics Intake` : 'Logistics Intake'; };
const isOpenField = (field) => (field.status === 'review' || field.status === 'missing') && !field.human;
const chip = (text, kind) => h('span', { class: `chip ${kind || ''}` }, text);

// What to print as a document's type in the list. A document still being read, or one that could not be
// read, has no type to show. "Choose type…" is the dropdown's placeholder, not a type.
function typeLabel(doc) {
  if (doc.state === 'processing' || doc.state === 'failed') return null;
  return doc.docType === 'unknown' ? 'Type not recognised' : (DOC_TYPE_NAMES[doc.docType] || 'Type not recognised');
}

function stateChip(doc) {
  if (doc.state === 'processing') return chip('Reading…', 'processing');
  if (doc.state === 'failed') return chip('Could not read', 'failed');
  if (doc.state === 'approved') return chip('Approved', 'approved');
  return doc.lane === 'fast' ? chip('Fast lane', 'fast') : chip('Needs attention', 'deep');
}

// ---------- Signing in ----------

function renderWho() {
  if (!whoEl) return;
  if (!me || me.open) { whoEl.replaceChildren(); return; } // open demo mode has no accounts
  const signOut = h('button', { type: 'button', class: 'button small secondary' }, 'Sign out');
  signOut.addEventListener('click', async () => {
    try { await api('/api/logout', { method: 'POST', headers: JSON_HEADERS, body: '{}' }); } catch { /* signed out either way */ }
    showSignIn();
  });
  fill(whoEl, h('span', { class: 'muted' }, `${me.user.email} · ${me.user.role}`), signOut);
}

function showSignIn() {
  me = null;
  renderWho();
  renderLogin();
}

function renderLogin() {
  const email = h('input', { type: 'email', autocomplete: 'username', required: true, 'aria-label': 'Email' });
  const password = h('input', { type: 'password', autocomplete: 'current-password', required: true, 'aria-label': 'Password' });
  const message = h('div', { class: 'row-error', role: 'alert' });
  const submit = h('button', { type: 'submit', class: 'button' }, 'Sign in');
  const form = h('form', { class: 'login' }, h('h1', null, 'Sign in'), h('label', null, 'Email', email), h('label', null, 'Password', password), submit, message);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    message.textContent = '';
    submit.disabled = true;
    try {
      await api('/api/login', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ email: email.value, password: password.value }) });
      password.value = '';
      await route();
    } catch (error) {
      message.textContent = error.message;
      submit.disabled = false;
    }
  });
  routeToken += 1; // stops any refresh timers left over from the screen we are leaving
  setTitle('Sign in');
  app.replaceChildren(form);
}

// ---------- Document list ----------

async function renderList(token) {
  setTitle(null);
  let limitShown = PAGE_SIZE;
  const tiles = h('div', { class: 'tiles' });
  const uploads = h('div', { class: 'uploads' });
  const list = h('div', { class: 'doc-list' });
  const input = h('input', { type: 'file', multiple: true, accept: '.pdf,.png,.jpg,.jpeg', class: 'visually-hidden', id: 'file-input' });
  const drop = h('label', { class: 'drop', for: 'file-input' },
    h('strong', null, 'Add documents'),
    h('span', { class: 'muted' }, 'Tap to choose PDFs or photos, or drop them here'));

  const more = h('button', { type: 'button', class: 'button secondary' }, 'Show more');
  more.hidden = true;
  more.addEventListener('click', () => { limitShown += PAGE_SIZE; loadLists(); });

  const tile = (label, value, sub) => h('div', { class: 'tile' }, h('div', { class: 'sub' }, label), h('div', { class: 'num' }, value), sub ? h('div', { class: 'sub' }, sub) : null);

  async function loadLists() {
    const [stats, data] = await Promise.all([api('/api/stats'), api(`/api/docs?limit=${limitShown}`)]);
    const read = stats.fastLane + stats.deepLane;
    tiles.replaceChildren(
      tile('Documents', stats.documents, stats.processing ? `${stats.processing} being read` : null),
      tile('Fast lane', stats.fastLaneRate === null ? '–' : `${Math.round(stats.fastLaneRate * 100)}%`, `${stats.fastLane} of ${read} read`),
      tile('Awaiting approval', stats.awaitingReview),
      tile('Approved', stats.approved));
    list.replaceChildren(...(data.documents.length === 0
      ? [h('div', { class: 'empty' },
        h('strong', null, 'No documents yet'),
        h('p', { class: 'muted' }, can('documents.upload')
          ? 'Add a bill of lading, commercial invoice or packing list as a PDF or a photo. For a photo, fill the frame and keep the page flat.'
          : 'Documents appear here once someone uploads them.'))]
      : data.documents.map((d) => h('a', { class: 'doc-row', href: `#/doc/${d.id}` },
        h('div', null,
          h('div', { class: 'name' }, d.filename),
          h('div', { class: 'meta' }, [typeLabel(d), formatTime(d.uploadedAt), d.duplicateOf ? 'duplicate of an earlier upload' : null].filter(Boolean).join(' · '))),
        h('div', null,
          d.state === 'in_review' && d.flagged > 0 ? h('span', { class: 'meta' }, `${d.flagged} to resolve `) : null,
          stateChip(d))))));
    more.hidden = data.documents.length >= data.total;
    if (stats.processing > 0) later(token, loadLists); // keep the list fresh while documents are being read
  }

  // Follows one uploaded file until the server has finished reading it.
  async function watch(row, file, first) {
    let record = first;
    try {
      while (record.state === 'processing' && token === routeToken) {
        await sleep(POLL_MS);
        record = await api(`/api/docs/${record.id}`);
      }
    } catch (error) {
      row.replaceChildren(h('span', null, file.name), h('span', { class: 'error' }, error.message));
      return;
    }
    if (record.state === 'processing') return; // the person left this screen
    row.replaceChildren(
      h('span', null, file.name),
      record.state === 'failed' ? h('span', { class: 'error' }, record.error) : h('a', { href: `#/doc/${record.id}` }, 'Open'));
    await loadLists();
  }

  // Files are sent one after another. The server answers each at once ("being read") and reads
  // them in the background, so a batch does not wait on the slowest page.
  async function upload(files) {
    for (const file of files) {
      const row = h('div', { class: 'upload-row' }, h('span', null, file.name), h('span', { class: 'muted' }, 'Sending…'));
      uploads.prepend(row);
      try {
        const record = await api('/api/docs', { method: 'POST', headers: { 'X-Filename': encodeURIComponent(file.name) }, body: file });
        row.replaceChildren(h('span', null, file.name), h('span', { class: 'muted' }, 'Reading…'));
        watch(row, file, record); // not awaited: it runs alongside the next upload
        await loadLists();
      } catch (error) {
        row.replaceChildren(h('span', null, file.name), h('span', { class: 'error' }, error.message));
      }
    }
  }

  input.addEventListener('change', () => { upload([...input.files]); input.value = ''; });
  drop.addEventListener('dragover', (event) => { event.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (event) => {
    event.preventDefault();
    drop.classList.remove('over');
    upload([...event.dataTransfer.files]);
  });

  fill(app,
    h('h1', null, 'Documents'),
    tiles, can('documents.upload') ? input : null, can('documents.upload') ? drop : null, uploads,
    h('div', { class: 'list-head' }, h('h2', null, 'All documents'),
      can('export.csv') ? h('a', { class: 'button secondary', href: '/api/export.csv', download: '' }, 'Download approved CSV') : null),
    list, more);
  await loadLists();
}

// ---------- One document ----------

async function renderDetail(id, token) {
  let doc = await api(`/api/docs/${id}`);
  setTitle(doc.filename);
  let activeKey = null;
  let activePage = 1;
  let zoom = 1;
  let fieldFilter = 'all'; // 'all' or 'open' (only the items that still need a person)
  const rowEls = {};
  const inputEls = {};

  const banner = h('div', { class: 'banner', role: 'alert' });
  const header = h('div', { class: 'detail-head' });
  const notices = h('div');
  const viewer = h('div', { class: 'viewer' });
  const fieldsPane = h('div', { class: 'fields' });
  const audit = h('div', { class: 'audit' });
  const bar = h('div', { class: 'review-bar' });
  // One polite live region that survives re-renders: screen readers hear "Saved: Voyage" without moving focus.
  const status = h('div', { class: 'status-line', role: 'status', 'aria-live': 'polite' });
  const setStatus = (text) => { status.textContent = text; };

  const showError = (message) => { banner.textContent = message; };

  async function reload() {
    const keepScroll = window.scrollY;
    doc = await api(`/api/docs/${id}`);
    renderAll();
    window.scrollTo(0, keepScroll);
  }

  function showEvidence(field) {
    activeKey = field.key;
    const evidence = field.evidence || [];
    if (evidence.length > 0) activePage = evidence[0].page;
    for (const [key, el] of Object.entries(rowEls)) el.classList.toggle('active', key === activeKey);
    renderViewer();
  }

  function renderViewer() {
    const page = doc.pages.find((p) => p.index === activePage) || doc.pages[0];
    if (!page) { viewer.replaceChildren(h('p', { class: 'muted' }, 'No page images available.')); return; }
    const field = doc.fields.find((f) => f.key === activeKey);
    const evidence = field ? field.evidence || [] : [];

    const tabs = doc.pages.length > 1
      ? h('div', { class: 'page-tabs' }, doc.pages.map((p) => h('button', {
        type: 'button', class: p.index === page.index ? 'tab active' : 'tab', onclick: () => { activePage = p.index; renderViewer(); },
      }, `Page ${p.index}`)))
      : null;
    const zoomBar = h('div', { class: 'zoom' },
      h('button', { type: 'button', class: 'button small secondary', 'aria-label': 'Zoom out', onclick: () => { zoom = Math.max(1, zoom - 0.5); renderViewer(); } }, '−'),
      h('span', null, `${Math.round(zoom * 100)}%`),
      h('button', { type: 'button', class: 'button small secondary', 'aria-label': 'Zoom in', onclick: () => { zoom = Math.min(3, zoom + 0.5); renderViewer(); } }, '+'));

    const wrap = h('div', { class: 'page-wrap' }, h('img', { src: `/api/docs/${id}/page/${page.index}`, alt: `Page ${page.index} of ${doc.filename}` }));
    wrap.style.width = `${zoom * 100}%`;
    let firstBox = null;
    for (const e of evidence.filter((item) => item.page === page.index)) {
      const box = h('div', { class: 'box' });
      box.style.left = `${(e.x0 / page.width) * 100}%`;
      box.style.top = `${(e.y0 / page.height) * 100}%`;
      box.style.width = `${((e.x1 - e.x0) / page.width) * 100}%`;
      box.style.height = `${((e.y1 - e.y0) / page.height) * 100}%`;
      wrap.append(box);
      firstBox = firstBox || box;
    }
    const note = field && evidence.length === 0 ? h('p', { class: 'muted note' }, 'This item has no location on the page.') : null;
    const scroller = h('div', { class: 'page-scroll' }, wrap);
    fill(viewer, tabs, zoomBar, note, scroller);
    if (firstBox) {
      requestAnimationFrame(() => scroller.scrollTo({ top: Math.max(0, firstBox.offsetTop - 80), left: Math.max(0, firstBox.offsetLeft - 40), behavior: scrollBehavior() }));
    }
  }

  function fieldRow(field) {
    const approved = doc.state === 'approved';
    const open = isOpenField(field);
    const statusKey = field.human ? 'resolved' : field.status;
    // Approving the document is the person's confirmation of everything that said "Please confirm", so once it
    // is approved those chips stop asking.
    const statusText = field.human ? (field.human.action === 'corrected' ? 'Corrected by you' : 'Accepted by you')
      : (approved && field.status === 'confirm' ? 'Approved' : STATUS_LABELS[field.status]);

    const input = field.kind === 'party' ? h('textarea', { rows: 3 }) : h('input', { type: 'text' });
    input.value = field.display || '';
    input.disabled = approved || field.editable === false;
    input.setAttribute('aria-label', field.label);
    const reason = h('input', { type: 'text', class: 'reason', placeholder: 'Reason (needed to accept a flagged value)', 'aria-label': `Reason for ${field.label}` });
    const save = h('button', { type: 'button', class: 'button small' }, 'Save correction');
    const accept = h('button', { type: 'button', class: 'button small secondary' }, 'Accept as is');
    const message = h('div', { class: 'row-error' });

    const changed = () => input.value.trim() !== (field.display || '').trim();
    const sync = () => {
      save.hidden = approved || field.editable === false || !changed();
      accept.hidden = approved || !open || changed() || !can('validation.override');
      reason.hidden = approved || !((open && can('validation.override')) || (changed() && field.kind === 'container'));
    };

    async function act(action, extra) {
      message.textContent = '';
      setStatus('');
      try {
        await api(`/api/docs/${id}/fields`, {
          method: 'POST', headers: JSON_HEADERS,
          body: JSON.stringify({ key: field.key, action, expectedRevision: doc.revision, ...extra }),
        });
        await reload();
        setStatus(`${action === 'correct' ? 'Saved' : 'Accepted'}: ${field.label}`);
      } catch (error) {
        if (error.status === 409) { // someone else changed it: show the fresh copy, then say why (a redraw clears the banner)
          try { await reload(); } catch (_) { /* the conflict message is still the useful one */ }
          showError(error.message);
          return;
        }
        message.textContent = error.message;
        if (/reason/i.test(error.message)) reason.hidden = false;
      }
    }

    save.addEventListener('click', () => act('correct', { value: input.value, reason: reason.value }));
    accept.addEventListener('click', () => act('confirm', { reason: reason.value }));
    input.addEventListener('input', sync);
    input.addEventListener('focus', () => showEvidence(field));
    sync();

    const alternatives = !approved && (field.alternatives || []).length > 0
      ? h('div', { class: 'alts' }, 'Also on the page:', field.alternatives.map((text) => h('button', { type: 'button', onclick: () => { input.value = text; sync(); } }, text)))
      : null;
    const confidence = field.conf !== null && field.conf !== undefined && field.conf < 100
      ? h('div', { class: 'reason-text' }, `Read by OCR · ${Math.round(field.conf)}% confidence`) : null;
    const original = field.human && field.human.action === 'corrected' && field.human.previous && field.human.previous.display
      ? h('div', { class: 'reason-text' }, `Original reading: ${field.human.previous.display}`) : null;
    const needsApprover = open && !approved && !can('validation.override')
      ? h('div', { class: 'reason-text' }, 'An approver must accept this as it is. You can also correct the value.') : null;
    const humanReason = field.human && field.human.reason ? h('div', { class: 'reason-text' }, `Your reason: ${field.human.reason}`) : null;

    const row = h('div', { class: `field status-${statusKey}${field.key === activeKey ? ' active' : ''}`, onclick: () => showEvidence(field) },
      h('div', { class: 'field-head' }, h('span', { class: 'label' }, field.label), h('span', { class: 'status' }, statusText)),
      input,
      (field.reasons || []).map((text) => h('div', { class: 'reason-text' }, text)),
      confidence, original, humanReason, needsApprover, alternatives,
      reason,
      h('div', { class: 'row-actions' }, save, accept),
      message);
    rowEls[field.key] = row;
    inputEls[field.key] = input;
    return row;
  }

  function renderHeader() {
    const approved = doc.state === 'approved';
    const open = doc.fields.filter(isOpenField).length;
    const select = h('select', { 'aria-label': 'Document type' }, DOC_TYPES.map(([value, label]) => h('option', { value, selected: value === doc.docType }, label)));
    select.disabled = approved || doc.state !== 'in_review';
    select.addEventListener('change', async () => {
      showError('');
      try {
        await api(`/api/docs/${id}/doctype`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ docType: select.value, expectedRevision: doc.revision }) });
      } catch (error) {
        showError(error.message);
      }
      await reload();
    });

    fill(header,
      h('a', { href: '#/' }, '← All documents'),
      h('h1', null, doc.filename),
      select, stateChip(doc),
      h('a', { class: 'button small secondary', href: `/api/docs/${id}/original` }, 'Original file'));
  }

  // Progress, "Next issue" and Approve live in one bar pinned to the bottom of the screen, within thumb reach,
  // so the person always sees how much is left and never has to scroll back up to approve.
  async function approveDocument() {
    showError('');
    setStatus('');
    try {
      await api(`/api/docs/${id}/approve`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ expectedRevision: doc.revision }) });
      await reload();
      setStatus('Approved. This document is now locked.');
    } catch (error) {
      try { await reload(); } catch (_) { /* the refusal is still the useful message */ }
      showError(error.message); // after the redraw, which clears the banner
    }
  }

  // The next open item after the one being looked at (the first, when none is selected), wrapping round.
  function nextIssue() {
    const open = doc.fields.filter(isOpenField);
    if (doc.state !== 'in_review' || open.length === 0) return;
    const from = doc.fields.findIndex((f) => f.key === activeKey);
    const target = open.find((f) => doc.fields.indexOf(f) > from) || open[0];
    showEvidence(target);
    const row = rowEls[target.key];
    const input = inputEls[target.key];
    if (row && typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'center', behavior: scrollBehavior() });
    if (input && typeof input.focus === 'function') input.focus({ preventScroll: true });
  }

  function renderBar() {
    if (doc.state === 'failed' || doc.state === 'processing') { bar.replaceChildren(); bar.hidden = true; return; }
    bar.hidden = false;
    const approved = doc.state === 'approved';
    const open = doc.fields.filter(isOpenField).length;
    const resolved = doc.fields.filter((f) => f.human).length;
    const total = open + resolved;
    const summary = approved ? 'Approved · locked'
      : total === 0 ? 'Nothing needs resolving'
        : open === 0 ? `All ${total} flagged items resolved` : `${resolved} of ${total} resolved`;
    const progress = !approved && total > 0
      ? h('progress', { max: total, value: resolved, 'aria-label': 'Flagged items resolved' }) : null;

    const next = h('button', { type: 'button', class: 'button secondary', title: 'Jump to the next item that needs you (shortcut: N)', 'aria-keyshortcuts': 'n' }, 'Next issue');
    next.disabled = open === 0;
    next.addEventListener('click', nextIssue);

    const approve = h('button', { type: 'button', class: 'button' },
      !can('document.approve') ? 'Approve (approvers only)' : (open > 0 ? `Approve (${open} to resolve)` : 'Approve'));
    approve.disabled = doc.state !== 'in_review' || open > 0 || doc.docType === 'unknown' || !can('document.approve');
    approve.addEventListener('click', approveDocument);

    fill(bar,
      h('div', { class: 'progress' }, h('div', { class: 'progress-text' }, summary), progress, status),
      approved ? null : next, approve);
  }

  function renderNotices() {
    const parts = [];
    if (doc.state === 'processing') parts.push(h('div', { class: 'notice' }, 'This document is being read. This page updates by itself.'));
    if (doc.state === 'failed') parts.push(h('div', { class: 'banner', role: 'alert' }, doc.error));
    if (doc.state === 'approved') {
      parts.push(h('div', { class: 'approved-note' }, `Approved ${formatTime(doc.approval.at)}. Fingerprint ${doc.approval.hash.slice(0, 16)}… This document is locked.`));
    }
    if (doc.approvalIntact === false) parts.push(h('div', { class: 'banner', role: 'alert' }, 'WARNING: this approved record no longer matches the fingerprint taken at approval. Do not use it; restore it from a backup.'));
    if (doc.auditIntact === false) parts.push(h('div', { class: 'banner', role: 'alert' }, 'WARNING: the history of this document has been altered.'));
    if (doc.duplicateOf) parts.push(h('div', { class: 'notice' }, 'This file has the same contents as one uploaded earlier. It was kept, not merged.'));
    if (doc.textMethod === 'ocr' || doc.textMethod === 'mixed') parts.push(h('div', { class: 'notice' }, 'Text was read by OCR from an image, so small misreads are possible. Check flagged items against the page.'));
    for (const warning of doc.warnings || []) parts.push(h('div', { class: 'notice' }, warning));
    if (doc.state === 'in_review' && doc.lane === 'deep' && (doc.laneReasons || []).length > 0) {
      parts.push(h('div', { class: 'notice' }, 'Needs attention:', h('ul', null, doc.laneReasons.map((text) => h('li', null, text)))));
    }
    notices.replaceChildren(...parts);
  }

  function renderFields() {
    for (const key of Object.keys(rowEls)) delete rowEls[key];
    for (const key of Object.keys(inputEls)) delete inputEls[key];
    if (doc.state === 'failed' || doc.state === 'processing') { fieldsPane.replaceChildren(); return; }
    if (doc.docType === 'unknown') {
      const hint = doc.classification && doc.classification.hintLabel;
      fieldsPane.replaceChildren(h('p', { class: 'notice' }, hint
        ? `This looks like ${hint}, which is not supported yet. If it is actually one of the types above, choose it.`
        : 'The document type was not recognised. Choose it above to read the fields.'));
      return;
    }
    const openFields = doc.fields.filter(isOpenField);
    if (openFields.length === 0) fieldFilter = 'all'; // nothing to filter down to
    const shown = fieldFilter === 'open' ? openFields : doc.fields;
    const choose = (value) => { fieldFilter = value; renderFields(); };
    const filter = doc.state === 'in_review' && openFields.length > 0
      ? h('div', { class: 'filter', role: 'group', 'aria-label': 'Which fields to show' },
        [['all', `All fields (${doc.fields.length})`], ['open', `To resolve (${openFields.length})`]].map(([value, label]) => h('button', {
          type: 'button', class: value === fieldFilter ? 'tab active' : 'tab', 'aria-pressed': value === fieldFilter ? 'true' : 'false', onclick: () => choose(value),
        }, label)))
      : null;
    const groups = [];
    for (const field of shown) {
      let group = groups.find((g) => g.name === field.group);
      if (!group) { group = { name: field.group, fields: [] }; groups.push(group); }
      group.fields.push(field);
    }
    fill(fieldsPane, filter, groups.map((g) => h('section', { class: 'group' }, h('h3', null, g.name), g.fields.map(fieldRow))));
  }

  function renderAudit() {
    const labelOf = (key) => { const found = doc.fields.find((f) => f.key === key); return found ? found.label : humanize(key); };
    audit.replaceChildren(
      h('h3', null, 'History'),
      ...doc.audit.map((entry) => h('div', { class: 'audit-row' },
        `${formatTime(entry.at)} · ${AUDIT_NAMES[entry.action] || humanize(entry.action)}${entry.field ? ` · ${labelOf(entry.field)}` : ''}${entry.reason ? ` — ${entry.reason}` : ''}`)));
  }

  function renderAll() {
    banner.textContent = '';
    renderHeader();
    renderNotices();
    renderFields();
    renderViewer();
    renderAudit();
    renderBar();
    if (doc.state === 'processing') later(token, reload);
  }

  nextIssueHandler = nextIssue;
  app.replaceChildren(banner, header, notices, h('div', { class: 'split' }, viewer, fieldsPane), audit, bar);
  trackHeight(bar, '--bar-height');
  trackHeight(viewer, '--viewer-height');
  renderAll();
}

// ---------- Routing ----------

async function route() {
  const token = ++routeToken;
  nextIssueHandler = null;
  forgetHeights();
  try {
    me = await api('/api/me');
  } catch (error) {
    if (error.status === 401) { showSignIn(); return; }
    app.replaceChildren(h('div', { class: 'banner', role: 'alert' }, error.message));
    return;
  }
  renderWho();
  const match = (window.location.hash || '#/').match(/^#\/doc\/([a-f0-9-]{36})$/);
  try {
    if (match) await renderDetail(match[1], token);
    else await renderList(token);
  } catch (error) {
    if (error.status === 401) return; // the sign-in form is already showing
    app.replaceChildren(h('div', { class: 'banner', role: 'alert' }, error.message), h('a', { href: '#/' }, '← All documents'));
  }
}

window.addEventListener('hashchange', route);
// "N" jumps to the next item that needs a person, unless they are typing.
window.addEventListener('keydown', (event) => {
  if (!nextIssueHandler || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
  const tag = event.target && event.target.tagName ? String(event.target.tagName).toUpperCase() : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if (event.key === 'n' || event.key === 'N') { event.preventDefault(); nextIssueHandler(); }
});
route();

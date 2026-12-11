'use strict';

// Runs public/app.js against a fake browser. This cannot show how the screen LOOKS, but it
// proves the script runs, builds the right elements, sends the right requests, and never
// puts "null" or "undefined" on screen.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { FakeElement, textOf, hasClass, findAll, makeBrowser, settle } = require('./helpers/fake-dom');

const SCRIPT = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const ID = '123e4567-e89b-12d3-a456-426614174000';

const APPROVER = { user: { id: 'u1', email: 'ann@example.com', role: 'approver' }, open: false, permissions: ['documents.read', 'documents.upload', 'field.edit', 'validation.override', 'document.approve', 'export.csv'] };
const REVIEWER = { user: { id: 'u2', email: 'rob@example.com', role: 'reviewer' }, open: false, permissions: ['documents.read', 'documents.upload', 'field.edit'] };
// Every screen first asks who is signed in; answer that, and pass everything else to the test's own routes.
const withMe = (routes, me = APPROVER) => (url, options) => (url === '/api/me' ? { status: 200, body: me } : routes(url, options || {}));

async function open(hash, routes, me = APPROVER) {
  const browser = makeBrowser({ hash, routes: withMe(routes, me) });
  vm.runInNewContext(SCRIPT, browser.context);
  await settle();
  return browser;
}

const noJunk = (root) => assert.doesNotMatch(textOf(root), /\bnull\b|\bundefined\b|\[object/);
const buttonWith = (root, text) => findAll(root, (el) => el.tag === 'button' && textOf(el).startsWith(text))[0];

const baseField = { group: 'Document', kind: 'text', status: 'confirm', reasons: [], evidence: [], conf: 100, alternatives: [], human: null, editable: true, value: null, display: '' };
const makeDoc = (extra = {}) => ({
  id: ID, filename: 'bl-sample.pdf', kind: 'pdf', state: 'in_review', revision: 1, docType: 'bill_of_lading', lane: 'deep',
  laneReasons: ['Container number (Container 1): Check digit does not match (expected 3).'], textMethod: 'ocr', warnings: [], duplicateOf: null,
  pages: [{ index: 1, image: 'page-1.png', width: 600, height: 800, method: 'ocr' }, { index: 2, image: 'page-2.png', width: 600, height: 800, method: 'ocr' }],
  audit: [{ at: '2026-11-25T10:00:00Z', action: 'document.received' }],
  fields: [
    { ...baseField, key: 'bl_number', label: 'B/L number', kind: 'id', display: 'ABC12345', value: 'ABC12345', conf: 91, evidence: [{ page: 1, x0: 60, y0: 100, x1: 160, y1: 112 }] },
    { ...baseField, key: 'shipper', label: 'Shipper', kind: 'party', display: 'Oceanic Trading\n12 Harbour Rd', value: 'Oceanic Trading\n12 Harbour Rd', evidence: [{ page: 1, x0: 60, y0: 200, x1: 200, y1: 240 }] },
    { ...baseField, key: 'carrier', label: 'Carrier', status: 'empty' },
    { ...baseField, key: 'voyage', label: 'Voyage', status: 'review', reasons: ['Looks odd'], display: '12E', human: { action: 'confirmed', at: '2026-11-25T11:00:00Z', reason: 'ok' } },
    { ...baseField, key: 'container.1.number', label: 'Container number', group: 'Container 1', kind: 'container', status: 'review',
      reasons: ['Check digit does not match (expected 3).'], display: 'MSCU7234567', value: 'MSCU7234567', conf: 95, alternatives: ['MSCU7234563'],
      evidence: [{ page: 2, x0: 60, y0: 400, x1: 180, y1: 412 }] },
  ],
  ...extra,
});

test('the list shows totals, the lane rate and each document', async () => {
  const routes = (url) => {
    if (url === '/api/stats') return { status: 200, body: { documents: 2, failed: 0, fastLane: 1, deepLane: 1, fastLaneRate: 0.5, awaitingReview: 1, approved: 1 } };
    if (url.startsWith('/api/docs')) return { status: 200, body: { total: 3, documents: [
      { id: ID, filename: 'a.pdf', docType: 'bill_of_lading', lane: 'deep', state: 'in_review', uploadedAt: '2026-11-25T10:00:00Z', flagged: 2, duplicateOf: null, error: null },
      { id: ID.replace('0000', '0001'), filename: 'b.pdf', docType: 'invoice', lane: 'fast', state: 'approved', uploadedAt: '2026-11-25T09:00:00Z', flagged: 0, duplicateOf: ID, error: null },
      { id: ID.replace('0000', '0002'), filename: 'c.pdf', docType: 'unknown', lane: 'deep', state: 'failed', uploadedAt: '2026-11-25T08:00:00Z', flagged: 0, duplicateOf: null, error: 'bad' },
    ] } };
    return { status: 404, body: { error: 'no' } };
  };
  const { root } = await open('#/', routes);
  const text = textOf(root);
  for (const expected of ['Documents', 'Fast lane', '50%', '1 of 2 read', 'a.pdf', '2 to resolve', 'b.pdf', 'Approved', 'duplicate of an earlier upload', 'Could not read', 'Download approved CSV']) {
    assert.ok(text.includes(expected), `missing "${expected}"`);
  }
  noJunk(root);
});

test('the list shows a friendly message when there are no documents', async () => {
  const routes = (url) => (url === '/api/stats'
    ? { status: 200, body: { documents: 0, failed: 0, fastLane: 0, deepLane: 0, fastLaneRate: null, awaitingReview: 0, approved: 0 } }
    : { status: 200, body: { total: 0, documents: [] } });
  const { root } = await open('#/', routes);
  assert.ok(textOf(root).includes('No documents yet'));
  assert.ok(/PDF or a photo|once someone uploads/.test(textOf(root)), 'the empty state should say what to do next');
  assert.ok(textOf(root).includes('–'));
  noJunk(root);
});

test('a document opens with fields grouped, flagged items counted, and Approve locked', async () => {
  const { root } = await open(`#/doc/${ID}`, () => ({ status: 200, body: makeDoc() }));
  const text = textOf(root);
  for (const expected of ['bl-sample.pdf', 'Container 1', 'B/L number', 'Needs review', 'Please confirm', 'Accepted by you', 'Not on document', 'read by OCR', 'Check digit does not match']) {
    assert.ok(text.toLowerCase().includes(expected.toLowerCase()), `missing "${expected}"`);
  }
  const approve = buttonWith(root, 'Approve');
  assert.equal(textOf(approve), 'Approve (1 to resolve)');
  assert.equal(approve.disabled, true);
  assert.equal(findAll(root, (el) => hasClass(el, 'field')).length, 5);
  noJunk(root);
});

test('choosing a field highlights its place on the right page', async () => {
  const { root } = await open(`#/doc/${ID}`, () => ({ status: 200, body: makeDoc() }));
  const row = findAll(root, (el) => hasClass(el, 'field') && textOf(el).includes('Container number'))[0];
  row.listeners.click[0]();
  const boxes = findAll(root, (el) => hasClass(el, 'box'));
  assert.equal(boxes.length, 1);
  assert.equal(boxes[0].style.left, '10%');
  assert.equal(boxes[0].style.top, '50%');
  const img = findAll(root, (el) => el.tag === 'img')[0];
  assert.equal(img.attrs.src, `/api/docs/${ID}/page/2`);
  noJunk(root);
});

test('accepting a flagged item sends the current revision, and a refusal is shown on that row', async () => {
  const browser = await open(`#/doc/${ID}`, (url, options) => {
    if (options.method === 'POST') return { status: 400, body: { error: 'Add a short reason to accept a flagged value.' } };
    return { status: 200, body: makeDoc() };
  });
  // only the flagged row offers "Accept as is"; the others keep it hidden
  const rows = findAll(browser.root, (el) => hasClass(el, 'field'));
  const visibleAccepts = rows.map((row) => buttonWith(row, 'Accept as is')).filter((button) => button && !button.hidden);
  assert.equal(visibleAccepts.length, 1);
  visibleAccepts[0].listeners.click[0]();
  await settle();
  const post = browser.calls.find((c) => c.method === 'POST');
  assert.equal(post.url, `/api/docs/${ID}/fields`);
  assert.deepEqual(JSON.parse(post.body), { key: 'container.1.number', action: 'confirm', expectedRevision: 1, reason: '' });
  assert.ok(findAll(browser.root, (el) => hasClass(el, 'row-error')).some((el) => textOf(el).includes('Add a short reason')));
  noJunk(browser.root);
});

test('editing a value reveals Save, and Save sends the typed value', async () => {
  const browser = await open(`#/doc/${ID}`, (url, options) => (options.method === 'POST' ? { status: 200, body: {} } : { status: 200, body: makeDoc() }));
  const row = findAll(browser.root, (el) => hasClass(el, 'field') && textOf(el).includes('B/L number'))[0];
  const input = findAll(row, (el) => el.tag === 'input' && el.attrs['aria-label'] === 'B/L number')[0];
  const save = buttonWith(row, 'Save correction');
  assert.equal(save.hidden, true);
  input.value = 'XYZ99999';
  input.listeners.input[0]();
  assert.equal(save.hidden, false);
  save.listeners.click[0]();
  await settle();
  const post = browser.calls.find((c) => c.method === 'POST');
  assert.equal(JSON.parse(post.body).value, 'XYZ99999');
  assert.equal(JSON.parse(post.body).action, 'correct');
});

test('an approved document is locked and shows its fingerprint', async () => {
  const doc = makeDoc({
    state: 'approved', lane: 'fast', approval: { at: '2026-11-25T12:00:00Z', hash: 'a'.repeat(64), by: 'demo-user' },
    fields: makeDoc().fields.map((f) => ({ ...f, status: f.status === 'review' ? 'confirm' : f.status })),
  });
  const { root } = await open(`#/doc/${ID}`, () => ({ status: 200, body: doc }));
  assert.ok(textOf(root).includes('This document is locked'));
  assert.ok(textOf(root).includes('a'.repeat(16)));
  assert.equal(buttonWith(root, 'Approve').disabled, true);
  const inputs = findAll(root, (el) => (el.tag === 'input' || el.tag === 'textarea') && el.attrs['aria-label'] && !el.attrs['aria-label'].startsWith('Reason'));
  assert.ok(inputs.length > 0 && inputs.every((el) => el.disabled === true));
  noJunk(root);
});

test('a document that could not be read shows why, without a broken screen', async () => {
  const doc = makeDoc({ state: 'failed', error: 'This PDF is password-protected.', docType: 'unknown', fields: [], pages: [] });
  const { root } = await open(`#/doc/${ID}`, () => ({ status: 200, body: doc }));
  assert.ok(textOf(root).includes('This PDF is password-protected.'));
  noJunk(root);
});

test('an unrecognised document type asks the person to choose one', async () => {
  const doc = makeDoc({ docType: 'unknown', lane: 'deep', fields: [] });
  const { root } = await open(`#/doc/${ID}`, () => ({ status: 200, body: doc }));
  assert.ok(textOf(root).includes('Choose it above'));
  assert.equal(buttonWith(root, 'Approve').disabled, true);
  noJunk(root);
});

test('a failed request shows an error instead of a blank page', async () => {
  const { root } = await open(`#/doc/${ID}`, () => ({ status: 404, body: { error: 'No such document.' } }));
  assert.ok(textOf(root).includes('No such document.'));
});

test('document text is never treated as HTML', async () => {
  const doc = makeDoc();
  doc.fields[1].display = '<img src=x onerror=alert(1)>';
  const { root } = await open(`#/doc/${ID}`, () => ({ status: 200, body: doc }));
  assert.equal(findAll(root, (el) => el.tag === 'img' && /onerror/.test(JSON.stringify(el.attrs))).length, 0);
});

test('a document still being read shows a notice, hides Approve and refreshes itself', async () => {
  const timers = [];
  const browser = makeBrowser({ hash: `#/doc/${ID}`, routes: withMe(() => ({ status: 200, body: makeDoc({ state: 'processing', fields: [], pages: [], docType: 'unknown' }) })) });
  browser.context.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
  vm.runInNewContext(SCRIPT, browser.context);
  await settle();
  const text = textOf(browser.root);
  assert.ok(text.includes('is being read'));
  assert.ok(text.includes('Reading…'));
  assert.equal(buttonWith(browser.root, 'Approve'), undefined);
  assert.ok(timers.some((t) => t.ms === 2000), 'a refresh was scheduled');
  noJunk(browser.root);
});

test('the list shows documents being read and offers more when there are more', async () => {
  const routes = (url) => {
    if (url === '/api/stats') return { status: 200, body: { documents: 120, processing: 2, failed: 0, fastLane: 0, deepLane: 0, fastLaneRate: null, awaitingReview: 0, approved: 0 } };
    return { status: 200, body: { total: 120, documents: [{ id: ID, filename: 'new.pdf', docType: 'unknown', lane: 'deep', state: 'processing', uploadedAt: '2026-11-25T10:00:00Z', flagged: 0, duplicateOf: null, error: null }] } };
  };
  const { root, calls } = await open('#/', routes);
  const text = textOf(root);
  assert.ok(text.includes('2 being read'));
  assert.ok(text.includes('Reading…'));
  const more = buttonWith(root, 'Show more');
  assert.equal(more.hidden, false);
  more.listeners.click[0]();
  await settle();
  assert.ok(calls.some((c) => c.url === '/api/docs?limit=100'), 'asked for the next page');
});


// ---- signing in and permissions ----

const submit = async (form) => { form.listeners.submit[0]({ preventDefault() {} }); await settle(); };

test('without a session the sign-in form appears, and signing in opens the documents', async () => {
  let signedIn = false;
  const routes = (url, options) => {
    if (url === '/api/me') return signedIn ? { status: 200, body: APPROVER } : { status: 401, body: { error: 'Please sign in.' } };
    if (url === '/api/login') { signedIn = true; return { status: 200, body: { user: APPROVER.user } }; }
    if (url === '/api/stats') return { status: 200, body: { documents: 0, processing: 0, failed: 0, fastLane: 0, deepLane: 0, fastLaneRate: null, awaitingReview: 0, approved: 0 } };
    return { status: 200, body: { total: 0, documents: [] } };
  };
  const browser = makeBrowser({ hash: '#/', routes });
  vm.runInNewContext(SCRIPT, browser.context);
  await settle();
  assert.ok(textOf(browser.root).includes('Sign in'));
  const form = findAll(browser.root, (el) => el.tag === 'form')[0];
  const [email, password] = findAll(form, (el) => el.tag === 'input');
  assert.equal(password.attrs.type, 'password');
  email.value = 'ann@example.com';
  password.value = 'a long password';
  await submit(form);
  const login = browser.calls.find((c) => c.url === '/api/login');
  assert.deepEqual(JSON.parse(login.body), { email: 'ann@example.com', password: 'a long password' });
  assert.ok(textOf(browser.root).includes('All documents'));
  assert.ok(textOf(browser.getElement('who')).includes('ann@example.com · approver'));
  noJunk(browser.root);
});

test('a refused sign-in shows the message and lets the person try again', async () => {
  const routes = (url) => (url === '/api/me' ? { status: 401, body: {} } : { status: 401, body: { error: 'Incorrect email or password.' } });
  const browser = makeBrowser({ hash: '#/', routes });
  vm.runInNewContext(SCRIPT, browser.context);
  await settle();
  const form = findAll(browser.root, (el) => el.tag === 'form')[0];
  await submit(form);
  assert.ok(textOf(browser.root).includes('Incorrect email or password.'));
  assert.equal(findAll(form, (el) => el.tag === 'button')[0].disabled, false);
});

test('a reviewer cannot approve or accept a flagged value, and sees why', async () => {
  const { root } = await open(`#/doc/${ID}`, () => ({ status: 200, body: makeDoc() }), REVIEWER);
  const approve = buttonWith(root, 'Approve');
  assert.equal(textOf(approve), 'Approve (approvers only)');
  assert.equal(approve.disabled, true);
  const accepts = findAll(root, (el) => el.tag === 'button' && textOf(el) === 'Accept as is');
  assert.ok(accepts.length > 0 && accepts.every((button) => button.hidden === true));
  assert.ok(textOf(root).includes('An approver must accept this as it is'));
});

test('the CSV link is only offered to people who may export', async () => {
  const routes = (url) => (url === '/api/stats'
    ? { status: 200, body: { documents: 0, processing: 0, failed: 0, fastLane: 0, deepLane: 0, fastLaneRate: null, awaitingReview: 0, approved: 0 } }
    : { status: 200, body: { total: 0, documents: [] } });
  const reviewer = await open('#/', routes, REVIEWER);
  assert.equal(findAll(reviewer.root, (el) => el.attrs.href === '/api/export.csv').length, 0);
  const approver = await open('#/', routes, APPROVER);
  assert.equal(findAll(approver.root, (el) => el.attrs.href === '/api/export.csv').length, 1);
});

test('when the session ends in the middle of work, the sign-in form appears', async () => {
  const routes = (url, options) => (options.method === 'POST' ? { status: 401, body: { error: 'Please sign in.' } } : { status: 200, body: makeDoc() });
  const browser = await open(`#/doc/${ID}`, routes);
  const row = findAll(browser.root, (el) => hasClass(el, 'field') && textOf(el).includes('Container number'))[0];
  buttonWith(row, 'Accept as is').listeners.click[0]();
  await settle();
  assert.ok(textOf(browser.root).includes('Sign in'));
  assert.equal(textOf(browser.getElement('who')).trim(), '');
});

test('signing out calls the server and shows the sign-in form', async () => {
  const browser = await open('#/', (url) => (url === '/api/stats'
    ? { status: 200, body: { documents: 0, processing: 0, failed: 0, fastLane: 0, deepLane: 0, fastLaneRate: null, awaitingReview: 0, approved: 0 } }
    : { status: 200, body: { total: 0, documents: [], ok: true } }));
  const signOut = buttonWith(browser.getElement('who'), 'Sign out');
  signOut.listeners.click[0]();
  await settle();
  assert.ok(browser.calls.some((c) => c.url === '/api/logout' && c.method === 'POST'));
  assert.ok(textOf(browser.root).includes('Sign in'));
});

test('open demo mode shows no account controls', async () => {
  const open_ = { user: { id: 'local-demo', email: 'local-demo', role: 'admin' }, open: true, permissions: APPROVER.permissions };
  const browser = await open('#/', (url) => (url === '/api/stats'
    ? { status: 200, body: { documents: 0, processing: 0, failed: 0, fastLane: 0, deepLane: 0, fastLaneRate: null, awaitingReview: 0, approved: 0 } }
    : { status: 200, body: { total: 0, documents: [] } }), open_);
  assert.equal(textOf(browser.getElement('who')).trim(), '');
});

test('an approved record that fails its fingerprint, or an altered history, shows a clear warning', async () => {
  const doc = makeDoc({
    state: 'approved', lane: 'fast', approval: { at: '2026-11-25T12:00:00Z', hash: 'a'.repeat(64), by: 'ann@example.com' },
    approvalIntact: false, auditIntact: false, fields: makeDoc().fields.map((f) => ({ ...f, status: 'confirm' })),
  });
  const { root } = await open(`#/doc/${ID}`, () => ({ status: 200, body: doc }));
  const text = textOf(root);
  assert.ok(text.includes('no longer matches the fingerprint'));
  assert.ok(text.includes('history of this document has been altered'));
  const clean = await open(`#/doc/${ID}`, () => ({ status: 200, body: makeDoc({ approvalIntact: true, auditIntact: true }) }));
  assert.ok(!textOf(clean.root).includes('WARNING'));
});

// ---- v0.5.1: found by running the real screen in a browser ----

test('the list never prints the dropdown placeholder "Choose type…" as a document type', async () => {
  const row = (n, extra) => ({ id: ID.replace('0000', `000${n}`), filename: `f${n}.pdf`, docType: 'bill_of_lading', lane: 'deep', state: 'in_review', uploadedAt: '2026-11-25T10:00:00Z', flagged: 1, duplicateOf: null, error: null, ...extra });
  const routes = (url) => {
    if (url === '/api/stats') return { status: 200, body: { documents: 3, processing: 1, failed: 0, fastLane: 0, deepLane: 2, fastLaneRate: 0, awaitingReview: 2, approved: 0 } };
    if (url.startsWith('/api/docs')) return { status: 200, body: { total: 3, documents: [
      row(1, { state: 'processing', docType: 'unknown' }), // still being read: no type to show yet
      row(2, { docType: 'unknown' }),                      // read, but the type was not recognised
      row(3, {}),
    ] } };
    return { status: 404, body: { error: 'no' } };
  };
  const { root } = await open('#/', routes);
  const text = textOf(root);
  assert.doesNotMatch(text, /Choose type/);
  assert.ok(text.includes('Type not recognised'));
  assert.ok(text.includes('Bill of lading'));
  assert.equal((text.match(/Type not recognised/g) || []).length, 1, 'a document still being read has no type to show');
  noJunk(root);
});

test('once a document is approved its "Please confirm" fields read "Approved"', async () => {
  const approved = makeDoc({
    state: 'approved', lane: 'fast', approval: { at: '2026-11-25T12:00:00Z', hash: 'a'.repeat(64), by: 'ann@example.com' },
    approvalIntact: true, auditIntact: true, fields: makeDoc().fields.map((f) => ({ ...f, status: 'confirm', human: null })),
  });
  const { root } = await open(`#/doc/${ID}`, () => ({ status: 200, body: approved }));
  const text = textOf(root);
  assert.doesNotMatch(text, /Please confirm/);
  assert.ok(text.includes('Approved'));
  // ... but while it is still in review the chip keeps asking
  const open1 = await open(`#/doc/${ID}`, () => ({ status: 200, body: makeDoc({ fields: makeDoc().fields.map((f) => ({ ...f, status: 'confirm', human: null })) }) }));
  assert.ok(textOf(open1.root).includes('Please confirm'));
});

// ---- v0.5.2: one consistent wording, readable history, unambiguous dates, usable on a phone ----

const HISTORY = [
  { at: '2026-11-25T10:00:00Z', action: 'document.received' },
  { at: '2026-11-25T10:00:05Z', action: 'document.read' },
  { at: '2026-11-25T10:05:00Z', action: 'document.recovered' },
  { at: '2026-11-25T11:00:00Z', action: 'field.confirmed', field: 'voyage', reason: 'ok' },
  { at: '2026-11-25T11:05:00Z', action: 'field.corrected', field: 'container.1.number' },
  { at: '2026-11-25T11:06:00Z', action: 'something.new_later' },
];

test('the history reads in plain words: no action codes and no internal field names', async () => {
  const { root } = await open(`#/doc/${ID}`, () => ({ status: 200, body: makeDoc({ audit: HISTORY }) }));
  const rows = findAll(root, (el) => hasClass(el, 'audit-row')).map(textOf);
  assert.equal(rows.length, HISTORY.length);
  const text = rows.join('\n');
  assert.doesNotMatch(text, /document\.|field\.|container\.1|something\.new/);
  for (const expected of ['Received', 'Read', 'Reading restarted', 'Accepted · Voyage — ok', 'Corrected · Container number', 'Something new later']) {
    assert.ok(text.includes(expected), `missing "${expected}" in:\n${text}`);
  }
  noJunk(root);
});

test('times are written with the month as a word, so 8/12 can never be misread', async () => {
  const routes = (url) => {
    if (url === '/api/stats') return { status: 200, body: { documents: 1, failed: 0, fastLane: 0, deepLane: 1, fastLaneRate: 0, awaitingReview: 1, approved: 0 } };
    return { status: 200, body: { total: 1, documents: [{ id: ID, filename: 'a.pdf', docType: 'invoice', lane: 'deep', state: 'in_review', uploadedAt: '2026-12-08T06:23:00Z', flagged: 0, duplicateOf: null, error: null }] } };
  };
  const list = textOf((await open('#/', routes)).root);
  assert.match(list, /\d{1,2} [A-Z][a-z]{2,3} 2026, \d\d:\d\d/);
  assert.doesNotMatch(list, /\d{1,2}\/\d{1,2}\/\d{2,4}/);
  const detail = textOf((await open(`#/doc/${ID}`, () => ({ status: 200, body: makeDoc({ audit: HISTORY }) }))).root);
  assert.match(detail, /\d{1,2} [A-Z][a-z]{2,3} 2026, \d\d:\d\d/);
  assert.doesNotMatch(detail, /\d{1,2}\/\d{1,2}\/\d{2,4}/);
});

test('accepting a flagged value is worded "Accepted", never "Confirmed", and the tile says "Awaiting approval"', async () => {
  const detail = textOf((await open(`#/doc/${ID}`, () => ({ status: 200, body: makeDoc() }))).root);
  assert.ok(detail.includes('Accepted by you'));
  assert.doesNotMatch(detail, /Confirmed by you/);
  const routes = (url) => (url === '/api/stats'
    ? { status: 200, body: { documents: 1, failed: 0, fastLane: 1, deepLane: 0, fastLaneRate: 1, awaitingReview: 1, approved: 0 } }
    : { status: 200, body: { total: 0, documents: [] } });
  const list = textOf((await open('#/', routes)).root);
  assert.ok(list.includes('Awaiting approval'));
  assert.doesNotMatch(list, /Awaiting review/);
});

test('a failed screen offers the same way back as every other screen', async () => {
  const { root } = await open(`#/doc/${ID}`, () => ({ status: 404, body: { error: 'Not found' } }));
  assert.ok(textOf(root).includes('← All documents'));
  assert.doesNotMatch(textOf(root), /Back to documents/);
});

test('the browser tab names the screen', async () => {
  const doc = await open(`#/doc/${ID}`, () => ({ status: 200, body: makeDoc() }));
  assert.equal(doc.context.document.title, 'bl-sample.pdf · Logistics Intake');
  const routes = (url) => (url === '/api/stats'
    ? { status: 200, body: { documents: 0, failed: 0, fastLane: 0, deepLane: 0, fastLaneRate: null, awaitingReview: 0, approved: 0 } }
    : { status: 200, body: { total: 0, documents: [] } });
  assert.equal((await open('#/', routes)).context.document.title, 'Logistics Intake');
});

test('the hidden file input comes right before the drop box, so the box can show keyboard focus', async () => {
  const routes = (url) => (url === '/api/stats'
    ? { status: 200, body: { documents: 0, failed: 0, fastLane: 0, deepLane: 0, fastLaneRate: null, awaitingReview: 0, approved: 0 } }
    : { status: 200, body: { total: 0, documents: [] } });
  const { root } = await open('#/', routes);
  const children = root.children.filter((c) => c.tag);
  const inputAt = children.findIndex((c) => c.tag === 'input' && c.attrs.id === 'file-input');
  assert.ok(inputAt >= 0);
  assert.ok(hasClass(children[inputAt + 1], 'drop'));
});

// ---- the stylesheet's accessibility promises ----

const CSS = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a, b) => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
const tokens = Object.fromEntries([...CSS.matchAll(/--([a-z]+):\s*(#[0-9a-f]{6})/gi)].map((m) => [m[1], m[2]]));
const resolveColour = (value) => { const v = value.trim(); const m = v.match(/^var\(--([a-z]+)\)$/); return m ? tokens[m[1]] : v; };

test('every chip and the Demo tag reach WCAG AA contrast (4.5:1) for their small text', () => {
  const rules = [...CSS.matchAll(/^(\.chip[\w.]*|\.tag)\s*\{([^}]*)\}/gm)];
  assert.ok(rules.length >= 6, 'expected the chip and tag rules');
  const base = {}; // .chip supplies the default colours the variants then override
  for (const [, selector, body] of rules) {
    const bg = (body.match(/background:\s*([^;]+);/) || [])[1];
    const fg = (body.match(/(?:^|[\s;])color:\s*([^;]+);/) || [])[1];
    const colours = { bg: bg ? resolveColour(bg) : (base.bg), fg: fg ? resolveColour(fg) : base.fg };
    if (selector === '.chip') Object.assign(base, colours);
    assert.ok(colours.bg && colours.fg, `${selector} needs both colours`);
    const ratio = contrast(colours.fg, colours.bg);
    assert.ok(ratio >= 4.5, `${selector} has contrast ${ratio.toFixed(2)}:1`);
  }
});

test('the stylesheet keeps a focus ring and 44 px touch targets on phones', () => {
  assert.match(CSS, /:focus-visible\s*\{[^}]*outline:\s*3px solid/);
  assert.match(CSS, /#file-input:focus-visible \+ \.drop/);
  const phone = CSS.slice(CSS.indexOf('@media (max-width: 900px)'));
  assert.match(phone, /\.button\.small[^{]*\{[^}]*min-height:\s*44px/);
  assert.match(phone, /\.tab[^{]*\{[^}]*min-height:\s*44px/);
});


// ---- v0.6.0: the pinned review bar, "Next issue", the filter and save feedback ----

// Three items that need a person (one wrong check digit, one weak read, one missing) and one already resolved.
const makeBusyDoc = (extra = {}) => {
  const doc = makeDoc(extra);
  doc.fields = [
    ...doc.fields.filter((f) => f.key !== 'container.1.number'),
    { ...baseField, key: 'vessel', label: 'Vessel', status: 'review', reasons: ['Read with low confidence'], display: 'MV ORIENT', value: 'MV ORIENT', conf: 52, evidence: [{ page: 1, x0: 60, y0: 300, x1: 160, y1: 312 }] },
    { ...baseField, key: 'port_of_loading', label: 'Port of loading', status: 'missing', reasons: ['Not found'] },
    doc.fields.find((f) => f.key === 'container.1.number'),
  ];
  return doc;
};
const rowFor = (root, label) => findAll(root, (el) => hasClass(el, 'field') && textOf(el).includes(label))[0];
const barOf = (root) => findAll(root, (el) => hasClass(el, 'review-bar'))[0];
const keydown = (browser, key, extra = {}) => {
  let prevented = false;
  browser.windowListeners.keydown({ key, target: { tagName: 'BODY' }, preventDefault: () => { prevented = true; }, ...extra });
  return prevented;
};

test('the review bar shows how many flagged items are resolved, and holds Approve', async () => {
  const { root } = await open(`#/doc/${ID}`, () => ({ status: 200, body: makeBusyDoc() }));
  const bar = barOf(root);
  assert.ok(bar, 'a review bar exists');
  assert.equal(bar, root.children[root.children.length - 1], 'the bar is the last thing on the screen, so it can stay pinned to the bottom');
  assert.ok(textOf(bar).includes('1 of 4 resolved'));
  const meter = findAll(bar, (el) => el.tag === 'progress')[0];
  assert.equal(meter.attrs.max, '4');
  assert.equal(meter.attrs.value, '1');
  assert.ok(meter.attrs['aria-label'], 'the meter is labelled for screen readers');
  const approve = buttonWith(bar, 'Approve');
  assert.equal(textOf(approve), 'Approve (3 to resolve)');
  assert.equal(approve.disabled, true);
  noJunk(root);
});

test('Approve is no longer in the header, so there is only one of it', async () => {
  const { root } = await open(`#/doc/${ID}`, () => ({ status: 200, body: makeDoc() }));
  const approves = findAll(root, (el) => el.tag === 'button' && textOf(el).startsWith('Approve'));
  assert.equal(approves.length, 1);
});

test('Next issue goes to each open item in order, wraps round, and shows its evidence', async () => {
  const { root } = await open(`#/doc/${ID}`, () => ({ status: 200, body: makeBusyDoc() }));
  const next = buttonWith(barOf(root), 'Next issue');
  assert.equal(next.disabled, false);
  const visit = () => { next.listeners.click[0](); return findAll(root, (el) => hasClass(el, 'field') && hasClass(el, 'active')).map((el) => textOf(el))[0] || ''; };
  assert.match(visit(), /Vessel/, 'first open item');
  assert.equal(FakeElement.lastFocused.attrs['aria-label'], 'Vessel', 'its input has focus');
  assert.equal(FakeElement.lastFocused.focusOptions.preventScroll, true, 'focus must not make the page jump on its own');
  assert.ok(rowFor(root, 'Vessel').scrolledIntoView, 'and it was scrolled into view');
  assert.match(visit(), /Port of loading/);
  assert.match(visit(), /Container number/);
  assert.equal(findAll(root, (el) => hasClass(el, 'box')).length, 1, 'the container number is highlighted on the page');
  assert.match(visit(), /Vessel/, 'wraps back to the first');
});

test('the N key does the same as Next issue, but never while typing or with a modifier key', async () => {
  const browser = await open(`#/doc/${ID}`, () => ({ status: 200, body: makeBusyDoc() }));
  const active = () => findAll(browser.root, (el) => hasClass(el, 'field') && hasClass(el, 'active')).map((el) => textOf(el))[0] || '';
  assert.equal(keydown(browser, 'n'), true);
  assert.match(active(), /Vessel/);
  assert.equal(keydown(browser, 'N'), true);
  assert.match(active(), /Port of loading/);
  assert.equal(keydown(browser, 'n', { target: { tagName: 'INPUT' } }), false, 'typing an n into a field must not jump');
  assert.equal(keydown(browser, 'n', { target: { tagName: 'TEXTAREA' } }), false);
  assert.equal(keydown(browser, 'n', { ctrlKey: true }), false, 'Ctrl+N belongs to the browser');
  assert.equal(keydown(browser, 'n', { metaKey: true }), false);
  assert.equal(keydown(browser, 'x'), false);
  assert.match(active(), /Port of loading/, 'none of those moved anything');
});

test('the N key does nothing on the list screen', async () => {
  const browser = await open('#/', (url) => (url === '/api/stats'
    ? { status: 200, body: { documents: 0, processing: 0, failed: 0, fastLane: 0, deepLane: 0, fastLaneRate: null, awaitingReview: 0, approved: 0 } }
    : { status: 200, body: { total: 0, documents: [] } }));
  assert.equal(keydown(browser, 'n'), false);
});

test('the N key stops working after leaving the document', async () => {
  const browser = await open(`#/doc/${ID}`, (url) => (url === '/api/stats'
    ? { status: 200, body: { documents: 0, processing: 0, failed: 0, fastLane: 0, deepLane: 0, fastLaneRate: null, awaitingReview: 0, approved: 0 } }
    : url.startsWith('/api/docs/') ? { status: 200, body: makeBusyDoc() } : { status: 200, body: { total: 0, documents: [] } }));
  assert.equal(keydown(browser, 'n'), true);
  browser.context.window.location.hash = '#/';
  browser.windowListeners.hashchange();
  await settle();
  assert.equal(keydown(browser, 'n'), false);
});

test('with nothing left to resolve, Next issue is off and Approve is ready', async () => {
  const doc = makeBusyDoc();
  doc.fields = doc.fields.map((f) => (f.status === 'review' || f.status === 'missing' ? { ...f, human: { action: 'confirmed', at: '2026-11-25T11:00:00Z', reason: 'checked' } } : f));
  const { root } = await open(`#/doc/${ID}`, () => ({ status: 200, body: doc }));
  const bar = barOf(root);
  assert.ok(textOf(bar).includes('All 4 flagged items resolved'));
  assert.equal(buttonWith(bar, 'Next issue').disabled, true);
  const approve = buttonWith(bar, 'Approve');
  assert.equal(textOf(approve), 'Approve');
  assert.equal(approve.disabled, false);
});

test('an approved document shows "Approved · locked" in the bar and offers no Next issue', async () => {
  const doc = makeDoc({ state: 'approved', approval: { at: '2026-11-25T12:00:00Z', hash: 'a'.repeat(64), by: 'ann' }, fields: makeDoc().fields.map((f) => ({ ...f, status: f.status === 'review' ? 'confirm' : f.status })) });
  const { root } = await open(`#/doc/${ID}`, () => ({ status: 200, body: doc }));
  const bar = barOf(root);
  assert.ok(textOf(bar).includes('Approved · locked'));
  assert.equal(buttonWith(bar, 'Next issue'), undefined);
  assert.equal(findAll(bar, (el) => el.tag === 'progress').length, 0);
  assert.equal(buttonWith(bar, 'Approve').disabled, true);
});

test('a document with nothing flagged says so instead of showing 0 of 0', async () => {
  const doc = makeDoc();
  doc.fields = doc.fields.map((f) => ({ ...f, status: 'confirm', human: null }));
  const { root } = await open(`#/doc/${ID}`, () => ({ status: 200, body: doc }));
  assert.ok(textOf(barOf(root)).includes('Nothing needs resolving'));
  assert.doesNotMatch(textOf(barOf(root)), /0 of 0/);
});

test('the bar is hidden while a document is still being read or when it failed', async () => {
  for (const extra of [{ state: 'processing', fields: [], pages: [], docType: 'unknown' }, { state: 'failed', error: 'Could not be read.', fields: [], pages: [], docType: 'unknown' }]) {
    const { root } = await open(`#/doc/${ID}`, () => ({ status: 200, body: makeDoc(extra) }));
    assert.equal(barOf(root).hidden, true, extra.state);
    assert.equal(textOf(barOf(root)).trim(), '');
  }
});

test('the filter narrows the fields to the ones that need a person, and back again', async () => {
  const { root } = await open(`#/doc/${ID}`, () => ({ status: 200, body: makeBusyDoc() }));
  const count = () => findAll(root, (el) => hasClass(el, 'field')).length;
  assert.equal(count(), 7);
  const filter = findAll(root, (el) => hasClass(el, 'filter'))[0];
  assert.ok(filter, 'the filter is offered');
  const toResolve = buttonWith(filter, 'To resolve');
  assert.equal(textOf(toResolve), 'To resolve (3)');
  assert.equal(buttonWith(filter, 'All fields').attrs['aria-pressed'], 'true');
  toResolve.listeners.click[0]();
  assert.equal(count(), 3);
  const labels = findAll(root, (el) => hasClass(el, 'field')).map((el) => textOf(el));
  assert.ok(labels.some((t) => t.includes('Vessel')) && labels.some((t) => t.includes('Port of loading')) && labels.some((t) => t.includes('Container number')));
  assert.equal(buttonWith(findAll(root, (el) => hasClass(el, 'filter'))[0], 'To resolve').attrs['aria-pressed'], 'true');
  buttonWith(findAll(root, (el) => hasClass(el, 'filter'))[0], 'All fields').listeners.click[0]();
  assert.equal(count(), 7);
  noJunk(root);
});

test('there is no filter when nothing needs resolving, and an approved document shows everything', async () => {
  const clean = makeDoc();
  clean.fields = clean.fields.map((f) => ({ ...f, status: 'confirm', human: null }));
  const a = await open(`#/doc/${ID}`, () => ({ status: 200, body: clean }));
  assert.equal(findAll(a.root, (el) => hasClass(el, 'filter')).length, 0);
  const approved = makeDoc({ state: 'approved', approval: { at: '2026-11-25T12:00:00Z', hash: 'b'.repeat(64), by: 'ann' } });
  const b = await open(`#/doc/${ID}`, () => ({ status: 200, body: approved }));
  assert.equal(findAll(b.root, (el) => hasClass(el, 'filter')).length, 0);
});

test('resolving the last open item while filtered falls back to showing all fields', async () => {
  let doc = makeBusyDoc();
  const browser = await open(`#/doc/${ID}`, (url, options) => {
    if (options.method === 'POST') {
      doc = { ...doc, revision: doc.revision + 1, fields: doc.fields.map((f) => (f.status === 'review' || f.status === 'missing' ? { ...f, human: { action: 'confirmed', at: '2026-11-25T11:00:00Z', reason: 'ok' } } : f)) };
      return { status: 200, body: {} };
    }
    return { status: 200, body: doc };
  });
  buttonWith(findAll(browser.root, (el) => hasClass(el, 'filter'))[0], 'To resolve').listeners.click[0]();
  assert.equal(findAll(browser.root, (el) => hasClass(el, 'field')).length, 3);
  buttonWith(rowFor(browser.root, 'Container number'), 'Accept as is').listeners.click[0]();
  await settle();
  assert.equal(findAll(browser.root, (el) => hasClass(el, 'field')).length, 7, 'nothing is left to filter, so everything shows again');
  noJunk(browser.root);
});

test('saving or accepting says so in a polite live region that survives the redraw', async () => {
  let doc = makeBusyDoc();
  const browser = await open(`#/doc/${ID}`, (url, options) => {
    if (options.method === 'POST') { doc = { ...doc, revision: doc.revision + 1 }; return { status: 200, body: {} }; }
    return { status: 200, body: doc };
  });
  const live = findAll(browser.root, (el) => el.attrs.role === 'status')[0];
  assert.ok(live, 'there is a status region');
  assert.equal(live.attrs['aria-live'], 'polite');
  assert.equal(textOf(live).trim(), '');
  const row = rowFor(browser.root, 'Vessel');
  const input = findAll(row, (el) => el.tag === 'input' && el.attrs['aria-label'] === 'Vessel')[0];
  input.value = 'MV ORIENT STAR';
  input.listeners.input[0]();
  buttonWith(row, 'Save correction').listeners.click[0]();
  await settle();
  assert.equal(findAll(browser.root, (el) => el.attrs.role === 'status')[0], live, 'the same element is kept, so assistive technology announces the change');
  assert.equal(textOf(live), 'Saved: Vessel');
  buttonWith(rowFor(browser.root, 'Container number'), 'Accept as is').listeners.click[0]();
  await settle();
  assert.equal(textOf(live), 'Accepted: Container number');
});

test('approving sends the revision, confirms it, and a refusal is shown', async () => {
  const doc = makeDoc();
  doc.fields = doc.fields.map((f) => ({ ...f, status: 'confirm', human: null }));
  let refuse = true;
  const browser = await open(`#/doc/${ID}`, (url, options) => {
    if (url === `/api/docs/${ID}/approve` && options.method === 'POST') return refuse ? { status: 409, body: { error: 'Someone else changed this document. Reload it.' } } : { status: 200, body: {} };
    return { status: 200, body: doc };
  });
  buttonWith(barOf(browser.root), 'Approve').listeners.click[0]();
  await settle();
  const post = browser.calls.find((c) => c.url === `/api/docs/${ID}/approve`);
  assert.deepEqual(JSON.parse(post.body), { expectedRevision: 1 });
  assert.ok(textOf(browser.root).includes('Someone else changed this document'));
  refuse = false;
  buttonWith(barOf(browser.root), 'Approve').listeners.click[0]();
  await settle();
  assert.ok(textOf(findAll(browser.root, (el) => el.attrs.role === 'status')[0]).includes('Approved'));
});

test('a conflict while saving a field shows the message after the screen redraws', async () => {
  const browser = await open(`#/doc/${ID}`, (url, options) => (options.method === 'POST'
    ? { status: 409, body: { error: 'This document was changed by someone else. The latest version is shown.' } }
    : { status: 200, body: makeBusyDoc() }));
  buttonWith(rowFor(browser.root, 'Container number'), 'Accept as is').listeners.click[0]();
  await settle();
  const banner = findAll(browser.root, (el) => hasClass(el, 'banner'))[0];
  assert.ok(textOf(banner).includes('changed by someone else'), 'the person can read why nothing was saved');
});

test('scrolling is instant, not animated, when the device asks for reduced motion', async () => {
  for (const [reduced, expected] of [[true, 'auto'], [false, 'smooth']]) {
    const browser = makeBrowser({ hash: `#/doc/${ID}`, routes: withMe(() => ({ status: 200, body: makeBusyDoc() })) });
    browser.context.window.matchMedia = (query) => ({ matches: reduced && /reduce/.test(query) });
    vm.runInNewContext(SCRIPT, browser.context);
    await settle();
    buttonWith(barOf(browser.root), 'Next issue').listeners.click[0]();
    assert.equal(rowFor(browser.root, 'Vessel').scrolledIntoView.behavior, expected, `reduced motion = ${reduced}`);
  }
});

test('the page publishes the pinned bar and viewer heights so focused fields can be kept clear of them', async () => {
  const props = {};
  const browser = makeBrowser({ hash: `#/doc/${ID}`, routes: withMe((url) => (url.startsWith('/api/docs/') ? { status: 200, body: makeBusyDoc() } : { status: 200, body: { total: 0, documents: [] } })) });
  browser.context.document.documentElement = { style: { setProperty: (name, value) => { props[name] = value; }, removeProperty: (name) => { delete props[name]; } } };
  vm.runInNewContext(SCRIPT, browser.context);
  await settle();
  assert.ok('--bar-height' in props && '--viewer-height' in props, JSON.stringify(props));
  assert.match(props['--bar-height'], /^\d+px$/);
  assert.match(props['--viewer-height'], /^\d+px$/);
  browser.context.window.location.hash = '#/';
  browser.windowListeners.hashchange();
  await settle();
  assert.deepEqual(Object.keys(props), [], 'the values are cleared when leaving the document, so other screens are unaffected');
});

test('the stylesheet pins the bar, keeps focus clear of pinned areas and honours reduced motion', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
  const rule = (selector) => { const m = css.match(new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`)); return m ? m[1] : ''; };
  assert.match(rule('.review-bar'), /position:\s*sticky/);
  assert.match(rule('.review-bar'), /bottom:\s*0/);
  assert.match(css, /scroll-padding-top/);
  assert.match(css, /scroll-padding-bottom:\s*calc\(var\(--bar-height/, 'clearance follows the real height of the bar');
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(css, /font-variant-numeric:\s*tabular-nums/);
  const phone = css.slice(css.indexOf('@media (max-width: 900px)'));
  assert.match(phone, /scroll-padding-top:\s*calc\([^;]*var\(--viewer-height/, 'the phone layout pins the page image, so clearance follows its real height');
});

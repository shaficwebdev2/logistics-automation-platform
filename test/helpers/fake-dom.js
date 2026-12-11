'use strict';

// A very small stand-in for the browser, enough to run public/app.js without a browser.
// It copies one browser behaviour that bites: passing null to append/replaceChildren
// inserts the text "null", so a test can catch that mistake.

class FakeNode {}
class FakeText extends FakeNode {
  constructor(text) { super(); this.text = text; }
}

class FakeElement extends FakeNode {
  constructor(tag) {
    super();
    this.tag = tag;
    this.children = [];
    this.attrs = {};
    this.listeners = {};
    this.style = {};
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.className = '';
    this.offsetTop = 0;
    this.offsetLeft = 0;
    this.offsetHeight = 0;
    const classes = new Set();
    this.classes = classes;
    this.classList = {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      toggle: (c, on) => { const want = on === undefined ? !classes.has(c) : on; if (want) classes.add(c); else classes.delete(c); return want; },
    };
  }
  static wrap(items) { return items.map((item) => (item instanceof FakeNode ? item : new FakeText(String(item)))); }
  append(...items) { this.children.push(...FakeElement.wrap(items)); }
  prepend(...items) { this.children.unshift(...FakeElement.wrap(items)); }
  replaceChildren(...items) { this.children = FakeElement.wrap(items); }
  setAttribute(name, value) { this.attrs[name] = String(value); if (name === 'class') this.className = String(value); }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  scrollTo() {}
  // Focus and scrolling are recorded so a test can check where "Next issue" sent the person.
  focus(options) { FakeElement.lastFocused = this; this.focusOptions = options; }
  scrollIntoView(options) { this.scrolledIntoView = options || {}; }
  get tagName() { return this.tag.toUpperCase(); }
  set textContent(value) { this.children = value === '' ? [] : [new FakeText(String(value))]; }
  get textContent() { return textOf(this); }
}

function textOf(node) {
  if (node instanceof FakeText) return node.text;
  return node.children.map(textOf).join(' ');
}

function walk(node, visit) {
  visit(node);
  if (node.children) node.children.forEach((child) => walk(child, visit));
}

const hasClass = (el, name) => el instanceof FakeElement && (el.className.split(/\s+/).includes(name) || el.classes.has(name));
const findAll = (root, predicate) => { const found = []; walk(root, (n) => { if (n instanceof FakeElement && predicate(n)) found.push(n); }); return found; };

// routes: function (url, options) -> { status, body }
function makeBrowser({ hash, routes }) {
  const byId = new Map();
  const getElement = (id) => { if (!byId.has(id)) byId.set(id, new FakeElement('div')); return byId.get(id); };
  const root = getElement('app');
  const calls = [];
  const windowListeners = {};
  const document = {
    getElementById: getElement,
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => new FakeText(String(text)),
  };
  const fetch = async (url, options = {}) => {
    calls.push({ url, method: options.method || 'GET', body: options.body });
    const { status, body } = routes(url, options);
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  const window = {
    location: { hash },
    scrollY: 0,
    scrollTo() {},
    addEventListener: (type, fn) => { windowListeners[type] = fn; },
  };
  return { root, getElement, calls, windowListeners, context: { document, window, Node: FakeNode, fetch, requestAnimationFrame: (fn) => fn(), setTimeout: () => 0, encodeURIComponent, console } };
}

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };

module.exports = { FakeElement, FakeText, textOf, walk, hasClass, findAll, makeBrowser, settle };

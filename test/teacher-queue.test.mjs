import assert from 'node:assert/strict';
import test from 'node:test';
import { render, teacherSessionQueue } from '../public/teacher.mjs';
import { loadLocalDraft, saveLocalDraft } from '../public/teacher-draft.mjs';

const today = '2026-12-09';
const sessions = [
  { id: 1, date: today, period: 10, state: 'awaiting_upload', subject: 'Data Structures', sectionName: 'Section A' },
  { id: 2, date: today, period: 2, state: 'in_review', subject: 'Data Structures', sectionName: 'Section A' },
  { id: 3, date: '2026-12-08', period: 1, state: 'awaiting_upload', subject: 'Digital Logic', sectionName: 'Section B' },
  { id: 4, date: '2026-12-12', period: 1, state: 'awaiting_upload', subject: 'Digital Logic', sectionName: 'Section B' },
  { id: 5, date: '2026-12-10', period: 1, state: 'in_review', subject: 'Digital Logic', sectionName: 'Section A' },
  { id: 6, date: today, period: 4, state: 'published', subject: 'Data Structures', sectionName: 'Section A' },
  { id: 7, date: '2026-12-10', period: 4, state: 'cancelled', subject: 'Digital Logic', sectionName: 'Section A' },
];
const queue = (options) => teacherSessionQueue(sessions, today, options).map(session => session.id);

test('teacher queues keep due, upcoming, and closed classes distinct', () => {
  assert.deepEqual(queue(), [2, 1, 3]);
  assert.deepEqual(queue({ queue: 'upcoming' }), [5, 4]);
  assert.deepEqual(queue({ queue: 'closed' }), [7, 6]);
  assert.deepEqual(queue({ queue: 'all' }), [4, 5, 7, 2, 6, 1, 3]);
  assert.deepEqual(sessions.map(session => session.id), [1, 2, 3, 4, 5, 6, 7]);
});

test('teacher queue search combines section, subject, and status filters', () => {
  assert.deepEqual(queue({ queue: 'all', search: '  SECTION A ', subject: 'Data Structures', state: 'in_review' }), [2]);
  assert.deepEqual(queue({ queue: 'upcoming', search: '12-10', section: 'Section A', subject: 'Digital Logic' }), [5]);
  assert.deepEqual(queue({ queue: 'due', section: 'Section B', state: 'published' }), []);
});

// The editor is driven through render(), real listeners, and the same element builder
// as the portal. Model only the DOM APIs used here, including focus and event bubbling.
class Element extends EventTarget {
  constructor(tag, ownerDocument) {
    super();
    this.tagName = tag.toUpperCase();
    this.ownerDocument = ownerDocument;
    this.childNodes = [];
    this.attrs = new Map();
    this.dataset = {};
    this.parentElement = null;
    this.hidden = this.disabled = false;
  }

  get parentNode() { return this.parentElement; }
  get children() { return this.childNodes.filter(node => node instanceof Element); }
  get firstElementChild() { return this.children[0]; }
  get options() { return this.children; }
  get selectedIndex() { return this.options.findIndex(option => option.value === this.value); }
  get tHead() { return this.querySelector('thead'); }
  get tBodies() { return this.children.filter(child => child.tagName === 'TBODY'); }
  get rows() { return this.children; }
  get cells() { return this.children; }
  get cellIndex() { return this.parentElement.cells.indexOf(this); }
  get value() { return this._value ?? (this.tagName === 'SELECT' ? this.options[0]?.value : '') ?? ''; }
  set value(value) { this._value = String(value); }
  get textContent() { return this.childNodes.map(node => node.textContent ?? node).join(''); }
  set textContent(value) { this.replaceChildren(String(value)); }

  setAttribute(name, value) {
    this.attrs.set(name, String(value));
    if (name === 'hidden' || name === 'disabled') this[name] = true;
    if (name === 'id' || name === 'value') this[name] = String(value);
    if (name.startsWith('data-')) {
      this.dataset[name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(value);
    }
    assert.doesNotMatch(name, /^(?:on|style$)/i, 'no inline handler or style attributes');
  }

  getAttribute(name) { return this.attrs.get(name) ?? null; }
  removeAttribute(name) { this.attrs.delete(name); }

  append(...nodes) {
    for (const node of nodes) {
      if (node instanceof Element) {
        node.remove();
        node.parentElement = this;
      }
      this.childNodes.push(node);
    }
  }

  replaceChildren(...nodes) {
    for (const node of this.children) node.parentElement = null;
    this.childNodes = [];
    this.append(...nodes);
  }

  remove() {
    if (!this.parentElement) return;
    const siblings = this.parentElement.childNodes;
    siblings.splice(siblings.indexOf(this), 1);
    this.parentElement = null;
  }

  after(node) {
    const parent = this.parentElement;
    parent.childNodes.splice(parent.childNodes.indexOf(this) + 1, 0, node);
    node.parentElement = parent;
  }

  prepend(node) { this.append(node); this.childNodes.unshift(this.childNodes.pop()); }

  matches(selectors) {
    return selectors.split(/,\s*/).some(selector => {
      if (selector === 'button:not(.teacher-mark)') return this.tagName === 'BUTTON' && !this.matches('.teacher-mark');
      if (selector === '[hidden]') return this.hidden;
      if (selector.startsWith('.')) return (this.getAttribute('class') ?? '').split(' ').includes(selector.slice(1));
      const match = /^([\w-]+)?(?:\[([\w-]+)(?:="([^"]*)")?\])?$/.exec(selector);
      assert.ok(match, 'unsupported fixture selector ' + selector);
      const [, tag, attr, value] = match;
      return (!tag || this.tagName === tag.toUpperCase()) &&
        (!attr || (value === undefined ? this.attrs.has(attr) : this.getAttribute(attr) === value));
    });
  }

  querySelectorAll(selector) {
    return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
  }

  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null; }
  contains(node) { return !!node && (node === this || this.contains(node.parentElement)); }
  scrollIntoView() {}
  focus() {
    this.ownerDocument.activeElement = this;
    this.emit('focusin');
  }
  emit(type, props = {}) {
    const event = Object.assign(new Event(type, { cancelable: true, bubbles: true }), props);
    // EventTarget dispatches at a single node. Preserve the originating target along the path.
    Object.defineProperty(event, 'target', { value: this });
    for (let node = this; node; node = node.parentElement) node.dispatchEvent(event);
    return event;
  }
}

const settle = () => new Promise(resolve => setImmediate(resolve));

function installGlobal(t, name, value) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete globalThis[name];
  });
}

// A request completes before its transaction; clone persisted values like IndexedDB.
function memoryDatabase() {
  const records = new Map();
  function read(result) {
    const request = { result: structuredClone(result) };
    queueMicrotask(() => request.onsuccess());
    return request;
  }
  return {
    open() {
      const db = {
        close() {},
        transaction() {
          const tx = { objectStore: () => ({
            put: item => records.set(item.key, structuredClone(item)),
            get: key => read(records.get(key)),
            delete: key => records.delete(key),
            openCursor() {
              const entries = [...records.values()][Symbol.iterator]();
              const request = {};
              function advance() {
                const { value } = entries.next();
                request.result = value ? { value, delete: () => records.delete(value.key), continue: advance } : null;
                request.onsuccess();
              }
              queueMicrotask(advance);
              return request;
            },
          }) };
          queueMicrotask(() => queueMicrotask(() => tx.oncomplete()));
          return tx;
        },
      };
      const request = { result: db };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  };
}

const teacher = { id: 24, username: 'staff', role: 'teacher' };
const register = {
  id: 37, sectionId: 2, sectionName: 'Section A', subject: 'Logic', date: '2020-01-09', period: 1,
  state: 'in_review', version: 3, marks: [], review: [], history: [], annotations: {}, photo: null, photoCorners: null,
  roster: [{ id: 1, rollNumber: '10', name: 'Bea' }, { id: 2, rollNumber: '2', name: 'Zoe' },
    { id: 3, rollNumber: '21', name: 'Ada' }],
};
const mark = (studentId, status) => ({ studentId, status });

async function desk(t, { detail = structuredClone(register), routes = {}, portal = false, now = Date.now() } = {}) {
  const document = new EventTarget();
  document.createElement = tag => new Element(tag, document);
  document.body = document.createElement('body');
  document.activeElement = document.body;
  const nodes = new Map();
  function add(tag, id, parent = document.body) {
    const node = document.createElement(tag);
    node.setAttribute('id', id);
    parent.append(node);
    nodes.set(id, node);
    return node;
  }
  document.getElementById = id => nodes.get(id);
  document.querySelector = selector => document.body.querySelector(selector);
  const header = add('header', 'header');
  header.setAttribute('class', 'site-header');
  add('strong', 'account-username', header);
  add('small', 'account-role', header);
  add('img', 'account-avatar', header);
  const mailbox = add('button', 'mailbox-toggle', header);
  add('span', 'mailbox-badge', mailbox);
  add('section', 'mailbox-panel');
  add('button', 'logout', header);
  const landing = add('section', 'landing');
  const login = add('form', 'login-form', landing);
  login.elements = { username: add('input', 'username', login), password: add('input', 'password', login) };
  login.elements.password.select = () => {};
  login.reset = () => { for (const input of Object.values(login.elements)) input.value = ''; };
  add('button', 'submit', login).setAttribute('type', 'submit');
  add('button', 'password-toggle', login);
  add('p', 'login-notice', login);
  const workspace = add('section', 'workspace');
  for (const id of ['portal-title', 'portal-description', 'portal-role', 'portal-nav', 'notice']) add('div', id, workspace);
  const root = add('div', 'portal', workspace);

  const window = new EventTarget();
  window.confirm = () => false;
  document.defaultView = window;
  let controller = new AbortController();
  t.after(() => { controller.abort(); window.dispatchEvent(new Event('pagehide')); });
  installGlobal(t, 'indexedDB', memoryDatabase());
  installGlobal(t, 'document', document);
  installGlobal(t, 'window', window);
  installGlobal(t, 'Node', Element);
  installGlobal(t, 'location', { pathname: portal ? '/' : '/fixture' });
  const preferences = new Map();
  installGlobal(t, 'localStorage', { getItem: key => preferences.get(key), setItem: (key, value) => preferences.set(key, value) });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now });

  const calls = [];
  const path = '/api/sessions/' + detail.id;
  const api = async (url, { method = 'GET', body } = {}) => {
    calls.push({ url, method, body: structuredClone(body) });
    if (Object.hasOwn(routes, method + ' ' + url)) return routes[method + ' ' + url](body);
    if (url === '/api/me') return teacher;
    if (url === '/api/mail') return { messages: [], unreadCount: 0 };
    if (url === '/api/sessions') return [{ ...detail }];
    if (url === '/api/corrections') return [];
    if (url === path && method === 'GET') return detail;
    if (url === path && method === 'PUT') {
      const state = body.publish ? 'published' : 'in_review';
      const history = body.publish ? [...detail.history, { ...body, action: 'publish', createdAt: detail.date }] : detail.history;
      detail = { ...detail, ...body, version: body.version + 1, state, history };
      return detail;
    }
    throw new Error('Unexpected fixture request ' + method + ' ' + url);
  };

  if (portal) {
    installGlobal(t, 'fetch', async (url, options) => {
      const headers = { 'Content-Type': 'application/json' };
      try {
        const result = await api(url, { ...options, body: options.body && JSON.parse(options.body) });
        return Response.json(result);
      } catch (error) {
        return new Response(JSON.stringify({ error: error.message }), { status: error.status ?? 500, headers });
      }
    });
    installGlobal(t, 'FormData', class {
      constructor(form) { this.inputs = form.elements; }
      get(name) { return this.inputs[name].value; }
    });
  }
  const { h } = await import('../public/app.mjs?desk=' + encodeURIComponent(t.name));
  const notices = [];
  const mount = () => render({ h, root, api, signal: controller.signal, user: teacher, notify: message => notices.push(message) });
  async function reload() {
    controller.abort();
    controller = new AbortController();
    await mount();
  }
  if (!portal) await mount();
  await settle();
  return { root, calls, notices, path, document, nodes, reload, puts: () => calls.filter(call => call.method === 'PUT') };
}

function button(scope, label) {
  const found = scope.querySelectorAll('button').find(node => node.textContent === label);
  assert.ok(found, 'expected button ' + label);
  return found;
}
function click(control) {
  assert.ok(control && !control.disabled && !control.closest('[hidden]') && !control.closest('fieldset')?.disabled,
    'expected an enabled, visible control');
  control.focus();
  control.emit('click');
}
function change(control, value) {
  control.value = value;
  control.emit(control.tagName === 'SELECT' ? 'change' : 'input');
}
async function openRegister(d) {
  click(button(d.root, 'All classes'));
  click(d.root.querySelector('[data-session-id="37"]'));
  await settle();
  assert.ok(d.root.querySelector('.teacher-editor-fields'), d.notices.join(' '));
}
const rosterRows = root => root.querySelector('[aria-label="Student attendance marks"]').querySelector('tbody').rows;
const rowMarks = root => rosterRows(root).map(row => row.dataset.mark);
const activeRoll = root => rosterRows(root).find(row => row.dataset.activeRow)?.cells[0].textContent;
function choose(row, label) { click(button(row, label)); }

test('a slower register response cannot replace the most recently selected class', async t => {
  const first = { ...register, subject: 'First class' };
  const second = { ...register, id: 38, subject: 'Second class', date: '2026-12-31' };
  let resolveFirst;
  const pendingFirst = new Promise(resolve => { resolveFirst = resolve; });
  const d = await desk(t, { routes: {
    'GET /api/sessions': () => [first, second],
    'GET /api/sessions/37': () => pendingFirst,
    'GET /api/sessions/38': () => second,
  } });
  click(button(d.root, 'All classes'));
  click(d.root.querySelector('[data-session-id="37"]'));
  click(d.root.querySelector('[data-session-id="38"]'));
  await settle();
  resolveFirst(first);
  await settle();
  assert.match(d.root.querySelector('.teacher-editor-fields').parentNode.textContent, /Second class/);
  choose(rosterRows(d.root)[0], 'P');
  click(button(d.root, 'Save draft'));
  await settle();
  assert.deepEqual(d.puts().map(call => call.url), ['/api/sessions/38']);
});

test('queue refresh follows local midnight and preserves a dated search', async t => {
  const d = await desk(t, { detail: { ...register, date: '2026-12-31' }, now: new Date(2026, 11, 30, 23, 59) });
  const search = d.root.querySelector('input[type="search"]');
  assert.match(d.root.querySelector('.teacher-brief').textContent, /Next scheduled class/);
  change(search, '2026-12-30');
  t.mock.timers.tick(60000);
  click(button(d.root, 'Needs attendance'));
  assert.equal(search.value, '2026-12-30');
  assert.match(d.root.querySelector('.teacher-today').textContent, /Logic/);
  assert.equal(d.root.querySelector('.teacher-today').hidden, false);
  assert.equal(d.root.querySelector('.teacher-queue-rows').textContent, '');
  change(search, '');
  assert.match(d.root.querySelector('.teacher-queue-rows').textContent, /Today/);
  assert.doesNotMatch(d.root.querySelector('.teacher-brief').textContent, /Next scheduled class/);
  assert.deepEqual(d.puts(), []);
});

test('a failed queue still allows a pending correction to open its register', async t => {
  const d = await desk(t, { routes: {
    'GET /api/sessions': () => { throw new Error('Sessions unavailable'); },
    'GET /api/corrections': () => [{ id: 5, sessionId: 37, studentId: 1, state: 'pending', studentName: 'Bea',
      rollNumber: '10', date: register.date, period: 1, createdAt: register.date, subject: 'Logic', reason: 'Please review.' }],
  } });
  assert.match(d.root.querySelector('[role="alert"]').textContent, /Sessions unavailable/);
  const tabs = d.root.querySelector('nav').children;
  assert.deepEqual(tabs.map(node => node.textContent), ['Register queue', 'My classes', 'Correction inbox1']);
  click(tabs[2]);
  assert.deepEqual(tabs.map(node => d.root.querySelector('[id="' + node.getAttribute('aria-controls') + '"]').hidden), [true, true, false]);
  const inbox = d.root.querySelector('.correction-inbox');
  assert.match(inbox.textContent, /Please review/);
  click(button(inbox, 'Open register'));
  await settle();
  assert.deepEqual(rowMarks(d.root), ['unmarked', 'unmarked', 'unmarked']);
});

test('a failed corrections feed leaves attendance editable and draft saving available', async t => {
  const d = await desk(t, { routes: { 'GET /api/corrections': () => { throw new Error('Inbox unavailable'); } } });
  assert.match(d.root.querySelector('.correction-inbox').textContent, /Inbox unavailable/);
  await openRegister(d);
  choose(rosterRows(d.root)[0], 'P');
  click(button(d.root, 'Save draft'));
  await settle();
  assert.deepEqual(d.puts().map(({ url, body }) => [url, body.publish, body.marks]), [[d.path, false, [mark(1, 'present')]]]);
});

test('My classes lazily loads the report, labels its table, and opens the chosen matrix period', async t => {
  const assignment = { subject: 'Logic', sectionName: 'Section A', assignmentId: 6 };
  const d = await desk(t, { routes: {
    'GET /api/teacher/classes': () => ({ classes: [assignment] }),
    'GET /api/teacher/classes/6': () => ({ assignment, students: [{ studentId: 1, rollNumber: '10', name: 'Bea' }],
      sessions: [{ id: 73, date: '2020-01-08', period: 3 }, register] }),
    'GET /api/sessions/73': () => ({ ...structuredClone(register), id: 73, subject: 'Earlier period' }),
  } });
  assert.ok(!d.calls.some(call => call.url.startsWith('/api/teacher/classes')));
  click(button(d.root, 'My classes'));
  await settle();
  const classes = d.root.querySelector('.teacher-classes');
  assert.equal(classes.hidden, false);
  assert.equal(classes.querySelector('td').dataset.label, 'Students');
  click(button(classes, 'Open'));
  await settle();
  assert.match(classes.textContent, /Bea/);
  click(button(classes, 'Semester register'));
  click(button(classes, '2020-01-08 · P3'));
  await settle();
  assert.equal(d.root.querySelector('.teacher-editor-heading').querySelector('h2').textContent, 'Earlier period');
  assert.equal(d.calls.at(-1).url, '/api/sessions/73');
  click(button(d.root, 'Back to sessions'));
  await settle();
  assert.equal(d.root.querySelector('.teacher-classes').hidden, false);
});

test('one-tap P/A/E, Clear and counted bulk present update only eligible rows', async t => {
  const d = await desk(t, { detail: { ...structuredClone(register), review: [3] } });
  await openRegister(d);
  const [row] = rosterRows(d.root);
  for (const [label, status] of [['P', 'present'], ['A', 'absent'], ['E', 'excused'], ['Clear', 'unmarked']]) {
    choose(row, label);
    assert.equal(row.dataset.mark, status);
    assert.deepEqual(row.querySelectorAll('.teacher-mark').filter(b => b.getAttribute('aria-pressed') === 'true')
      .map(b => b.textContent), [label]);
  }
  choose(row, 'A');
  click(button(d.root, 'Mark 1 remaining students present'));
  assert.deepEqual(rowMarks(d.root), ['absent', 'present', 'unmarked']);
  assert.equal(button(d.root, 'Mark 0 remaining students present').disabled, true);
  assert.equal(button(d.root, 'Publish attendance').disabled, true);
});

test('rapid roll preview leaves marks intact, then applies and undoes all changes together', async t => {
  const d = await desk(t, { detail: { ...structuredClone(register), marks: [mark(1, 'excused'), mark(3, 'absent')], review: [2] } });
  await openRegister(d);
  const rapid = d.root.querySelector('.teacher-rapid-entry');
  change(rapid.querySelector('textarea'), '10, 2 21\n10 missing');
  const preview = rapid.querySelector('.teacher-rapid-preview').textContent;
  for (const expected of ['Excused → Absent', 'Replaces excused', 'Flagged', 'Unchanged', 'Duplicate rolls ignored: 10', 'Unknown rolls ignored: missing']) {
    assert.ok(preview.includes(expected), expected);
  }
  assert.deepEqual(rowMarks(d.root), ['excused', 'unmarked', 'absent']);
  click(button(rapid, 'Apply 2 changes'));
  assert.deepEqual(rowMarks(d.root), ['absent', 'absent', 'absent']);
  assert.equal(button(d.root, 'Publish attendance').disabled, false);
  click(button(d.root, 'Undo'));
  assert.deepEqual(rowMarks(d.root), ['excused', 'unmarked', 'absent']);
  assert.ok(button(d.root, '1 flagged row — Review next'));
  assert.equal(button(d.root, 'Undo').disabled, true);
});

test('all sort modes reorder displayed rows while preserving scanner order', async t => {
  const detail = { ...structuredClone(register), marks: [mark(1, 'absent'), mark(2, 'present'), mark(3, 'excused')] };
  Object.freeze(detail.roster);
  const d = await desk(t, { detail });
  await openRegister(d);
  const sort = d.root.querySelector('.teacher-roster-filters').querySelectorAll('select').at(-1);
  for (const [mode, expected] of [['roll', ['2', '10', '21']], ['name', ['21', '10', '2']],
    ['status', ['10', '21', '2']], ['original', ['10', '2', '21']]]) {
    change(sort, mode);
    assert.deepEqual(rosterRows(d.root).map(row => row.cells[0].textContent), expected);
    assert.deepEqual(detail.roster.map(s => s.rollNumber), ['10', '2', '21']);
  }
});

test('status sort stays in effect when a displayed mark changes', async t => {
  const d = await desk(t, { detail: { ...structuredClone(register), marks: [mark(1, 'absent'), mark(2, 'present'), mark(3, 'excused')] } });
  await openRegister(d);
  change(d.root.querySelector('.teacher-roster-filters').querySelectorAll('select').at(-1), 'status');
  choose(rosterRows(d.root).at(-1), 'Clear');
  assert.deepEqual(rowMarks(d.root), ['unmarked', 'absent', 'excused']);
});

test('keyboard marking advances the active row, arrows navigate, and typing bypasses all register shortcuts', async t => {
  const d = await desk(t);
  await openRegister(d);
  const key = (value, props) => d.document.activeElement.emit('keydown', { key: value, ...props }).defaultPrevented;
  assert.equal(activeRoll(d.root), '10');
  assert.ok(key('P'));
  assert.equal(activeRoll(d.root), '2');
  assert.ok(key('a'));
  assert.equal(activeRoll(d.root), '21');
  assert.ok(key('e'));
  assert.deepEqual(rowMarks(d.root), ['present', 'absent', 'excused']);
  assert.ok(key('ArrowUp'));
  assert.equal(activeRoll(d.root), '2');
  assert.ok(key('Backspace'));
  assert.deepEqual(rowMarks(d.root), ['present', 'unmarked', 'excused']);
  assert.ok(key('z', { ctrlKey: true }));
  assert.ok(key('ArrowDown'));
  assert.equal(activeRoll(d.root), '21');

  const search = d.root.querySelector('.teacher-roster-filters').querySelector('input');
  for (const input of [search, d.root.querySelector('.teacher-rapid-entry').querySelector('textarea')]) {
    input.focus();
    for (const value of ['P', 'A', 'E', 'ArrowUp', 'ArrowDown', 'Backspace', 'z', 's']) {
      assert.equal(key(value, { ctrlKey: ['z', 's'].includes(value) }), false, value + ' while typing');
    }
    assert.equal(d.document.activeElement, input);
    assert.equal(activeRoll(d.root), '21');
    assert.deepEqual(rowMarks(d.root), ['present', 'absent', 'excused']);
  }
  assert.deepEqual(d.puts(), []);
  button(rosterRows(d.root)[2], 'E').focus();
  assert.ok(key('s', { ctrlKey: true }));
  await settle();
  assert.deepEqual(d.puts().map(c => c.body.marks), [[mark(1, 'present'), mark(2, 'absent'), mark(3, 'excused')]]);
});

function publishedRegister() {
  const marks = [mark(1, 'present'), mark(2, 'present'), mark(3, 'present')];
  return { ...structuredClone(register), state: 'published', marks,
    history: [{ action: 'publish', marks: structuredClone(marks), createdAt: register.date, version: 3 }] };
}

test('collapsed publication snapshots defer rendering large historical rosters', async t => {
  const roster = Array.from({ length: 120 }, (_, i) => ({ id: i + 1, rollNumber: String(i + 1), name: 'Synthetic ' + (i + 1) }));
  const marks = roster.map(({ id }) => mark(id, 'present'));
  const history = Array.from({ length: 10 }, (_, i) => ({
    action: 'publish', marks, createdAt: register.date, version: i + 1,
    annotations: { 1: { flag: 'verify', note: 'Snapshot ' + (i + 1) } },
  }));
  const d = await desk(t, { detail: { ...publishedRegister(), roster, marks, history, version: 10 } });
  await openRegister(d);
  const panel = d.root.querySelector('.teacher-history');
  assert.equal(panel.querySelectorAll('li').length, 0);
  const snapshot = panel.querySelectorAll('details')[1];
  snapshot.open = true;
  snapshot.emit('toggle');
  const rows = snapshot.querySelectorAll('li');
  assert.equal(rows.length, 120);
  assert.match(rows[0].textContent, /Synthetic 1.*Present.*Snapshot 10/);
  snapshot.emit('toggle');
  assert.equal(snapshot.querySelector('li'), rows[0]);
});

test('correction blockers focus the right student or reason, and publishing sends notes and the reviewed diff', async t => {
  const detail = { ...publishedRegister(), state: 'in_review', marks: [mark(1, 'present'), mark(3, 'excused')], review: [1] };
  const d = await desk(t, { detail });
  await openRegister(d);
  const blockers = d.root.querySelector('.teacher-blockers');
  const publish = button(d.root, 'Publish correction');
  const [bea, zoe] = rosterRows(d.root);
  assert.equal(publish.disabled, true);
  click(button(blockers, '1 student unmarked — Show'));
  assert.equal(activeRoll(d.root), '2');
  assert.ok(zoe.contains(d.document.activeElement));
  choose(zoe, 'A');
  click(button(blockers, '1 flagged row — Review next'));
  assert.ok(bea.contains(d.document.activeElement));
  click(button(bea, 'Confirm mark'));
  click(button(blockers, 'Enter a correction reason'));
  const reason = d.document.activeElement;
  assert.equal(reason.tagName, 'TEXTAREA');
  change(reason, '  Rechecked paper register  ');
  const summary = d.root.querySelector('.teacher-exceptions');
  assert.match(summary.textContent, /1 present · 1 absent · 1 excused/);
  assert.deepEqual(summary.querySelector('.teacher-diff').children.map(li => li.textContent),
    ['2 · Zoe · Present → Absent', '21 · Ada · Present → Excused']);
  click(button(summary, '2'));
  assert.ok(zoe.contains(d.document.activeElement));
  change(zoe.querySelector('select'), 'verify');
  change(zoe.querySelector('textarea'), 'See signed staff register');
  click(publish);
  await settle();
  assert.equal(d.puts().length, 1);
  const [{ body, url }] = d.puts();
  assert.equal(url, d.path);
  assert.equal(body.publish, true);
  assert.equal(body.version, 3);
  assert.deepEqual(body.review, []);
  assert.equal(body.reason, 'Rechecked paper register');
  assert.deepEqual(body.annotations, { 2: { flag: 'verify', note: 'See signed staff register' } });
  assert.deepEqual(body.marks.toSorted((a, b) => a.studentId - b.studentId), [mark(1, 'present'), mark(2, 'absent'), mark(3, 'excused')]);
  assert.equal(d.root.querySelector('.teacher-completion').hidden, false);
});

test('completion navigation honors the latest next-class choice even when an earlier request resolves first', async t => {
  const nextClass = { ...register, id: 38, sectionId: 3, sectionName: 'Section B', subject: 'Next class', date: '2026-12-31' };
  const nextPeriod = { ...register, id: 39, period: 2, subject: 'Next period' };
  let resolveClass, resolvePeriod;
  const pendingClass = new Promise(resolve => { resolveClass = resolve; });
  const pendingPeriod = new Promise(resolve => { resolvePeriod = resolve; });
  const d = await desk(t, { now: Date.parse('2026-12-31T12:00:00Z'), routes: {
    'GET /api/sessions': () => structuredClone([register, nextClass, nextPeriod]),
    'GET /api/sessions/38': () => pendingClass,
    'GET /api/sessions/39': () => pendingPeriod,
  } });
  await openRegister(d);
  choose(rosterRows(d.root)[0], 'P');
  choose(rosterRows(d.root)[1], 'A');
  choose(rosterRows(d.root)[2], 'E');
  click(button(d.root, 'Publish attendance'));
  await settle();
  click(button(d.root, 'Open next class'));
  click(button(d.root, 'Open next period for this section'));
  resolveClass(nextClass);
  await settle();
  assert.equal(d.root.querySelector('.teacher-completion').hidden, false, 'a superseded request must not leave the published register');
  resolvePeriod(nextPeriod);
  await settle();
  assert.match(d.root.querySelector('.teacher-editor-fields').parentNode.textContent, /Next period/);
  choose(rosterRows(d.root)[0], 'P');
  // The target is verified through the actual Save draft action, rather than heading text alone.
  click(button(d.root, 'Save draft'));
  await settle();
  assert.deepEqual(d.puts().map(call => call.url), ['/api/sessions/37', '/api/sessions/39']);
});

test('editing the published register invalidates navigation pending from its completion view', async t => {
  const next = { ...register, id: 38, subject: 'Next class', date: '2026-12-31' };
  let resolveNext;
  const pending = new Promise(resolve => { resolveNext = resolve; });
  const d = await desk(t, { now: Date.parse('2026-12-31T12:00:00Z'), routes: {
    'GET /api/sessions': () => structuredClone([register, next]),
    'GET /api/sessions/38': () => pending,
  } });
  await openRegister(d);
  for (const row of rosterRows(d.root)) choose(row, 'P');
  click(button(d.root, 'Publish attendance'));
  await settle();
  click(button(d.root, 'Open next class'));
  const row = rosterRows(d.root)[0];
  choose(row, 'A');
  let prompts = 0;
  window.confirm = () => { prompts++; return true; };
  resolveNext(next);
  await settle();
  assert.equal(prompts, 0, 'a completed stale navigation must not ask to discard newer edits');
  assert.ok(d.root.querySelector('.teacher-editor-fields').contains(row));
  click(button(d.root, 'Save draft'));
  await settle();
  assert.deepEqual(d.puts().map(call => call.url), ['/api/sessions/37', '/api/sessions/37']);
  assert.equal(d.puts()[1].body.marks.find(mark => mark.studentId === 1).status, 'absent');
});

test('a stale completion-navigation error is not reported after a newer class opens', async t => {
  const nextClass = { ...register, id: 38, sectionId: 3, sectionName: 'Section B', subject: 'Next class', date: '2026-12-31' };
  const nextPeriod = { ...register, id: 39, period: 2, subject: 'Next period' };
  let rejectClass;
  const pending = new Promise((_, reject) => { rejectClass = reject; });
  const d = await desk(t, { now: Date.parse('2026-12-31T12:00:00Z'), routes: {
    'GET /api/sessions': () => structuredClone([register, nextClass, nextPeriod]),
    'GET /api/sessions/38': () => pending,
    'GET /api/sessions/39': () => structuredClone(nextPeriod),
  } });
  await openRegister(d);
  for (const row of rosterRows(d.root)) choose(row, 'P');
  click(button(d.root, 'Publish attendance'));
  await settle();
  click(button(d.root, 'Open next class'));
  click(button(d.root, 'Open next period for this section'));
  await settle();
  rejectClass(new Error('Late next-class response failed'));
  await settle();
  assert.match(d.root.querySelector('.teacher-editor-fields').parentNode.textContent, /Next period/);
  assert.ok(!d.notices.includes('Late next-class response failed'));
});

test('restored current-version marks wait for manual review before autosave resumes', async t => {
  const d = await desk(t);
  const local = { baseVersion: register.version, marks: [mark(1, 'absent')], review: [], annotations: {} };
  assert.ok(await saveLocalDraft(teacher.id, 37, local));
  await openRegister(d);
  click(button(d.root, 'Restore local edits'));
  t.mock.timers.tick(6000);
  await settle();
  assert.equal(d.puts().length, 0);
  assert.deepEqual((await loadLocalDraft(teacher.id, 37)).marks, local.marks);
  choose(rosterRows(d.root)[0], 'P');
  t.mock.timers.tick(6000);
  await settle();
  assert.equal(d.puts().length, 0);
  click(button(d.root, 'Save draft'));
  await settle();
  assert.deepEqual(d.puts()[0].body.marks, [mark(1, 'present')]);
  choose(rosterRows(d.root)[0], 'A');
  t.mock.timers.tick(6000);
  await settle();
  assert.equal(d.puts().length, 2);
  assert.equal(d.puts()[1].body.publish, false);
});

for (const action of ['restore and save', 'discard']) {
  test('IndexedDB recovery offers device edits on reopen: ' + action, async t => {
    const d = await desk(t);
    const local = { baseVersion: 2, marks: [mark(1, 'absent')], review: [1], annotations: { 1: { flag: 'late', note: 'Bus delay' } } };
    assert.ok(await saveLocalDraft(teacher.id, 37, local));
    await openRegister(d);
    const recovery = d.root.querySelector('.teacher-recovery');
    assert.equal(recovery.hidden, false);
    assert.match(recovery.textContent, /version has changed/i);
    assert.equal(button(d.root, 'Save draft').disabled, true);
    if (action === 'discard') {
      click(button(recovery, 'Discard'));
      assert.deepEqual(rowMarks(d.root), ['unmarked', 'unmarked', 'unmarked']);
      assert.deepEqual(d.puts(), []);
    } else {
      click(button(recovery, 'Restore local edits'));
      assert.deepEqual(rowMarks(d.root), ['absent', 'unmarked', 'unmarked']);
      t.mock.timers.tick(6000);
      await settle();
      assert.deepEqual(d.puts(), [], 'a version mismatch requires manual review');
      click(button(d.root, 'Save draft'));
      await settle();
      assert.deepEqual(d.puts()[0].body, { version: 3, publish: false, marks: local.marks, review: local.review, annotations: local.annotations });
    }
    assert.equal(recovery.hidden, true);
    await settle();
    assert.equal(await loadLocalDraft(teacher.id, 37), null);
    click(button(d.root, 'Back to sessions'));
    await settle();
    await openRegister(d);
    assert.equal(d.root.querySelector('.teacher-recovery').hidden, true);
  });
}

test('discarding a recovery preview preserves a draft written by another tab', async t => {
  const d = await desk(t);
  const local = { baseVersion: 3, marks: [mark(1, 'absent')], review: [], annotations: {}, savedAt: Date.now() };
  await saveLocalDraft(teacher.id, 37, local);
  await openRegister(d);
  const recovery = d.root.querySelector('.teacher-recovery');
  assert.equal(recovery.hidden, false);
  const otherTab = { ...local, marks: [mark(2, 'excused')] };
  await saveLocalDraft(teacher.id, 37, otherTab);
  click(button(recovery, 'Discard'));
  await settle();
  assert.deepEqual(await loadLocalDraft(teacher.id, 37), otherTab);
  assert.deepEqual(d.puts(), []);
});

test('stale recovery shows which saved attendance the device draft would replace', async t => {
  const d = await desk(t, { detail: { ...structuredClone(register), marks: [mark(2, 'present')], review: [2],
    annotations: { 2: { flag: 'verify', note: 'Checked against paper register' } } } });
  await saveLocalDraft(teacher.id, 37, { baseVersion: 2, marks: [mark(1, 'absent')], review: [], annotations: {} });
  await openRegister(d);
  const recovery = d.root.querySelector('.teacher-recovery');
  assert.match(recovery.textContent, /Present.*Unmarked/);
  assert.match(recovery.textContent, /Review flag removed/);
  assert.match(recovery.textContent, /Checked against paper register/);
  assert.deepEqual(rowMarks(d.root), ['unmarked', 'present', 'unmarked']);
  assert.deepEqual(d.puts(), []);
});

for (const published of [false, true]) {
  test('debounced edits ' + (published ? 'to published attendance stay on this device' : 'save the latest draft once'), async t => {
    const d = await desk(t, { detail: published ? publishedRegister() : structuredClone(register) });
    await openRegister(d);
    const [row] = rosterRows(d.root);
    choose(row, 'A');
    t.mock.timers.tick(300);
    choose(row, 'E');
    t.mock.timers.tick(3900);
    await settle();
    assert.deepEqual(d.puts(), []);
    const local = await loadLocalDraft(teacher.id, 37);
    assert.equal(local.marks.find(m => m.studentId === 1).status, 'excused');
    t.mock.timers.tick(10000);
    await settle();
    if (published) assert.deepEqual(d.puts(), []);
    else {
      assert.equal(d.puts().length, 1);
      assert.deepEqual(d.puts()[0].body.marks, [mark(1, 'excused')]);
      assert.equal(d.puts()[0].body.publish, false);
      assert.equal(await loadLocalDraft(teacher.id, 37), null);
    }
  });
}

test('an older recovered draft still requires explicit saving after a second reload', async t => {
  const d = await desk(t);
  await saveLocalDraft(teacher.id, 37, { baseVersion: 2, marks: [mark(1, 'absent')], review: [], annotations: {} });
  await openRegister(d);
  click(button(d.root, 'Restore local edits'));
  t.mock.timers.tick(6000);
  await settle();
  assert.deepEqual(d.puts(), []);
  await d.reload();
  await openRegister(d);
  click(button(d.root, 'Restore local edits'));
  t.mock.timers.tick(6000);
  await settle();
  assert.deepEqual(d.puts().map(c => c.body), [], 'reload must preserve the requirement for manual review');
});

test('a cancellation detected during conflict comparison locks the register and stops later writes', async t => {
  let cancelled = false;
  const d = await desk(t, { routes: {
    'GET /api/sessions/37': () => ({ ...structuredClone(register), state: cancelled ? 'cancelled' : 'in_review' }),
    'PUT /api/sessions/37': () => { throw Object.assign(new Error('Register changed'), { status: 409 }); },
  } });
  await openRegister(d);
  choose(rosterRows(d.root)[0], 'A');
  cancelled = true;
  click(button(d.root, 'Save draft'));
  await settle();
  click(button(d.root, 'Compare saved changes'));
  await settle();
  assert.match(d.root.textContent, /class was cancelled/);
  assert.ok(d.root.querySelector('fieldset').disabled);
  assert.ok(button(d.root, 'Save draft').disabled);
  assert.equal(rosterRows(d.root)[0].dataset.mark, 'absent');
  t.mock.timers.tick(10000);
  await settle();
  assert.equal(d.puts().length, 1);
});

test('an expired portal retains the register, rejects a different teacher, and resumes saving after same-account login', async t => {
  let authenticated = false;
  const routes = {
    'PUT /api/sessions/37': body => {
      if (!authenticated) throw Object.assign(new Error('Session expired'), { status: 401 });
      return { ...structuredClone(register), ...body, version: 4 };
    },
    'POST /api/login': () => { authenticated = true; return teacher; },
  };
  const d = await desk(t, { portal: true, routes });
  await openRegister(d);
  choose(rosterRows(d.root)[0], 'A');
  click(button(d.root, 'Save draft'));
  await settle();
  const workspace = d.nodes.get('workspace'), login = d.nodes.get('login-form');
  assert.equal(workspace.hidden, true);
  assert.match(d.nodes.get('login-notice').textContent, /same teacher account/);
  t.mock.timers.tick(10000);
  await settle();
  assert.equal(d.puts().length, 1);
  login.elements.username.value = 'different-teacher';
  login.emit('submit');
  await settle();
  assert.equal(workspace.hidden, true);
  assert.ok(!d.calls.some(c => c.url === '/api/login'));
  login.elements.username.value = teacher.username;
  login.emit('submit');
  await settle();
  assert.equal(workspace.hidden, false);
  assert.deepEqual(rowMarks(d.root), ['absent', 'unmarked', 'unmarked']);
  click(button(d.root, 'Retry'));
  await settle();
  assert.equal(d.puts().length, 2);
  assert.deepEqual(d.puts()[1].body, d.puts()[0].body);
  assert.equal(d.root.querySelector('.teacher-save-status').textContent, 'Draft saved');
});

test('failed manual save focuses Retry and successful retry restores focus to Save draft', async t => {
  let failSave = true;
  const routes = {
    'PUT /api/sessions/37': body => {
      if (failSave) throw Object.assign(new Error('Service unavailable'), { status: 503 });
      return { ...structuredClone(register), ...body, version: 4 };
    },
  };
  const d = await desk(t, { routes });
  await openRegister(d);
  choose(rosterRows(d.root)[0], 'P');
  const draft = button(d.root, 'Save draft');
  draft.focus();
  click(draft);
  await settle();
  const retry = button(d.root, 'Retry');
  assert.equal(retry.hidden, false);
  assert.equal(d.document.activeElement === retry, true);

  failSave = false;
  click(retry);
  await settle();
  assert.equal(retry.hidden, true);
  assert.equal(d.document.activeElement === draft, true);
  assert.equal(d.root.querySelector('.teacher-save-status').textContent, 'Draft saved');
});

test('marking and correction reason typing reuse tally nodes and avoid redundant summary rebuilds', async t => {
  const published = {
    ...structuredClone(register),
    state: 'published',
    marks: register.roster.map(({ id }) => ({ studentId: id, status: 'present' })),
    history: [{
      id: 1, action: 'publish', version: 3, actorId: 2, actorUsername: 'teacher',
      createdAt: '2026-04-06T09:00:00Z',
      marks: register.roster.map(({ id }) => ({ studentId: id, status: 'present' })),
    }],
  };
  const d = await desk(t, { routes: { 'GET /api/sessions/37': () => structuredClone(published) } });
  await openRegister(d);
  const tally = d.root.querySelector('.teacher-mark-tally');
  const tallyCell = mark => tally.querySelector(`[data-mark="${mark}"]`).querySelector('dd');
  const presentCell = tallyCell('present');
  const absentCell = tallyCell('absent');
  assert.equal(presentCell.textContent, '3');
  assert.equal(absentCell.textContent, '0');

  choose(rosterRows(d.root)[0], 'A');
  assert.equal(tallyCell('present') === presentCell, true);
  assert.equal(tallyCell('absent') === absentCell, true);
  assert.equal(presentCell.textContent, '2');
  assert.equal(absentCell.textContent, '1');

  const publish = button(d.root, 'Publish correction');
  assert.equal(publish.disabled, true);
  const reason = d.root.querySelector('textarea[maxlength="1000"]');
  reason.value = 'L';
  reason.emit('input');
  assert.equal(publish.disabled, false);
  const exceptions = d.root.querySelector('.teacher-exceptions');
  const summaryNode = exceptions.children[0];
  for (const text of ['La', 'Lat', 'Late', 'Late arrival']) {
    reason.value = text;
    reason.emit('input');
  }
  assert.equal(exceptions.children[0] === summaryNode, true);
  assert.equal(tallyCell('present') === presentCell, true);
});

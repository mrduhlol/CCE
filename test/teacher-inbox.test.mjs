import assert from 'node:assert/strict';
import test from 'node:test';
import { decisionTemplates, filterAndGroupRequests, outcomeLabel, renderCorrectionInbox } from '../public/teacher-inbox.mjs';

function request(id, overrides = {}) {
  return {
    id, studentId: id, studentName: `Student ${id}`, rollNumber: `R${id}`,
    sessionId: 10, sessionState: 'published', sectionName: 'Section A', subject: 'Maths',
    date: '2026-12-01', period: 2, createdAt: '2026-12-03T09:00:00Z',
    state: 'pending', reason: 'I signed the register.', ...overrides,
  };
}

const filterRequests = [
  request(10, { studentName: 'Rabia Khan', reason: 'See laboratory sign-in sheet.' }),
  request(2, { studentName: 'Asha Rao' }),
  request(4, { studentId: 2, studentName: 'Asha Rao', rollNumber: 'R2', sessionId: 11,
    sectionName: 'Section B', subject: 'Physics', date: '2026-12-02',
    createdAt: '2026-12-03T15:30:00+05:30', state: 'approved' }),
  request(3, { sessionId: 12, subject: 'Physics', date: '2026-12-03',
    createdAt: '2026-12-03T08:30:00Z', state: 'declined' }),
];

test('decision templates provide two approval reasons, two decline reasons and one follow-up', () => {
  assert.deepEqual(Object.keys(decisionTemplates).sort(), ['approved', 'declined', 'followup']);
  assert.deepEqual(Object.values(decisionTemplates).map(reasons => reasons.length), [2, 2, 1]);
  const reasons = Object.values(decisionTemplates).flat();
  assert.equal(new Set(reasons).size, reasons.length);
  for (const reason of reasons) {
    assert.equal(typeof reason, 'string');
    assert.ok(reason.trim().length > 0 && reason.length <= 1000);
  }
});

test('outcome labels cover pending, each explicit outcome and older records without an outcome', () => {
  const cases = [
    ['pending', null, 'Pending'],
    ['pending', 'teacher_approved', 'Pending'],
    ['approved', 'teacher_approved', 'Approved by teacher'],
    ['declined', 'teacher_declined', 'Declined after review'],
    ['approved', 'register_corrected', 'Resolved via register edit'],
    ['declined', 'excused', 'Covered by approved absence'],
    ['declined', 'cancelled', 'Closed (class cancelled)'],
    ['approved', undefined, 'Approved by teacher'],
    ['declined', 'unknown-outcome', 'Declined after review'],
  ];
  for (const [state, outcomeKind, label] of cases) {
    assert.equal(outcomeLabel({ state, outcomeKind }), label, `${state} / ${outcomeKind}`);
  }
});

test('status filters distinguish pending, individual decisions, resolved and all', () => {
  const ids = filters => filterAndGroupRequests(filterRequests, filters)[0].items.map(item => item.id);
  assert.deepEqual(ids(), [2, 10]);
  for (const [state, expected] of Object.entries({
    pending: [2, 10], approved: [4], declined: [3], resolved: [3, 4], all: [3, 2, 10, 4],
  })) {
    assert.deepEqual(ids({ state }), expected, state);
  }
});

test('search, subject, section and inclusive class dates compose with status', () => {
  const ids = filters => filterAndGroupRequests(filterRequests, { state: 'all', ...filters })[0].items.map(item => item.id);
  assert.deepEqual(ids({ search: '  aSHA RAO  ' }), [2, 4]);
  assert.deepEqual(ids({ search: 'r10' }), [10]);
  assert.deepEqual(ids({ search: 'LABORATORY SIGN-IN' }), [10]);
  assert.deepEqual(ids({ search: 'physics' }), [3, 4]);
  assert.deepEqual(ids({ search: 'section b' }), [4]);
  assert.deepEqual(ids({ search: '2026-12-02 2' }), [4]);
  assert.deepEqual(ids({ subject: 'Physics' }), [3, 4]);
  assert.deepEqual(ids({ section: 'Section A' }), [3, 2, 10]);
  assert.deepEqual(ids({ from: '2026-12-02' }), [3, 4]);
  assert.deepEqual(ids({ to: '2026-12-02' }), [2, 10, 4]);
  assert.deepEqual(ids({ from: '2026-12-02', to: '2026-12-02' }), [4]);
  assert.deepEqual(ids({ from: '2026-12-03', to: '2026-12-02' }), []);
  assert.deepEqual(ids({ state: 'resolved', subject: 'Physics', section: 'Section B',
    search: 'asha', from: '2026-12-02', to: '2026-12-03' }), [4]);
});

test('sort orders by creation time across offsets, breaks ties by numeric ID and preserves input', () => {
  const ids = sort => filterAndGroupRequests(filterRequests, { state: 'all', sort })[0].items.map(item => item.id);
  assert.deepEqual(ids('oldest'), [3, 2, 10, 4]);
  assert.deepEqual(ids('newest'), [4, 10, 2, 3]);
  assert.deepEqual(filterRequests.map(item => item.id), [10, 2, 4, 3]);
});

test('flat, session and student grouping preserve sorted membership and expose group labels', () => {
  const groups = (groupBy, filters = {}) => filterAndGroupRequests(filterRequests, { state: 'all', groupBy, ...filters })
    .map(({ key, label, items }) => [key, label, items.map(item => item.id)]);
  assert.deepEqual(groups('flat'), [['all', null, [3, 2, 10, 4]]]);
  assert.deepEqual(groups('session'), [
    [12, 'Physics · Section A · 2026-12-03 · Period 2', [3]],
    [10, 'Maths · Section A · 2026-12-01 · Period 2', [2, 10]],
    [11, 'Physics · Section B · 2026-12-02 · Period 2', [4]],
  ]);
  assert.deepEqual(groups('student', { sort: 'newest' }), [
    [2, 'Asha Rao (Roll R2)', [4, 2]],
    [10, 'Rabia Khan (Roll R10)', [10]],
    [3, 'Student 3 (Roll R3)', [3]],
  ]);
  assert.deepEqual(groups('session', { search: 'missing' }), []);
  assert.deepEqual(groups('flat', { search: 'missing' }), [['all', null, []]]);
});

function createDomMock() {
  const document = { activeElement: null };
  document.defaultView = {
    scrollX: 0, scrollY: 0,
    scrollTo(x, y) { this.scrollX = x; this.scrollY = y; },
  };

  class Element {
    constructor(tag, attrs, children) {
      this.tag = tag;
      this.ownerDocument = document;
      this.parentElement = null;
      this.children = [];
      this.attributes = new Map();
      this.listeners = new Map();
      this.value = '';
      this.validationMessage = '';
      this.scrollLeft = 0;
      this.scrollTop = 0;
      for (const [name, value] of Object.entries(attrs)) {
        if (name.startsWith('on') && typeof value === 'function') {
          this.listeners.set(name.slice(2).toLowerCase(), value);
        } else if (value !== null && value !== undefined && value !== false) {
          this.setAttribute(name === 'className' ? 'class' : name, value === true ? '' : value);
        }
      }
      this.append(...children);
      if (Object.hasOwn(attrs, 'value')) this.value = String(attrs.value ?? '');
    }

    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    removeAttribute(name) { this.attributes.delete(name); }
    toggleAttribute(name, enabled) {
      if (enabled) this.setAttribute(name, '');
      else this.removeAttribute(name);
    }

    get disabled() { return this.attributes.has('disabled'); }
    set disabled(value) { this.toggleAttribute('disabled', value); }
    get hidden() { return this.attributes.has('hidden'); }
    set hidden(value) { this.toggleAttribute('hidden', value); }
    get checked() { return this.checkedValue ?? this.attributes.has('checked'); }
    set checked(value) { this.checkedValue = value; }
    get maxLength() { return Number(this.getAttribute('maxlength') ?? -1); }

    adopt(items) {
      return items.flat(Infinity).filter(item => item !== null && item !== undefined && item !== false).map(item => {
        if (!(item instanceof Element)) return String(item);
        const oldParent = item.parentElement;
        if (oldParent) oldParent.children.splice(oldParent.children.indexOf(item), 1);
        item.parentElement = this;
        return item;
      });
    }

    append(...items) { this.children.push(...this.adopt(items)); }
    prepend(...items) { this.children.unshift(...this.adopt(items)); }
    replaceChildren(...items) {
      for (const child of this.children) if (child instanceof Element) child.parentElement = null;
      this.children = [];
      this.append(...items);
    }
    get textContent() { return this.children.map(child => child instanceof Element ? child.textContent : child).join(''); }
    set textContent(value) { this.replaceChildren(String(value)); }
    set innerHTML(_) { assert.fail('Inbox content must be assembled with DOM nodes and text'); }
    set outerHTML(_) { assert.fail('Inbox content must be assembled with DOM nodes and text'); }
    insertAdjacentHTML() { assert.fail('Inbox content must be assembled with DOM nodes and text'); }

    findAll(predicate) {
      return this.children.flatMap(child => child instanceof Element
        ? [...(predicate(child) ? [child] : []), ...child.findAll(predicate)] : []);
    }
    querySelectorAll(selector) {
      const selectors = selector.split(', ').map(part => {
        const match = /^([a-z][a-z0-9]*)?(?:\[([\w-]+)="([^"]*)"\])?$/.exec(part);
        assert.ok(match && (match[1] || match[2]), `Unsupported selector: ${part}`);
        return match;
      });
      return this.findAll(element => selectors.some(([, tag, name, value]) =>
        (!tag || element.tag === tag) && (!name || element.getAttribute(name) === value)));
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
    focus() { document.activeElement = this; }
    setCustomValidity(message) { this.validationMessage = message; }
    reportValidity() { return !this.validationMessage && (!this.attributes.has('required') || !!this.value); }
    dispatch(type) { return this.listeners.get(type)?.({ target: this }); }
    click() { if (!this.disabled) return this.dispatch('click'); }
    check(checked) {
      if (this.disabled) return;
      this.checked = checked;
      return this.dispatch('change');
    }
    input(value) {
      this.value = value;
      return this.dispatch('input');
    }
  }

  return { document, h: (tag, attrs = {}, ...children) => new Element(tag, attrs, children) };
}

function mount(requests, overrides = {}) {
  const { document, h } = createDomMock();
  const container = h('main');
  const calls = [];
  const counts = [];
  const notices = [];
  const sessions = [];
  renderCorrectionInbox({
    container, requests, h,
    async api(path, options) {
      calls.push([path, options]);
      return overrides.api?.(path, options);
    },
    onPendingCount: count => counts.push(count),
    notify: (...notice) => notices.push(notice),
    openSession: id => sessions.push(id),
    ...(overrides.state && { state: overrides.state }),
  });
  return {
    container, calls, counts, notices, sessions, document,
    card: id => container.querySelector(`article[data-request-id="${id}"]`),
    batch: container.querySelector('section[aria-label="Batch decisions"]'),
  };
}

const button = (element, label) => {
  const control = element.querySelectorAll('button').find(candidate => candidate.textContent === label);
  assert.ok(control, `Expected button: ${label}`);
  return control;
};
const checkbox = card => card.querySelector('input[type="checkbox"]');

test('cards display standing and just the five most recent marks', () => {
  const inbox = mount([request(1, { subjectStanding: { attended: 8, held: 12, percent: 66.6667 },
    recentMarks: ['present', 'absent', 'present', 'absent', 'present', 'absent'] }),
  request(2, { subjectStanding: { attended: 0, held: 0, percent: null }, recentMarks: [] })]);
  assert.match(inbox.card(1).textContent, /Subject attendance: 8\/12 · 66\.7%/);
  const marks = inbox.card(1).querySelectorAll('p').find(node =>
    node.getAttribute('aria-label') === 'Recent marks: absent, present, absent, present, absent');
  assert.equal(marks?.textContent, 'Recent marks: A · P · A · P · A');
  assert.match(inbox.card(2).textContent, /Subject attendance: 0\/0 · —/);
  assert.doesNotMatch(inbox.card(2).textContent, /Recent marks:/);
});

test('unfinished drafts block approval for single and batch decisions while allowing decline', async () => {
  const inbox = mount([request(1, { sessionState: 'in_review' }), request(2, { sessionState: 'in_review' })]);
  const card = inbox.card(1);
  const warning = card.querySelector('div[role="note"]');
  assert.match(warning?.textContent, /unfinished draft/);
  button(warning, 'Open register').click();
  assert.deepEqual(inbox.sessions, [10]);
  const approve = button(card, 'Approve and mark present');
  assert.equal(approve.disabled, true);
  assert.equal(button(card, 'Decline').disabled, false);
  card.querySelector('textarea').input('Verified decision');
  await approve.dispatch('click');
  assert.deepEqual(inbox.calls, []);
  assert.match(inbox.notices.at(-1)[0], /unfinished draft/);
  checkbox(card).check(true);
  checkbox(inbox.card(2)).check(true);
  assert.match(inbox.batch.querySelector('p[role="note"]')?.textContent, /unfinished draft/);
  assert.equal(button(inbox.batch, 'Approve selected').disabled, true);
  assert.equal(button(inbox.batch, 'Decline selected').disabled, false);
});

test('template chips fill and focus the editable decision reason and enforce its 1,000 character limit', async () => {
  const inbox = mount([request(1)], { api: () => ({ id: 1, state: 'declined' }) });
  const card = inbox.card(1);
  const reason = card.querySelector('textarea');
  const decline = button(card, 'Decline');
  assert.equal(reason.maxLength, 1000);
  assert.equal(reason.disabled, false);
  reason.input('   ');
  await decline.click();
  assert.match(reason.validationMessage, /Enter a decision reason/);
  for (const [kind, templates] of Object.entries(decisionTemplates)) {
    assert.deepEqual(card.querySelectorAll(`button[data-template="${kind}"]`).map(chip => chip.textContent), templates);
    button(card, templates[0]).click();
    assert.equal(reason.value, templates[0]);
    assert.equal(inbox.document.activeElement, reason);
    assert.equal(reason.validationMessage, '');
  }
  reason.input('x'.repeat(1001));
  await decline.click();
  assert.match(reason.validationMessage, /1,000 characters/);
  assert.deepEqual(inbox.calls, []);
  const edited = `${decisionTemplates.followup[0]} ${'x'.repeat(1000)}`.slice(0, 1000);
  reason.input(edited);
  await decline.click();
  assert.deepEqual(inbox.calls, [['/api/corrections/1', { method: 'PUT', body: { decision: 'declined', reason: edited } }]]);
});

test('single decisions update the card and count in place and move focus to the next pending request', async () => {
  const inbox = mount([request(1), request(2), request(3, { state: 'declined' })], {
    state: { state: 'all' },
    api: () => ({ id: 1, state: 'approved', decisionReason: 'Verified in the published register.' }),
  });
  const heading = inbox.container.querySelector('h2');
  assert.deepEqual(inbox.counts, [2]);
  inbox.card(1).querySelector('textarea').input('  Verified  ');
  await button(inbox.card(1), 'Approve and mark present').click();
  assert.deepEqual(inbox.calls, [['/api/corrections/1', { method: 'PUT', body: { decision: 'approved', reason: 'Verified' } }]]);
  assert.equal(inbox.container.querySelector('h2'), heading);
  assert.deepEqual(inbox.counts, [2, 1]);
  assert.match(inbox.container.textContent, /3 requests · 1 pending/);
  assert.match(inbox.card(1).textContent, /Approved by teacher/);
  assert.match(inbox.card(1).textContent, /Verified in the published register\./);
  assert.equal(inbox.card(1).querySelector('textarea'), null);
  assert.equal(inbox.document.activeElement, inbox.card(2));
});

test('failed decisions keep the editable draft, count and focus available for retry', async () => {
  const inbox = mount([request(1)], { api: () => { throw new Error('The register changed.'); } });
  inbox.card(1).querySelector('textarea').input('Keep this reason');
  await button(inbox.card(1), 'Decline').click();
  const reason = inbox.card(1).querySelector('textarea');
  assert.equal(reason.value, 'Keep this reason');
  assert.equal(reason.disabled, false);
  assert.deepEqual(inbox.counts, [1]);
  assert.deepEqual(inbox.notices, [['The register changed.', 'error']]);
  assert.equal(inbox.document.activeElement, reason);
});

test('a single decision with no confirmation keeps the request pending', async () => {
  const inbox = mount([request(1)], { api: () => ({}) });
  inbox.card(1).querySelector('textarea').input('Verified');
  await button(inbox.card(1), 'Decline').click();
  assert.deepEqual(inbox.counts, [1]);
  assert.equal(inbox.card(1)?.querySelector('textarea').value, 'Verified');
  assert.equal(inbox.notices.at(-1)?.[1], 'error');
});

test('batch decisions require two selections from one session and update only the selected requests', async () => {
  const inbox = mount([request(1), request(2), request(3, { sessionId: 11 })], {
    api: (_path, { body }) => ({ sessionId: 10, decided: body.requestIds.map(id => ({ id, state: body.decision })) }),
  });
  assert.equal(inbox.batch.hidden, true);
  checkbox(inbox.card(1)).check(true);
  assert.equal(inbox.batch.hidden, true);
  const other = checkbox(inbox.card(3));
  assert.equal(other.disabled, true);
  assert.match(other.getAttribute('title'), /one class session/);
  other.check(true);
  assert.equal(other.checked, false);
  other.checked = true;
  other.dispatch('change');
  assert.equal(other.checked, false);
  assert.match(inbox.notices.at(-1)[0], /one class session/);
  checkbox(inbox.card(2)).check(true);
  assert.equal(inbox.batch.hidden, false);
  assert.match(inbox.batch.textContent, /2 requests selected/);
  assert.equal(inbox.batch.querySelector('textarea').maxLength, 1000);
  const template = decisionTemplates.approved[0];
  button(inbox.batch, template).click();
  assert.equal(inbox.batch.querySelector('textarea').value, template);
  await button(inbox.batch, 'Approve selected').click();
  assert.deepEqual(inbox.calls, [['/api/corrections/batch', {
    method: 'PUT', body: { requestIds: [1, 2], decision: 'approved', reason: template },
  }]]);
  assert.deepEqual(inbox.counts, [3, 1]);
  assert.equal(inbox.batch.hidden, true);
  assert.equal(inbox.card(1), null);
  assert.equal(inbox.card(2), null);
  assert.equal(checkbox(inbox.card(3)).disabled, false);
  assert.equal(inbox.document.activeElement, inbox.card(3));
});

test('clearing a batch selection discards its reason before starting a batch in another session', () => {
  const inbox = mount([request(1), request(2), request(3, { sessionId: 11 }), request(4, { sessionId: 11 })]);
  checkbox(inbox.card(1)).check(true);
  checkbox(inbox.card(2)).check(true);
  inbox.batch.querySelector('textarea').input('Decision specific to session 10');
  button(inbox.batch, 'Clear selection').click();
  assert.equal(inbox.batch.hidden, true);
  checkbox(inbox.card(3)).check(true);
  checkbox(inbox.card(4)).check(true);
  assert.equal(inbox.batch.querySelector('textarea').value, '');
});

test('a batch of 101 same-session requests cannot submit an unsupported request size', async () => {
  const inbox = mount(Array.from({ length: 101 }, (_, index) => request(index + 1)), {
    api: (_path, { body }) => ({ sessionId: 10, decided: body.requestIds.map(id => ({ id, state: body.decision })) }),
  });
  for (let id = 1; id <= 101; id++) checkbox(inbox.card(id)).check(true);
  assert.equal(inbox.batch.hidden, false);
  inbox.batch.querySelector('textarea').input('Reviewed together');
  await button(inbox.batch, 'Decline selected').click();
  for (const [, { body }] of inbox.calls) {
    assert.ok(body.requestIds.length <= 100, `Sent ${body.requestIds.length} request IDs in one batch`);
  }
});

test('request fields, decision reasons and service errors render as text with no executable attributes', async () => {
  const payload = '"><img src=x onerror=alert(1)><script>alert(2)</script>';
  const inbox = mount([
    request(1, { studentName: payload, reason: payload }),
    request(2, { subject: payload, sectionName: payload, createdAt: payload,
      state: 'declined', decisionReason: payload }),
  ], { state: { state: 'all', groupBy: 'session' }, api: () => { throw new Error(payload); } });
  assert.equal(inbox.card(1).querySelector('h3').textContent, payload);
  assert.ok(inbox.card(1).querySelectorAll('p').some(node => node.textContent === payload));
  assert.ok(inbox.card(2).querySelectorAll('p').some(node => node.textContent === payload));
  assert.ok(inbox.card(2).querySelectorAll('time').some(node => node.getAttribute('datetime') === payload));
  inbox.card(1).querySelector('textarea').input('Verified');
  await button(inbox.card(1), 'Decline').click();
  assert.ok(inbox.container.querySelectorAll('p[role="status"]').some(node => node.textContent === payload));
  assert.equal(inbox.container.querySelectorAll('img, script').length, 0);
  assert.deepEqual(inbox.container.findAll(node => [...node.attributes.keys()].some(name => /^on/i.test(name))), []);
});

test('recent marks render excused as E and empty batch confirmation keeps requests pending', async () => {
  const inbox = mount([
    request(1, { recentMarks: ['present', 'absent', 'excused'] }),
    request(2),
  ], { api: () => ({ sessionId: 10, decided: [] }) });
  assert.match(inbox.card(1).textContent, /Recent marks: P · A · E/);
  checkbox(inbox.card(1)).check(true);
  checkbox(inbox.card(2)).check(true);
  inbox.batch.querySelector('textarea').input('Keep this reason');
  await button(inbox.batch, 'Approve selected').click();
  assert.match(inbox.notices.at(-1)[0], /did not confirm/i);
  assert.equal(inbox.notices.at(-1)[1], 'error');
  assert.equal(inbox.batch.querySelector('textarea').value, 'Keep this reason');
  assert.ok(inbox.card(1));
  assert.ok(inbox.card(2));
});

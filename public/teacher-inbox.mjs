export const decisionTemplates = {
  approved: [
    'Attendance verified against the original register. Mark corrected to present.',
    'An attendance entry error was identified and corrected.',
  ],
  declined: [
    'The original register confirms the recorded absence.',
    'The available attendance records do not support the requested correction.',
  ],
  followup: ['This request concerns an approved absence. Please contact the department office.'],
};

const defaults = {
  state: 'pending', search: '', subject: '', section: '', from: '', to: '',
  sort: 'oldest', groupBy: 'flat',
};

export function filterAndGroupRequests(requests, filters = {}) {
  const { state, search, subject, section, from, to, sort, groupBy } = { ...defaults, ...filters };
  const query = String(search || '').trim().toLowerCase();
  const items = requests.filter(request => {
    const matchesState = state === 'all' || (state === 'resolved'
      ? request.state === 'approved' || request.state === 'declined'
      : request.state === state);
    return matchesState && (!subject || request.subject === subject) &&
      (!section || request.sectionName === section) &&
      (!from || request.date >= from) && (!to || request.date <= to) &&
      (!query || [request.studentName, request.rollNumber, request.sectionName, request.subject,
        request.date, request.period, request.reason].join(' ').toLowerCase().includes(query));
  }).sort((a, b) => {
    const first = Date.parse(a.createdAt);
    const second = Date.parse(b.createdAt);
    const chronological = Number.isFinite(first) && Number.isFinite(second)
      ? first - second : String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? ''));
    const order = chronological || String(a.id).localeCompare(String(b.id), undefined, { numeric: true });
    return sort === 'newest' ? -order : order;
  });
  if (groupBy !== 'session' && groupBy !== 'student') return [{ key: 'all', label: null, items }];
  const groups = new Map();
  for (const request of items) {
    const key = groupBy === 'session' ? request.sessionId : request.studentId;
    if (!groups.has(key)) groups.set(key, {
      key,
      label: groupBy === 'session'
        ? `${request.subject} · ${request.sectionName || ''} · ${request.date} · Period ${request.period}`
        : `${request.studentName} (Roll ${request.rollNumber})`,
      items: [],
    });
    groups.get(key).items.push(request);
  }
  return [...groups.values()];
}

export function outcomeLabel(request) {
  if (request.state === 'pending') return 'Pending';
  const labels = {
    teacher_approved: 'Approved by teacher',
    teacher_declined: 'Declined after review',
    register_corrected: 'Resolved via register edit',
    excused: 'Covered by approved absence',
    cancelled: 'Closed (class cancelled)',
  };
  return labels[request.outcomeKind] || (request.state === 'approved' ? labels.teacher_approved
    : request.state === 'declined' ? labels.teacher_declined : 'Pending');
}

function requestAge(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return 'Date unavailable';
  const now = new Date();
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const day = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  const days = Math.max(0, Math.floor((today - day) / 86_400_000));
  return days ? `${days}d ago` : 'Today';
}

export function renderCorrectionInbox({
  container, requests, api, h, notify = () => {}, openSession = () => {},
  onPendingCount = () => {}, loadEvidence, state: savedState,
}) {
  const filters = { ...defaults };
  for (const key of Object.keys(defaults)) {
    if (savedState?.[key] !== undefined) filters[key] = savedState[key];
  }
  const selected = new Set();
  const drafts = new Map();
  const evidenceNodes = new Map();
  const cards = new Map();
  const controls = new Map();
  const document = container.ownerDocument;
  const window = document.defaultView;
  let busy = false;
  let batchReason = '';
  let visibleRequests = [];
  const button = (label, onclick, attrs = {}) => h('button', { type: 'button', ...attrs, onclick }, label);
  const result = h('p', { className: 'staff-results muted', role: 'status', 'aria-live': 'polite' });
  const feedback = h('p', { role: 'status', 'aria-live': 'polite', className: 'muted' });
  const list = h('div', { className: 'teacher-request-list' });
  const batch = h('section', { className: 'correction-batch-bar panel', 'aria-label': 'Batch decisions', hidden: true });
  const heading = h('h2', { tabindex: '-1' }, 'Correction requests');
  const filterPanel = h('div', { className: 'filters teacher-filters', role: 'group', 'aria-label': 'Filter correction requests' });

  function persist() {
    if (savedState) Object.assign(savedState, filters);
  }

  function announce(message, kind = 'status') {
    feedback.textContent = message;
    notify(message, kind);
  }

  function selectedRequests() {
    return requests.filter(request => selected.has(request.id) && request.state === 'pending');
  }

  function preserveScroll(callback) {
    const positions = [];
    for (let element = container; element; element = element.parentElement) {
      positions.push([element, element.scrollLeft, element.scrollTop]);
    }
    const x = window?.scrollX ?? 0;
    const y = window?.scrollY ?? 0;
    callback();
    for (const [element, left, top] of positions) {
      if (element.scrollLeft !== left) element.scrollLeft = left;
      if (element.scrollTop !== top) element.scrollTop = top;
    }
    if (window && (window.scrollX !== x || window.scrollY !== y)) window.scrollTo(x, y);
  }

  function updateFilter(key, value) {
    filters[key] = value;
    selected.clear();
    batchReason = '';
    persist();
    preserveScroll(renderList);
  }

  function inputFilter(key, label, type = 'text', attrs = {}) {
    const control = h('input', { type, ...attrs, value: filters[key],
      [type === 'search' ? 'oninput' : 'onchange']: event => updateFilter(key, event.target.value) });
    controls.set(key, control);
    filterPanel.append(h('label', {}, label, control));
  }

  function selectFilter(key, label, options) {
    const control = h('select', { onchange: event => updateFilter(key, event.target.value) },
      options.map(([value, text]) => h('option', { value }, text)));
    control.value = filters[key];
    controls.set(key, control);
    filterPanel.append(h('label', {}, label, control));
  }

  inputFilter('search', 'Search', 'search', { placeholder: 'Student, roll number, subject or explanation' });
  selectFilter('state', 'Status', [
    ['pending', 'Pending'], ['approved', 'Approved'], ['declined', 'Declined'],
    ['resolved', 'Resolved'], ['all', 'All requests'],
  ]);
  for (const [key, label, field] of [['subject', 'Subject', 'subject'], ['section', 'Section', 'sectionName']]) {
    const values = [...new Set(requests.map(request => request[field]).filter(Boolean))].sort();
    selectFilter(key, label, [['', `All ${label.toLowerCase()}s`], ...values.map(value => [value, value])]);
  }
  inputFilter('from', 'From date', 'date');
  inputFilter('to', 'To date', 'date');
  selectFilter('sort', 'Sort', [['oldest', 'Oldest first'], ['newest', 'Newest first']]);
  selectFilter('groupBy', 'Group by', [['flat', 'Flat'], ['session', 'Session'], ['student', 'Student']]);
  filterPanel.append(button('Clear filters', () => {
    Object.assign(filters, defaults);
    for (const [key, control] of controls) control.value = filters[key];
    selected.clear();
    batchReason = '';
    persist();
    preserveScroll(renderList);
  }));

  function templates(textarea, setValue) {
    return h('div', { className: 'actions correction-templates', role: 'group', 'aria-label': 'Decision reason templates' },
      Object.entries(decisionTemplates).map(([kind, reasons]) => reasons.map(reason => button(reason, () => {
        textarea.value = reason;
        textarea.setCustomValidity('');
        setValue(reason);
        textarea.focus({ preventScroll: true });
      }, { className: 'correction-template', 'data-template': kind, disabled: busy }))));
  }

  function validateReason(textarea) {
    const reason = textarea.value.trim();
    textarea.setCustomValidity(!reason ? 'Enter a decision reason or choose a template.'
      : reason.length > 1000 ? 'Use 1,000 characters or fewer.' : '');
    return textarea.reportValidity() ? reason : null;
  }

  function focusNext(previous, resolvedIds) {
    const index = previous.findIndex(request => resolvedIds.has(request.id));
    const ordered = [...previous.slice(index + 1), ...previous.slice(0, index + 1)];
    const next = ordered.find(request => request.state === 'pending' && cards.has(request.id));
    (cards.get(next?.id) || heading).focus({ preventScroll: true });
  }

  async function resolve(targets, decision, textarea, isBatch) {
    if (busy || !targets.length) return;
    if (isBatch && targets.length > 100) {
      announce('Select 100 requests or fewer for each batch decision.', 'error');
      return;
    }
    if (targets.some(request => request.state !== 'pending')) return;
    if (targets.some(request => request.sessionId !== targets[0].sessionId)) {
      announce('Batch actions apply to one class session at a time', 'error');
      return;
    }
    if (decision === 'approved' && targets.some(request => request.sessionState === 'in_review')) {
      announce('This register has an unfinished draft. Finish reviewing it before approving this request.', 'error');
      return;
    }
    const reason = validateReason(textarea);
    if (reason === null) return;
    const previous = [...visibleRequests];
    busy = true;
    preserveScroll(renderList);
    let resolvedIds;
    try {
      const response = await api(isBatch ? '/api/corrections/batch'
        : `/api/corrections/${encodeURIComponent(targets[0].id)}`, {
        method: 'PUT',
        body: { ...(isBatch ? { requestIds: targets.map(request => request.id) } : {}), decision, reason },
      });
      if (!isBatch && (response?.id !== targets[0].id ||
        !['approved', 'declined'].includes(response?.state))) {
        throw new Error('The service did not confirm this decision. Refresh before retrying.');
      }
      const results = isBatch ? response?.decided : [response];
      if (!Array.isArray(results)) throw new Error('The service did not confirm these decisions. Refresh before retrying.');
      resolvedIds = new Set();
      const decidedAt = new Date().toISOString();
      for (const target of targets) {
        const result = results.find(item => item.id === target.id);
        if (!result) continue;
        const state = result.state || decision;
        Object.assign(target, {
          state, decisionReason: result.decisionReason ?? reason,
          decidedAt: result.decidedAt || decidedAt,
          outcomeKind: result.outcomeKind || (state === 'approved' ? 'teacher_approved' : 'teacher_declined'),
        });
        selected.delete(target.id);
        drafts.delete(target.id);
        resolvedIds.add(target.id);
      }
      if (!resolvedIds.size) throw new Error('The service did not confirm these decisions. Refresh before retrying.');
      batchReason = '';
      onPendingCount(requests.filter(request => request.state === 'pending').length);
      announce(`${resolvedIds.size} ${resolvedIds.size === 1 ? 'request' : 'requests'} resolved. ${decision === 'approved'
        ? 'Attendance marked present.' : 'Decision recorded.'}`);
    } catch (error) {
      announce(error?.message || 'The request could not be resolved. Try again.', 'error');
    } finally {
      busy = false;
      preserveScroll(() => {
        renderList();
        if (resolvedIds?.size) focusNext(previous, resolvedIds);
        else if (isBatch) batch.querySelector('textarea')?.focus({ preventScroll: true });
        else cards.get(targets[0].id)?.querySelector('textarea')?.focus({ preventScroll: true });
      });
    }
  }

  function renderBatch() {
    const targets = selectedRequests();
    if (!targets.length) {
      batchReason = '';
      const textarea = batch.querySelector('textarea');
      if (textarea) textarea.value = '';
    }
    batch.hidden = targets.length < 2;
    batch.replaceChildren();
    if (batch.hidden) return;
    const reason = h('textarea', { rows: 2, maxlength: 1000, required: true, value: batchReason, disabled: busy,
      oninput: event => { batchReason = event.target.value; event.target.setCustomValidity(''); } });
    const blocked = targets.some(request => request.sessionState === 'in_review');
    batch.append(h('h3', {}, `${targets.length} requests selected`),
      h('p', {}, `${targets[0].subject} · ${targets[0].sectionName || ''} · ${targets[0].date} · Period ${targets[0].period}`),
      h('p', { className: 'muted' }, 'Batch actions apply to one class session at a time'),
      h('label', {}, 'Shared decision reason', reason), templates(reason, value => { batchReason = value; }),
      h('div', { className: 'actions' },
        button('Approve selected', () => resolve(targets, 'approved', reason, true), { disabled: busy || blocked, className: 'primary' }),
        button('Decline selected', () => resolve(targets, 'declined', reason, true), { disabled: busy }),
        button('Clear selection', () => { selected.clear(); preserveScroll(renderList); }, { disabled: busy })));
    if (blocked) batch.append(h('p', { role: 'note', className: 'notice' },
      'This register has an unfinished draft. Finish reviewing it before approving this request.'));
    if (targets.length > 100) batch.append(h('p', { role: 'note', className: 'notice' },
      'Select 100 requests or fewer for each batch decision.'));
  }

  function renderCard(request) {
    const pending = request.state === 'pending';
    const blocked = pending && request.sessionState === 'in_review';
    const card = h('article', { className: 'teacher-request-card panel', tabindex: '-1',
      'data-request-id': request.id, 'aria-label': `${request.studentName}, Roll ${request.rollNumber}, ${request.subject}, ${request.date}, Period ${request.period}` });
    cards.set(request.id, card);
    const summary = h('div', { className: 'teacher-request-summary' },
      h('h3', {}, request.studentName), h('p', { className: 'muted' }, `Roll ${request.rollNumber}${request.sectionName ? ` · ${request.sectionName}` : ''}`),
      h('p', {}, request.subject, ' · ', h('time', { datetime: request.date }, request.date), ` · Period ${request.period}`),
      h('span', { className: 'badge', 'data-state': pending ? 'in_review' : request.state === 'approved' ? 'published' : 'cancelled' }, outcomeLabel(request)),
      h('span', { className: 'muted' }, ' · ', h('time', { datetime: request.createdAt, title: request.createdAt }, requestAge(request.createdAt))));
    if (pending) {
      const selectedSession = selectedRequests()[0]?.sessionId;
      const crossSession = selected.size > 0 && selectedSession !== request.sessionId;
      const checkbox = h('input', { type: 'checkbox', checked: selected.has(request.id), disabled: busy || crossSession,
        'aria-label': `Select request from ${request.studentName}, Roll ${request.rollNumber}`,
        ...(crossSession ? { title: 'Batch actions apply to one class session at a time' } : {}),
        onchange: event => {
          const session = selectedRequests()[0]?.sessionId;
          if (event.target.checked && selected.size && session !== request.sessionId) {
            event.target.checked = false;
            announce('Batch actions apply to one class session at a time');
            return;
          }
          if (event.target.checked) selected.add(request.id);
          else selected.delete(request.id);
          preserveScroll(() => { renderList(); cards.get(request.id)?.querySelector('input[type="checkbox"]')?.focus({ preventScroll: true }); });
        } });
      summary.prepend(h('label', {}, checkbox, ' Select request'));
      if (crossSession) summary.append(h('p', { className: 'muted' }, 'Batch actions apply to one class session at a time'));
    }
    card.append(summary);
    if (request.subjectStanding) {
      const { attended, held, percent } = request.subjectStanding;
      const percentage = percent !== null && percent !== undefined && Number.isFinite(Number(percent))
        ? `${Number(percent).toFixed(1)}%` : '—';
      card.append(h('p', { className: 'correction-standing' }, `Subject attendance: ${attended}/${held} · ${percentage}`));
    }
    if (request.recentMarks?.length) {
      const marks = request.recentMarks.slice(-5);
      const markCode = { present: 'P', absent: 'A', excused: 'E' };
      card.append(h('p', { 'aria-label': `Recent marks: ${marks.join(', ')}` },
        `Recent marks: ${marks.map(mark => markCode[mark] ?? '?').join(' · ')}`));
    }
    card.append(h('div', { className: 'teacher-request-body' }, h('h4', {}, 'Student explanation'), h('p', {}, request.reason)));
    if (blocked) card.append(h('div', { className: 'notice correction-draft-warning', role: 'note' },
      h('strong', {}, 'This register has an unfinished draft. Finish reviewing it before approving this request.'),
      button('Open register', () => openSession(request.sessionId), { disabled: busy })));
    if (!evidenceNodes.has(request.id)) evidenceNodes.set(request.id,
      h('div', { className: 'teacher-request-evidence', 'aria-live': 'polite' }));
    const evidence = evidenceNodes.get(request.id);
    const viewEvidence = button('View recorded mark', async () => {
      if (typeof loadEvidence !== 'function') return;
      viewEvidence.disabled = true;
      evidence.setAttribute('aria-busy', 'true');
      try { await loadEvidence(request, evidence); }
      catch (error) { announce(error?.message || 'The recorded mark could not be opened.', 'error'); }
      finally { viewEvidence.disabled = false; evidence.removeAttribute('aria-busy'); }
    }, { disabled: typeof loadEvidence !== 'function' });
    card.append(h('div', { className: 'actions' }, viewEvidence,
      button('Open register', () => openSession(request.sessionId), { disabled: busy })), evidence);
    if (!pending) {
      if (request.decisionReason) card.append(h('h4', {}, 'Decision reason'), h('p', {}, request.decisionReason));
      if (request.decidedAt) card.append(h('p', { className: 'muted' }, 'Resolved ',
        h('time', { datetime: request.decidedAt, title: request.decidedAt }, requestAge(request.decidedAt))));
      return card;
    }
    const reason = h('textarea', { rows: 2, maxlength: 1000, required: true,
      value: drafts.get(request.id) ?? '', disabled: busy,
      oninput: event => { drafts.set(request.id, event.target.value); event.target.setCustomValidity(''); } });
    card.append(h('label', {}, 'Decision reason', reason),
      templates(reason, value => drafts.set(request.id, value)),
      h('p', { className: 'muted' }, 'Resolve & next: after a decision, focus moves to the next pending request.'),
      h('div', { className: 'actions' },
        button('Approve and mark present', () => resolve([request], 'approved', reason, false),
          { className: 'primary', disabled: busy || blocked }),
        button('Decline', () => resolve([request], 'declined', reason, false), { disabled: busy })));
    return card;
  }

  function renderList() {
    for (const id of selected) {
      if (!requests.some(request => request.id === id && request.state === 'pending')) selected.delete(id);
    }
    for (const control of filterPanel.querySelectorAll('input, select, button')) control.disabled = busy;
    list.setAttribute('aria-busy', String(busy));
    cards.clear();
    const groups = filterAndGroupRequests(requests, filters);
    visibleRequests = groups.flatMap(group => group.items);
    result.textContent = `${visibleRequests.length} ${visibleRequests.length === 1 ? 'request' : 'requests'} · ${requests.filter(request => request.state === 'pending').length} pending`;
    const children = groups.filter(group => group.items.length).map(group => group.label === null
      ? group.items.map(renderCard)
      : h('section', { className: 'correction-request-group', 'aria-label': group.label },
        h('h3', {}, group.label), group.items.map(renderCard)));
    list.replaceChildren(...children.flat());
    if (!visibleRequests.length) list.append(h('p', { className: 'empty-state' }, 'No correction requests match these filters.'));
    renderBatch();
  }

  persist();
  container.replaceChildren(heading, filterPanel, result, feedback, batch, list);
  renderList();
  onPendingCount(requests.filter(request => request.state === 'pending').length);
}

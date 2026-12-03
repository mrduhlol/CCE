function sessionLabel(item) {
  return `${item.subject}, ${item.date}, period ${item.period}`;
}

const subjectKey = subject => subject.toLowerCase();

export async function render({ root, api, h, notify }) {
  const announce = typeof notify === 'function' ? notify : () => {};
  try {
    const [data, requests] = await Promise.all([api('/api/student'), api('/api/corrections')]);
    const subjects = Array.isArray(data.subjects) ? data.subjects : [];
    const missed = Array.isArray(data.missed) ? data.missed : [];
    const pending = Array.isArray(data.pending) ? data.pending : [];
    const excused = Array.isArray(data.excused) ? data.excused : [];
    const required = Number(data.cutoff);
    const meetsCutoff = data.overall.held && data.overall.percent >= required;
    const totals = [
      ['Attended', data.overall.attended],
      ['Missed', missed.length],
      ['Excused', excused.length],
      ['Awaiting publication', pending.length],
    ];
    const options = new Map();
    for (const { subject } of [...subjects, ...missed, ...pending, ...excused]) {
      const key = subjectKey(subject);
      if (!options.has(key)) options.set(key, subject);
    }
    const filter = h('select', { id: 'record-subject' }, h('option', { value: '' }, 'All subjects'),
      [...options].map(([value, subject]) => h('option', { value }, subject)));
    const requestList = h('ul', { className: 'record-list' });
    function showRequests() {
      requestList.replaceChildren(...(requests.length ? requests.map(item => h('li', {},
        h('strong', {}, sessionLabel(item)), h('p', {}, item.state === 'pending' ? 'Pending' :
          item.state === 'approved' ? 'Approved' : 'Declined'),
        item.decisionReason ? h('p', {}, item.decisionReason) : null,
      )) : [h('li', {}, 'No correction requests.')]));
    }
    function requestControl(item) {
      if (requests.some(entry => entry.sessionId === item.sessionId && entry.state === 'pending')) {
        return h('span', { className: 'badge' }, 'Correction pending');
      }
      const reason = h('textarea', { required: true, rows: 2, maxlength: 750 });
      const submit = h('button', { type: 'submit' }, 'Send request');
      const details = h('details', {}, h('summary', {}, 'Request a correction'),
        h('form', { onsubmit: async event => {
          event.preventDefault();
          submit.disabled = true;
          try {
            const result = await api('/api/corrections', { method: 'POST',
              body: { sessionId: item.sessionId, reason: reason.value } });
            requests.unshift({ ...item, ...result });
            const state = h('span', { className: 'badge', tabindex: '-1' }, 'Correction pending');
            details.replaceWith(state);
            state.focus();
            showRequests();
            notify('Correction request sent.');
          } catch (error) {
            notify(error.message, 'error');
          } finally {
            submit.disabled = false;
          }
        } }, h('label', {}, 'What should the teacher check?', reason), submit));
      return details;
    }

    const missedList = h('ul', { 'data-list': 'missed' }, ...(missed.length
      ? missed.map(item => h('li', { 'data-subject': item.subject }, sessionLabel(item), requestControl(item)))
      : [h('li', {}, 'No missed sessions.') ]));
    const pendingList = h('ul', { 'data-list': 'pending' }, ...(pending.length
      ? pending.map(item => h('li', { 'data-subject': item.subject }, sessionLabel(item)))
      : [h('li', {}, 'No pending sessions.') ]));
    const excusedList = h('ul', { 'data-list': 'excused' }, ...(excused.length
      ? excused.map(item => h('li', { 'data-subject': item.subject }, sessionLabel(item)))
      : [h('li', {}, 'No excused classes.')]));

    filter.addEventListener('change', () => {
      for (const list of [missedList, pendingList, excusedList]) {
        list.querySelector('[data-filter-empty]')?.remove();
        const rows = [...list.querySelectorAll('[data-subject]')];
        for (const row of rows) row.hidden = Boolean(filter.value && subjectKey(row.dataset.subject) !== filter.value);
        if (rows.length && rows.every(row => row.hidden)) {
          list.append(h('li', { 'data-filter-empty': '', className: 'muted' }, 'No classes for this subject.'));
        }
      }
    });

    const page = h('div', { className: 'student-view' },
      h('section', { className: 'student-overview', 'aria-labelledby': 'overall-heading' },
        h('h2', { id: 'overall-heading' }, 'Overall attendance'),
        h('p', { className: 'attendance-total' }, data.overall.held ? `${data.overall.percent}%` : '—'),
        h('p', {}, data.overall.held ? `${data.overall.attended} of ${data.overall.held} ${data.overall.held === 1 ? 'class' : 'classes'} attended` : 'No counted classes yet.'),
        h('p', {}, `Required cutoff: ${required}%`),
        data.overall.held ? h('div', { className: 'attendance-meter' },
          h('progress', { max: 100, value: data.overall.percent, 'aria-label': 'Overall attendance percentage' }),
          h('p', {}, meetsCutoff ? 'Meets the attendance cutoff' : 'Below the attendance cutoff')) : null),
      h('dl', { className: 'student-counts', 'aria-label': 'Classes by attendance status' },
        totals.map(([label, value]) => h('div', {}, h('dt', {}, label), h('dd', {}, value)))),
      h('section', { 'aria-labelledby': 'subjects-heading' },
        h('h2', { id: 'subjects-heading' }, 'By subject'),
        subjects.length ? h('ul', { className: 'record-list' }, ...subjects.map(item => h('li', { className: 'subject-record' },
          h('button', { type: 'button', className: 'subject-link', onclick: () => {
            filter.value = subjectKey(item.subject);
            filter.dispatchEvent(new Event('change'));
            filter.focus();
          } }, item.subject),
          h('p', { className: 'subject-percent' }, item.held ? `${item.percent}%` : '—'),
          h('p', {}, `${item.attended} of ${item.held} attended`),
          h('p', { className: 'badge', 'data-state': item.held && item.percent < data.cutoff ? 'in_review' : 'neutral' },
            !item.held ? 'No counted classes' : item.percent < data.cutoff ? 'Below cutoff' : 'Meets cutoff'))))
          : h('p', {}, 'No published attendance by subject yet.')),
      h('section', { 'aria-labelledby': 'records-heading' },
        h('h2', { id: 'records-heading' }, 'Session records'),
        h('label', { htmlFor: 'record-subject' }, 'Filter by subject', filter),
        h('h3', {}, 'Missed sessions'), missedList,
        h('h3', {}, 'Awaiting publication'), pendingList,
        h('h3', {}, 'Excused classes'), excusedList,
        h('h3', {}, 'Correction requests'), requestList));
    showRequests();
    if (root?.replaceChildren) root.replaceChildren(page);
    return page;
  } catch (error) {
    announce(error?.message ?? 'Unable to load attendance.');
    const message = h('main', { 'data-page': 'student' }, h('h1', {}, 'Attendance'),
      h('p', { role: 'alert' }, 'Attendance could not be loaded. Please try again.'));
    if (root?.replaceChildren) root.replaceChildren(message);
    return message;
  }
}

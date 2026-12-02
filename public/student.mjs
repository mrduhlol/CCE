function sessionLabel(item) {
  return `${item.date} · Period ${item.period} · ${item.subject}`;
}

export async function render({ root, api, h, notify }) {
  const announce = typeof notify === 'function' ? notify : () => {};
  try {
    const [data, requests] = await Promise.all([api('/api/student'), api('/api/corrections')]);
    const subjects = Array.isArray(data.subjects) ? data.subjects : [];
    const missed = Array.isArray(data.missed) ? data.missed : [];
    const pending = Array.isArray(data.pending) ? data.pending : [];
    const excused = Array.isArray(data.excused) ? data.excused : [];
    const options = [...new Set([...subjects, ...missed, ...pending, ...excused].map(x => x.subject))];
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

    const page = h('div', { className: 'student-view' },
      h('section', { className: 'student-overview', 'aria-labelledby': 'overall-heading' },
        h('h2', { id: 'overall-heading' }, 'Overall attendance'),
        h('p', { className: 'attendance-total' }, data.overall.held ? `${data.overall.percent}%` : '—'),
        h('p', {}, data.overall.held ? `${data.overall.attended} of ${data.overall.held} classes attended` : 'No counted classes yet.'),
        h('p', {}, `Required cutoff: ${data.cutoff ?? 75}%`)),
      h('section', { 'aria-labelledby': 'subjects-heading' },
        h('h2', { id: 'subjects-heading' }, 'By subject'),
        subjects.length ? h('ul', { className: 'record-list' }, ...subjects.map(item => h('li', { className: 'subject-record' },
          h('h3', {}, item.subject),
          h('p', { className: 'subject-percent' }, item.held ? `${item.percent}%` : '—'),
          h('p', {}, `${item.attended} attended out of ${item.held} sessions`),
          h('p', {}, `Cutoff: ${data.cutoff ?? 75}%`),
          h('p', { className: 'badge' }, !item.held ? 'No counted classes' : item.percent < data.cutoff ? 'Below cutoff' : 'Meets cutoff'))))
          : h('p', {}, 'No published attendance by subject yet.')),
      h('section', { 'aria-labelledby': 'records-heading' },
        h('h2', { id: 'records-heading' }, 'Session records'),
        h('label', {}, 'Filter by subject ', h('select', {
          'aria-label': 'Filter sessions by subject',
          onchange: event => {
            const selected = event.target.value;
            for (const list of [missedList, pendingList, excusedList]) {
              for (const row of list.children ?? []) {
                row.hidden = Boolean(selected && row.hasAttribute('data-subject') && row.getAttribute('data-subject') !== selected);
              }
            }
          },
        }, h('option', { value: '' }, 'All subjects'), ...options.map(subject => h('option', { value: subject }, subject)))),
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

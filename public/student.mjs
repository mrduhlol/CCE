function element(h, tag, attrs, ...children) {
  return h(tag, attrs, ...children);
}

function sessionLabel(item) {
  return `${item.date} · Period ${item.period} · ${item.subject}`;
}

export async function render({ root, api, h, notify, user }) {
  const announce = typeof notify === 'function' ? notify : () => {};
  try {
    const data = await api('/api/student');
    const subjects = Array.isArray(data.subjects) ? data.subjects : [];
    const missed = Array.isArray(data.missed) ? data.missed : [];
    const pending = Array.isArray(data.pending) ? data.pending : [];
    const options = ['All subjects', ...new Set([...subjects, ...missed, ...pending].map(x => x.subject))];

    const missedList = h('ul', { 'data-list': 'missed' }, ...(missed.length
      ? missed.map(item => h('li', { 'data-subject': item.subject }, sessionLabel(item)))
      : [h('li', {}, 'No missed sessions.') ]));
    const pendingList = h('ul', { 'data-list': 'pending' }, ...(pending.length
      ? pending.map(item => h('li', { 'data-subject': item.subject }, sessionLabel(item)))
      : [h('li', {}, 'No pending sessions.') ]));

    const page = h('main', { 'data-page': 'student' },
      h('header', {}, h('h1', {}, 'Attendance'),
        user?.name ? h('p', {}, `Hello, ${user.name}`) : null),
      h('section', { 'aria-labelledby': 'overall-heading' },
        h('h2', { id: 'overall-heading' }, 'Overall attendance'),
        h('p', {}, `${data.overall?.percent ?? 0}%`),
        h('p', {}, `${data.overall?.attended ?? 0} attended out of ${data.overall?.held ?? 0} sessions`),
        h('p', {}, `Required cutoff: ${data.cutoff ?? 75}%`)),
      h('section', { 'aria-labelledby': 'subjects-heading' },
        h('h2', { id: 'subjects-heading' }, 'By subject'),
        subjects.length ? h('ul', {}, ...subjects.map(item => h('li', {},
          h('h3', {}, item.subject),
          h('p', {}, `${item.percent}%`),
          h('p', {}, `${item.attended} attended out of ${item.held} sessions`),
          h('p', {}, `Cutoff: ${data.cutoff ?? 75}%`),
          h('p', {}, item.percent < (data.cutoff ?? 75) ? 'Below cutoff' : 'At or above cutoff'))))
          : h('p', {}, 'No published attendance by subject yet.')),
      h('section', { 'aria-labelledby': 'records-heading' },
        h('h2', { id: 'records-heading' }, 'Session records'),
        h('label', {}, 'Filter by subject ', h('select', {
          'aria-label': 'Filter sessions by subject',
          onchange: event => {
            const selected = event.target.value;
            for (const list of [missedList, pendingList]) {
              for (const row of list.children ?? []) {
                row.hidden = selected !== 'All subjects' && row.getAttribute?.('data-subject') !== selected;
              }
            }
          },
        }, ...options.map((subject, index) => h('option', { value: index ? subject : 'All subjects' }, subject)))),
        h('h3', {}, 'Missed sessions'), missedList,
        h('h3', {}, 'Pending sessions'), pendingList));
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

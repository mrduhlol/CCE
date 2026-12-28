function formatTimestamp(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  });
}

export function mountMailbox({ user, toggle, badge, panel, h, api, notify, signal }) {
  const isStaff = user && (user.role === 'admin' || user.role === 'teacher');
  toggle.hidden = !isStaff;
  panel.hidden = true;
  panel.replaceChildren();
  toggle.setAttribute('aria-expanded', 'false');
  badge.hidden = true;
  badge.textContent = '';
  if (!isStaff) return;

  const isAdmin = user.role === 'admin';
  let open = false;
  let loading = false;
  let sending = false;
  let data = { messages: [], teachers: [], unreadCount: 0 };

  function updateBadge() {
    const count = isAdmin ? 0 : (data.unreadCount ?? 0);
    badge.textContent = count > 99 ? '99+' : count ? String(count) : '';
    badge.hidden = !count;
    toggle.setAttribute('aria-label', count
      ? `Mailbox, ${count} unread ${count === 1 ? 'message' : 'messages'}`
      : isAdmin ? 'Mailbox, notify teachers' : 'Mailbox');
  }

  function close({ restoreFocus = false } = {}) {
    if (!open) return;
    open = false;
    panel.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
    if (restoreFocus) toggle.focus();
  }

  async function refresh() {
    if (loading) return;
    loading = true;
    if (open) render();
    try {
      data = await api('/api/mail');
      if (signal?.aborted) return;
      updateBadge();
    } catch (error) {
      if (signal?.aborted) return;
      if (open) notify(error.message || 'Could not load mailbox.', 'error');
    } finally {
      loading = false;
      if (!signal?.aborted && open) render();
    }
  }

  async function markRead(payload) {
    try {
      const result = await api('/api/mail/read', { method: 'PUT', body: payload });
      if (signal?.aborted) return;
      data.unreadCount = result.unreadCount ?? 0;
      for (const message of data.messages) {
        if (payload.all || message.id === payload.messageId) message.read = true;
      }
      updateBadge();
      render();
    } catch (error) {
      if (!signal?.aborted) notify(error.message || 'Could not update message.', 'error');
    }
  }

  function render() {
    const closeButton = h('button', {
      type: 'button',
      className: 'mailbox-close',
      'aria-label': 'Close mailbox',
      onclick: () => close({ restoreFocus: true }),
    }, 'Close');

    const headerActions = [];
    if (!isAdmin && (data.unreadCount ?? 0) > 0) {
      headerActions.push(h('button', {
        type: 'button',
        onclick: () => markRead({ all: true }),
      }, 'Mark all read'));
    }
    headerActions.push(closeButton);

    const heading = h('div', { className: 'mailbox-head' },
      h('div', {},
        h('h2', {}, isAdmin ? 'Notify teachers' : 'Teacher mailbox'),
        h('p', { className: 'muted' }, isAdmin
          ? 'Send attendance modification requests or notices to teachers.'
          : 'Notices and attendance modification requests from administration.')),
      h('div', { className: 'mailbox-head-actions' }, ...headerActions));

    const children = [heading];

    if (isAdmin) {
      const recipient = h('select', { name: 'recipientId', required: true, 'aria-label': 'Recipient teacher' },
        h('option', { value: '', disabled: true, selected: true }, 'Choose a recipient'),
        h('option', { value: 'all' }, 'All teachers'),
        ...(data.teachers ?? []).map(teacher => h('option', { value: String(teacher.id) }, teacher.username)));
      const subject = h('input', {
        name: 'subject', required: true, maxlength: 150,
        placeholder: 'e.g. Attendance modification for CS-A Period 2',
      });
      const message = h('textarea', {
        name: 'body', required: true, maxlength: 2000, rows: 3,
        placeholder: 'Describe the attendance update or notice for the teacher...',
      });
      const submit = h('button', { type: 'submit', className: 'primary', disabled: sending },
        sending ? 'Sending…' : 'Send notice');
      const form = h('form', {
        className: 'mailbox-compose',
        onsubmit: async event => {
          event.preventDefault();
          if (sending) return;
          sending = true;
          submit.disabled = true;
          submit.textContent = 'Sending…';
          try {
            const created = await api('/api/mail', {
              method: 'POST',
              body: {
                recipientId: recipient.value === 'all' ? null : Number(recipient.value),
                subject: subject.value,
                body: message.value,
              },
            });
            if (signal?.aborted) return;
            data.messages = [created, ...(data.messages ?? [])];
            notify(`Notice sent to ${created.recipientName}.`);
            sending = false;
            render();
          } catch (error) {
            sending = false;
            submit.disabled = false;
            submit.textContent = 'Send notice';
            if (!signal?.aborted) notify(error.message || 'Could not send notice.', 'error');
          }
        },
      },
      h('label', {}, 'To', recipient),
      h('label', {}, 'Subject', subject),
      h('label', {}, 'Message', message),
      submit);
      children.push(form);
    }

    const listHeading = h('h3', { className: 'mailbox-section-title' },
      isAdmin ? 'Sent notices' : 'Inbox');
    children.push(listHeading);

    const messages = data.messages ?? [];
    if (loading && !messages.length) {
      children.push(h('p', { className: 'muted' }, 'Loading messages…'));
    } else if (!messages.length) {
      children.push(h('p', { className: 'muted' }, isAdmin
        ? 'No notices sent yet.'
        : 'No notices from administration yet.'));
    } else {
      const items = messages.map(item => {
        const unread = !isAdmin && !item.read;
        const meta = isAdmin
          ? `To ${item.recipientName} · ${formatTimestamp(item.createdAt)}${item.readCount ? ` · Read by ${item.readCount}` : ''}`
          : `From ${item.senderName} · ${item.recipientKey ? 'Direct' : 'All teachers'} · ${formatTimestamp(item.createdAt)}`;
        return h('li', { className: `mailbox-item${unread ? ' is-unread' : ''}` },
          h('div', { className: 'mailbox-item-top' },
            h('strong', {}, item.subject),
            unread ? h('span', { className: 'mailbox-unread-tag' }, 'Unread') : null),
          h('p', { className: 'mailbox-item-meta muted' }, meta),
          h('p', { className: 'mailbox-item-body' }, item.body),
          unread ? h('button', {
            type: 'button',
            className: 'mailbox-read-btn',
            onclick: () => markRead({ messageId: item.id }),
          }, 'Mark as read') : null);
      });
      children.push(h('ul', { className: 'mailbox-list' }, ...items));
    }

    panel.replaceChildren(...children);
  }

  toggle.addEventListener('click', () => {
    open = !open;
    panel.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    if (open) {
      render();
      void refresh();
    }
  }, { signal });

  document.addEventListener('keydown', event => {
    if (open && event.key === 'Escape') close({ restoreFocus: true });
  }, { signal });

  document.addEventListener('click', event => {
    if (!open) return;
    if (!panel.contains(event.target) && !toggle.contains(event.target)) close();
  }, { signal });

  updateBadge();
  void refresh();
}

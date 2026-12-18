import { mountMailbox } from './mailbox.mjs';

const landing = document.getElementById('landing');
const header = document.querySelector('.site-header');
const workspace = document.getElementById('workspace');
const title = document.getElementById('portal-title');
const description = document.getElementById('portal-description');
const portalRole = document.getElementById('portal-role');
const navigation = document.getElementById('portal-nav');
const portal = document.getElementById('portal');
const login = document.getElementById('login-form');
const loginNotice = document.getElementById('login-notice');
const password = login.elements.password;
const passwordToggle = document.getElementById('password-toggle');
const logout = document.getElementById('logout');
const mailboxToggle = document.getElementById('mailbox-toggle');
const mailboxBadge = document.getElementById('mailbox-badge');
const mailboxPanel = document.getElementById('mailbox-panel');
const notice = document.getElementById('notice');
const isTeacherSignIn = document.body.dataset.signIn === 'teacher';
const isAppPage = location.pathname === '/' || (location.pathname === '/teacher' && isTeacherSignIn);
const loginEndpoint = isTeacherSignIn ? '/api/teacher/login' : '/api/login';
if (isTeacherSignIn) header.querySelector('.wordmark').href = '/teacher';

const roles = {
  admin: { name: 'Administrator', title: 'Attendance by section',
    description: 'Track submissions, manage the register, and review corrections.',
    sections: [['Submissions', '.admin-overview', 'list'], ['Register setup', '.admin-setup', 'settings', 'Setup'],
      ['Corrections', '.correction-inbox', 'inbox']],
    load: () => import('./admin.mjs') },
  teacher: { name: 'Teacher', title: 'Teaching desk',
    description: 'Class registers and student correction requests.',
    sections: [],
    load: () => import('./teacher.mjs') },
  student: { name: 'Student', title: 'My attendance',
    description: 'Your attendance, by subject and class.',
    sections: [['Overview', '#overall-heading', 'trend'], ['By subject', '#subjects-heading', 'book', 'Subjects'],
      ['Class history', '#records-heading', 'list', 'History'], ['Inbox', '#student-inbox > summary', 'inbox'],
      ['Attendance tools', '.student-tools-grid', 'settings', 'Tools']],
    load: () => import('./student.mjs') },
};

const navigationIcons = {
  trend: 'M4 4v16h16M7 15l4-5 4 3 5-6',
  book: 'M12 6c-2-2-5-3-9-2v14c4-1 7 0 9 2 2-2 5-3 9-2V4c-4-1-7 0-9 2v14',
  list: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
  inbox: 'M4 5h16l2 9v5H2v-5l2-9Z M2 14h6l2 2h4l2-2h6',
  settings: 'M4 7h16M4 17h16M8 4v6M16 14v6',
  calendar: 'M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z M7 3v4m10-4v4M3 10h18m-12 5h6',
};
const svgNamespace = 'http://www.w3.org/2000/svg';

function navigationIcon(name) {
  const svg = document.createElementNS(svgNamespace, 'svg');
  for (const [attribute, value] of Object.entries({ class: 'nav-icon', viewBox: '0 0 24 24', fill: 'none',
    stroke: 'currentColor', 'stroke-width': 1.7, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) {
    svg.setAttribute(attribute, value);
  }
  const path = document.createElementNS(svgNamespace, 'path');
  path.setAttribute('d', navigationIcons[name]);
  svg.append(path);
  return svg;
}

let generation = 0;
let portalLifetime;
let suspendedRegister;

export function h(tag, attrs = {}, ...children) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs ?? {})) {
    if (name.startsWith('on') && typeof value === 'function') {
      element.addEventListener(name.slice(2).toLowerCase(), value);
    } else if (value !== null && value !== undefined && value !== false) {
      element.setAttribute(name === 'className' ? 'class' : name === 'htmlFor' ? 'for' : name,
        value === true ? '' : value);
    }
  }
  for (const child of children.flat(Infinity)) {
    if (child !== null && child !== undefined && child !== false) {
      element.append(child instanceof Node ? child : String(child));
    }
  }
  if (Object.hasOwn(attrs ?? {}, 'value')) element.value = attrs.value ?? '';
  return element;
}

function notify(message = '', kind = 'status') {
  const inPortal = landing.hidden;
  loginNotice.textContent = inPortal ? '' : message;
  notice.dataset.kind = kind;
  notice.textContent = inPortal ? message : '';
  notice.hidden = !notice.textContent;
}

async function api(path, { method = 'GET', body } = {}) {
  const hasBody = body !== undefined;
  let response;
  let data;
  try {
    response = await fetch(path, {
      method,
      cache: 'no-store',
      ...(hasBody ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    const contentType = response.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
    if (contentType !== 'application/json') throw new Error('Expected a JSON response.');
    data = await response.json();
  } catch {
    throw new Error('The attendance service is unavailable. Try again in a moment.');
  }
  if (!response.ok) {
    throw Object.assign(new Error(data?.error ?? 'The request could not be completed.'), { status: response.status });
  }
  return data;
}

async function show(user, { focus = false, destination = null } = {}) {
  const version = ++generation;
  suspendedRegister = undefined;
  discardRegister.hidden = true;
  portalLifetime?.abort();
  const lifetime = new AbortController();
  portalLifetime = lifetime;
  const role = user && roles[user.role];
  landing.hidden = Boolean(role);
  header.hidden = !role;
  document.getElementById('account-username').textContent = role ? user.username : '';
  document.getElementById('account-role').textContent = role ? role.name : '';
  const avatar = document.getElementById('account-avatar');
  if (avatar) {
    avatar.src = role && user.avatar ? user.avatar : '';
    avatar.hidden = !(role && user.avatar);
  }
  workspace.hidden = !role;
  logout.hidden = !role;
  mountMailbox({ user: role ? user : null, toggle: mailboxToggle, badge: mailboxBadge, panel: mailboxPanel, h, api, notify, signal: lifetime.signal });
  document.body.dataset.portal = role ? user.role : 'landing';
  portal.replaceChildren();
  navigation.replaceChildren();
  if (!role) {
    title.textContent = '';
    if (focus) login.elements.username.focus();
    return;
  }

  title.textContent = role.title;
  description.textContent = role.description;
  portalRole.textContent = role.name;
  title.tabIndex = -1;
  const content = h('div', { className: `portal-content portal-${user.role}` });
  portal.append(content);
  content.textContent = 'Loading attendance…';
  if (focus) title.focus();

  const current = () => version === generation;
  const links = role.sections.map(([name, selector, icon, short = name], index) =>
    h('button', { type: 'button', 'aria-label': name, onclick: () => {
      const target = content.querySelector(selector);
      if (!target || target.closest('[hidden]')) return show(user, { destination: index });
      jump(target, index);
    } }, navigationIcon(icon), h('span', { className: 'nav-label' }, name),
    h('span', { className: 'nav-label-short', 'aria-hidden': 'true' }, short)));
  function jump(target, index) {
    links.forEach((link, position) => {
      if (position === index) link.setAttribute('aria-current', 'location');
      else link.removeAttribute('aria-current');
    });
    if (target.matches('#student-inbox > summary')) target.parentElement.open = true;
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'start' });
  }
  links[destination ?? 0]?.setAttribute('aria-current', 'location');
  navigation.append(...links);
  const signInAgain = 'Sign in with the same teacher account to continue this register.';
  async function handleSessionChange() {
    if (!current() || suspendedRegister) return;
    if (user.role === 'teacher' && content.querySelector('.teacher-editor-fields')) {
      const previousFocus = document.activeElement;
      suspendedRegister = { user, restore() {
        suspendedRegister = undefined;
        discardRegister.hidden = true;
        landing.hidden = true;
        header.hidden = workspace.hidden = logout.hidden = false;
        document.body.dataset.portal = user.role;
        const target = content.contains(previousFocus) ? previousFocus : content.querySelector('.teacher-editor-heading h2');
        target?.focus();
        notify('Signed in again. Review your register before saving.');
      } };
      landing.hidden = false;
      header.hidden = workspace.hidden = logout.hidden = true;
      document.body.dataset.portal = 'landing';
      login.elements.username.value = user.username;
      discardRegister.hidden = false;
      password.focus();
      notify(signInAgain, 'error');
    } else {
      await show(null, { focus: true });
      notify('Your session ended. Sign in again.', 'error');
    }
  }
  document.addEventListener('visibilitychange', async () => {
    if (document.hidden || suspendedRegister) return;
    try {
      const account = await api('/api/me');
      if (account?.id !== user.id || account?.role !== user.role) await handleSessionChange();
    } catch {
      // Keep the portal intact during temporary connection failures.
    }
  }, { signal: lifetime.signal });
  const guardedApi = async (...args) => {
    if (!current()) throw new Error('This portal has been closed.');
    if (suspendedRegister) throw new Error(signInAgain);
    try {
      const result = await api(...args);
      if (!current()) throw new Error('This portal has been closed.');
      return result;
    } catch (error) {
      if (current() && error.status === 401) {
        await handleSessionChange();
        if (suspendedRegister) throw new Error(signInAgain);
      }
      throw error;
    }
  };

  try {
    const { render } = await role.load();
    if (!current()) return;
    content.replaceChildren();
    await render({ root: content, api: guardedApi, h, user, signal: lifetime.signal,
      notify: (...args) => { if (current()) notify(...args); } });
    const target = destination === null ? null : content.querySelector(role.sections[destination][1]);
    if (current() && target) jump(target, destination);
  } catch (error) {
    if (current()) {
      content.replaceChildren(h('button', { type: 'button', onclick: () => {
        notify();
        show(user);
      } }, 'Try again'));
      notify(error.message, 'error');
    }
  }
}

function setPasswordVisibility(visible) {
  password.type = visible ? 'text' : 'password';
  passwordToggle.setAttribute('aria-label', visible ? 'Hide password' : 'Show password');
}

passwordToggle.hidden = false;
passwordToggle.addEventListener('click', () => setPasswordVisibility(password.type === 'password'));
const discardRegister = h('button', { type: 'button', hidden: true, onclick: () => {
  login.reset();
  setPasswordVisibility(false);
  notify();
  show(null, { focus: true });
} }, 'Discard register and switch account');
login.append(discardRegister);

login.addEventListener('submit', async event => {
  event.preventDefault();
  if (!isAppPage) {
    notify('Open the running attendance app to sign in.', 'error');
    return;
  }
  const button = login.querySelector('[type="submit"]');
  const form = new FormData(login);
  button.disabled = true;
  discardRegister.disabled = true;
  button.textContent = 'Signing in…';
  notify();
  try {
    const username = String(form.get('username')).trim();
    const resume = suspendedRegister;
    if (resume && username !== resume.user.username) throw new Error('Use the teacher account that opened this register.');
    const user = await api(loginEndpoint, { method: 'POST', body: {
      username,
      password: String(form.get('password')),
    } });
    if (resume && (user.id !== resume.user.id || user.role !== resume.user.role)) {
      await api('/api/logout', { method: 'POST' });
      throw new Error('Use the teacher account that opened this register.');
    }
    login.reset();
    setPasswordVisibility(false);
    if (resume) resume.restore();
    else await show(user, { focus: true });
  } catch (error) {
    notify(error.message, 'error');
    password.focus();
    password.select();
  } finally {
    button.disabled = false;
    discardRegister.disabled = false;
    button.textContent = 'Sign in';
  }
});

logout.addEventListener('click', async () => {
  if (portal.firstElementChild?.dispatchEvent(new Event('portal:leave', { cancelable: true })) === false) return;
  logout.disabled = true;
  try {
    await api('/api/logout', { method: 'POST' });
    notify();
    await show(null, { focus: true });
  } catch (error) {
    notify(error.message, 'error');
  } finally {
    logout.disabled = false;
  }
});

async function restore() {
  if (!isAppPage) return;
  const version = generation;
  try {
    const user = await api('/api/me');
    if (version === generation) await show(isTeacherSignIn && user?.role !== 'teacher' ? null : user);
  } catch {
    if (version === generation) await show(null);
  }
}

window.addEventListener('pagehide', () => {
  portalLifetime?.abort();
  suspendedRegister = undefined;
  discardRegister.hidden = true;
  portal.replaceChildren();
  workspace.hidden = true;
  header.hidden = true;
  logout.hidden = true;
  generation++;
});
window.addEventListener('pageshow', event => {
  if (event.persisted) restore();
});

restore();

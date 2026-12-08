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
const notice = document.getElementById('notice');
const isAppPage = location.pathname === '/';

const roles = {
  admin: { name: 'Administrator', title: 'Attendance by section',
    description: 'Monitor submissions and manage the class register.',
    sections: [['Class submissions', '.admin-overview'], ['Register setup', '.admin-setup'], ['Corrections', '.correction-inbox']],
    load: () => import('./admin.mjs') },
  teacher: { name: 'Teacher', title: 'Class register',
    description: 'Open a class, mark attendance, and review corrections.',
    sections: [['Teaching sessions', '.teacher-sessions'], ['Corrections', '.correction-inbox']],
    load: () => import('./teacher.mjs') },
  student: { name: 'Student', title: 'My attendance',
    description: 'See where you stand and check the classes behind each total.',
    sections: [['Overview', '#overall-heading'], ['By subject', '#subjects-heading'], ['Class history', '#records-heading'],
      ['Inbox', '#student-inbox > summary'], ['Attendance tools', '.student-tools-grid']],
    load: () => import('./student.mjs') },
};

let generation = 0;
let portalLifetime;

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
  portalLifetime?.abort();
  const lifetime = new AbortController();
  portalLifetime = lifetime;
  const role = user && roles[user.role];
  landing.hidden = Boolean(role);
  header.hidden = !role;
  workspace.hidden = !role;
  logout.hidden = !role;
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
  const links = role.sections.map(([name, selector], index) =>
    h('button', { type: 'button', onclick: () => {
      const target = content.querySelector(selector);
      if (!target || target.closest('[hidden]')) return show(user, { destination: index });
      jump(target, index);
    } }, name));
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
  links[destination ?? 0].setAttribute('aria-current', 'location');
  navigation.append(...links);
  const guardedApi = async (...args) => {
    if (!current()) throw new Error('This portal has been closed.');
    try {
      const result = await api(...args);
      if (!current()) throw new Error('This portal has been closed.');
      return result;
    } catch (error) {
      if (current() && error.status === 401) {
        await show(null, { focus: true });
        notify('Your session ended. Sign in again.', 'error');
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

login.addEventListener('submit', async event => {
  event.preventDefault();
  if (!isAppPage) {
    notify('Open the running attendance app to sign in.', 'error');
    return;
  }
  const button = login.querySelector('[type="submit"]');
  const form = new FormData(login);
  button.disabled = true;
  button.textContent = 'Signing in…';
  notify();
  try {
    const user = await api('/api/login', { method: 'POST', body: {
      username: String(form.get('username')).trim(),
      password: String(form.get('password')),
    } });
    login.reset();
    setPasswordVisibility(false);
    await show(user, { focus: true });
  } catch (error) {
    notify(error.message, 'error');
    password.focus();
    password.select();
  } finally {
    button.disabled = false;
    button.textContent = 'Sign in';
  }
});

logout.addEventListener('click', async () => {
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
    if (version === generation) await show(user);
  } catch {
    if (version === generation) await show(null);
  }
}

window.addEventListener('pagehide', () => {
  portalLifetime?.abort();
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

import { callGroq, createSessionTracker, pickRoute, routeMessage } from './router.js';

const MAX_CELLS = 20;
const WHY = { load: 'High traffic', error: 'Primary failed' };
const SCENARIOS = {
  quiet: { users: 3, threshold: 10, fail: false, message: 'Hello, is anyone there?' },
  busy: { users: 12, threshold: 10, fail: false, message: 'Can you still answer when it is busy?' },
  down: { users: 3, threshold: 10, fail: true, message: 'What happens if the primary key fails?' },
};

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

const sessionId = 'session-' + Math.random().toString(36).slice(2, 10);
const sessions = createSessionTracker();
const tally = { primary: 0, fallback: 0, failed: 0 };

let server = null; // last /api/status answer, or null when there is no backend
let busy = false;
let paths = {};

// Settings on the page

const simulatedUsers = () => Number($('users').value);
const threshold = () => Number($('threshold').value);
const failPrimary = () => $('failPrimary').checked;
const typedKeys = () => ({ primary: $('key1').value.trim(), fallback: $('key2').value.trim() });

// 'server' uses the backend, 'direct' calls Groq from this page, 'simulated' needs no keys
function mode() {
  const { primary, fallback } = typedKeys();
  if (server?.keysConfigured) return 'server';
  if (primary && fallback) return server ? 'server' : 'direct';
  return 'simulated';
}

const realUsers = () => (mode() === 'server' ? server.activeUsers : sessions.count());

// Drawing

function render() {
  const real = realUsers();
  const active = simulatedUsers() + real;
  const route = pickRoute(active, threshold());
  const onPrimary = route === 'primary';

  $('panel').dataset.route = route;
  $('activeCount').textContent = active;
  $('activeLabel').textContent = `active ${active === 1 ? 'user' : 'users'}${real ? `, ${real} of them real` : ''}`;
  $('usersValue').textContent = simulatedUsers();
  $('thresholdValue').textContent = `${threshold()} active ${threshold() === 1 ? 'user' : 'users'}`;
  $('cells').style.setProperty('--at', threshold());
  [...$('cells').children].forEach((cell, i) => cell.classList.toggle('on', i < active));

  $('stationPrimary').classList.toggle('live', onPrimary && !failPrimary());
  $('stationPrimary').classList.toggle('failing', failPrimary());
  $('stationFallback').classList.toggle('live', !onPrimary);
  $('statePrimary').textContent = failPrimary() ? 'Returns errors' : onPrimary ? 'In use' : 'Over the limit';
  $('stateFallback').textContent = onPrimary ? 'On standby' : 'In use';

  const current = mode();
  $('mode').textContent = {
    simulated: 'Simulated replies. Add two Groq keys to get real ones.',
    direct: 'Real replies from Groq, requested by this page.',
    server: 'Real replies from Groq, requested by your local server.',
  }[current];
  $('keysForm').hidden = Boolean(server?.keysConfigured);
  $('keysNote').textContent = server?.keysConfigured
    ? 'Using the keys from .env.'
    : server
      ? 'Optional. Sent to your local server with each message, and not stored.'
      : 'Optional. Sent from this page straight to Groq, and not stored.';
}

// Lines up the tracks with the row of cells and the two stations
function drawTracks() {
  const box = $('junction').getBoundingClientRect();
  const cells = $('cells').getBoundingClientRect();
  const sideBySide = cells.right <= box.left + 1;

  const y1 = sideBySide ? cells.top + cells.height / 2 - box.top : 48;
  const y2 = y1 + 92;
  const start = sideBySide ? 0 : 20;
  const end = box.width - $('stationPrimary').offsetWidth - 36;
  const split = start + Math.max(16, (end - start) * 0.24);

  // 45 degrees, or steeper when there is little room before the station
  const bend = 20;
  const drop = y2 - y1;
  const run = Math.min(drop, end - split - bend - 4);
  const corner = bend / Math.hypot(run, drop);
  const branch =
    `L${split + run * (1 - corner)} ${y2 - drop * corner} ` +
    `Q${split + run} ${y2} ${split + run + bend} ${y2} H${end}`;
  $('approach').setAttribute('d', `M${start} ${y1} H${split}`);
  $('points').setAttribute('cx', split);
  $('points').setAttribute('cy', y1);
  $('trackPrimary').setAttribute('d', `M${split} ${y1} H${end}`);
  $('trackFallback').setAttribute('d', `M${split} ${y1} ${branch}`);

  paths = {
    primary: `M${start} ${y1} H${end}`,
    fallback: `M${start} ${y1} H${split} ${branch}`,
    back: `M${end} ${y1} H${split}`,
    retry: `M${split} ${y1} ${branch}`,
  };

  $('stationPrimary').style.top = `${y1 - 12}px`;
  $('stationFallback').style.top = `${y2 - 12}px`;
  $('junction').style.minHeight = `${y2 + 56}px`;
}

async function moveDot(path, duration) {
  const dot = $('dot');
  dot.style.offsetPath = `path("${paths[path]}")`;
  dot.style.offsetDistance = '100%';
  dot.classList.add('shown');
  if (reducedMotion.matches) return;
  await dot.animate({ offsetDistance: ['0%', '100%'] }, { duration, easing: 'ease-in-out' }).finished;
}

async function showRetry() {
  $('dot').classList.add('failed');
  await sleep(reducedMotion.matches ? 0 : 350);
  await moveDot('back', 350);
  $('dot').classList.remove('failed');
  $('panel').dataset.route = 'fallback';
  await moveDot('retry', 500);
}

function hideDot() {
  $('dot').classList.remove('shown', 'failed');
}

// Chat and request list

function addMessage(kind, text) {
  $('empty')?.remove();
  const el = document.createElement('div');
  el.className = `msg ${kind}`;
  const p = document.createElement('p');
  p.textContent = text; // never as HTML: replies are untrusted
  el.append(p);
  $('messages').append(el);
  $('messages').scrollTop = $('messages').scrollHeight;
  return el;
}

function addReply(result) {
  const el = addMessage('reply', result.reply);
  const route = document.createElement('p');
  route.className = `route ${result.usedFallback ? 'fallback' : 'primary'}`;
  route.textContent = result.notice ?? 'Answered by the primary key.';
  el.append(route);
  $('messages').scrollTop = $('messages').scrollHeight;
}

function addLogRow(message, outcome, why) {
  tally[outcome] += 1;
  const row = document.createElement('tr');
  const key = { primary: 'Primary', fallback: 'Fallback', failed: 'None' }[outcome];
  for (const text of [new Date().toTimeString().slice(0, 8), message, key, why]) {
    const cell = document.createElement('td');
    cell.textContent = text;
    cell.title = text;
    row.append(cell);
  }
  row.children[2].className = outcome;
  $('log').prepend(row);
  $('logWrap').hidden = false;
  $('tally').textContent =
    `${tally.primary} on the primary key, ${tally.fallback} on the fallback` +
    (tally.failed ? `, ${tally.failed} failed.` : '.');
}

// Sending

function simulatedReply({ reason, activeUsers, threshold }) {
  const users = `${activeUsers} active ${activeUsers === 1 ? 'user' : 'users'}`;
  if (reason === 'load') return `Simulated reply. With ${users} and a limit of ${threshold}, your message went to the fallback key.`;
  if (reason === 'error') return 'Simulated reply. The primary key returned error 429, so your message was sent again with the fallback key.';
  return `Simulated reply. With ${users} and a limit of ${threshold}, your message went to the primary key.`;
}

async function deliver(message, activeUsers) {
  const current = mode();
  const keys = typedKeys();

  if (current === 'server') {
    const res = await fetch('api/chat', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-session-id': sessionId,
        'x-ghost-users': String(simulatedUsers()),
        'x-fail-primary': failPrimary() ? '1' : '0',
      },
      body: JSON.stringify({ message, key1: keys.primary, key2: keys.fallback, threshold: threshold() }),
    });
    const data = await res.json();
    if (!res.ok) throw Object.assign(new Error(data.error), { status: res.status });
    server.activeUsers = Math.max(0, data.activeUsers - simulatedUsers());
    return data;
  }

  const result = await routeMessage({
    activeUsers,
    threshold: threshold(),
    call: async (route) => {
      if (current === 'simulated') await sleep(400);
      if (route === 'primary' && failPrimary()) {
        throw Object.assign(new Error('Simulated rate limit'), { status: 429 });
      }
      return current === 'simulated' ? '' : callGroq(keys[route], message);
    },
  });
  if (current === 'simulated') result.reply = simulatedReply(result);
  return result;
}

function keysComplete() {
  const { primary, fallback } = typedKeys();
  const complete = server?.keysConfigured || Boolean(primary) === Boolean(fallback);
  $('keysError').textContent = complete ? '' : 'Enter both keys, or clear both to use simulated replies.';
  if (!complete) {
    $('keys').open = true;
    $(primary ? 'key2' : 'key1').focus();
  }
  return complete;
}

function setBusy(value) {
  busy = value;
  for (const el of document.querySelectorAll('button, .panel input')) el.disabled = value;
}

async function send(message) {
  if (busy || !message || !keysComplete()) return false;
  setBusy(true);

  if (mode() === 'server' && sessions.count() === 0) server.activeUsers += 1;
  sessions.register(sessionId);
  render();

  addMessage('user', message);
  const pending = addMessage('pending', 'Waiting for a reply');
  const activeUsers = simulatedUsers() + realUsers();

  try {
    const [result] = await Promise.all([
      deliver(message, activeUsers),
      moveDot(pickRoute(activeUsers, threshold()), 700),
    ]);
    if (result.reason === 'error') await showRetry();
    pending.remove();
    addReply(result);
    addLogRow(message, result.usedFallback ? 'fallback' : 'primary', WHY[result.reason] ?? 'Normal');
  } catch (err) {
    pending.remove();
    const hint = err.status === 401 ? ' Check your Groq keys.' : '';
    addMessage('error', `No reply: ${err.message.replace(/\.?$/, '.')}${hint}`);
    addLogRow(message, 'failed', err.status ? `Error ${err.status}` : 'No connection');
  } finally {
    hideDot();
    setBusy(false);
    render();
  }
  return true;
}

// Events

$('composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('input');
  const text = input.value.trim();
  if (busy || !text || !keysComplete()) return;
  input.value = '';
  input.style.height = '';
  await send(text);
  input.focus();
});

$('input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $('composer').requestSubmit();
  }
});

$('input').addEventListener('input', (e) => {
  e.target.style.height = 'auto';
  e.target.style.height = `${Math.min(e.target.scrollHeight + 2, 140)}px`;
});

for (const button of document.querySelectorAll('[data-scenario]')) {
  button.addEventListener('click', async () => {
    const { users, threshold: limit, fail, message } = SCENARIOS[button.dataset.scenario];
    $('users').value = users;
    $('threshold').value = limit;
    $('failPrimary').checked = fail;
    await send(message);
    button.focus({ preventScroll: true });
  });
}

for (const id of ['users', 'threshold', 'failPrimary', 'key1', 'key2']) {
  $(id).addEventListener('input', () => {
    $('keysError').textContent = '';
    render();
  });
}
$('keysForm').addEventListener('submit', (e) => e.preventDefault());

// Start

async function checkServer() {
  if (location.hostname.endsWith('.github.io')) return null; // the public demo has no backend
  try {
    const res = await fetch('api/status');
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

$('cells').append(...Array.from({ length: MAX_CELLS }, () => document.createElement('i')));
render();
drawTracks();
new ResizeObserver(drawTracks).observe($('panel'));
document.fonts.ready.then(drawTracks);

server = await checkServer();
if (server) $('threshold').value = Math.min(MAX_CELLS, server.threshold);
render();

// Keeps the count current as sessions expire, here or on the server
setInterval(async () => {
  if (busy) return;
  if (server) server = (await checkServer()) ?? server;
  if (!busy) render();
}, 5000);

const CELLS = 20;
const ROW = 76; // height of one provider in the routing panel
const WHY = {
  rate_limited: 'rate limited',
  server_error: 'server error',
  overloaded: 'overloaded',
  timeout: 'too slow',
  unreachable: 'not reachable',
  provider_auth: 'key rejected',
  model_not_found: 'model not found',
  circuit_open: 'resting',
  at_capacity: 'at capacity',
  unsupported: 'cannot do this',
  budget_exceeded: 'over budget',
  requests_per_minute: 'too many requests',
  tokens_per_minute: 'too many tokens',
  all_providers_failed: 'every provider failed',
  client_closed: 'cancelled',
  stream_cut: 'broke off',
};
const why = (reason) => WHY[reason] ?? String(reason ?? 'failed').replaceAll('_', ' ');

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

/** Creates an element. Text is always set as text, never as HTML. */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k in el) el[k] = v;
    else el.setAttribute(k, v);
  }
  el.append(...children.filter((c) => c !== null));
  return el;
}

function usd(value) {
  if (value === 0) return '$0';
  const digits = value >= 1 ? 2 : value >= 0.01 ? 3 : 5;
  return `$${value.toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: digits })}`;
}
const PERIOD = { day: 'today', week: 'this week', month: 'this month' };
const seconds = (ms) => (ms < 995 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);
const many = (n, word) => `${n.toLocaleString('en')} ${word}${n === 1 ? '' : 's'}`;

/**
 * Runs the dashboard. `call` has the shape of fetch: on a server it is fetch itself,
 * in the browser demo it goes straight to a gateway in the same page.
 */
export async function start({ call, adminKey, demo = null }) {
  let teams = [];
  let models = [];
  let requests = [];
  let paths = [];
  let busy = false;
  const teamKeys = new Map(); // keys for the playground, only in memory

  async function admin(method, path, body) {
    const res = await call(`/admin${path}`, {
      method,
      headers: { authorization: `Bearer ${adminKey}`, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    if (res.status === 204) return null;
    const json = await res.json();
    if (!res.ok) throw new Error(json.error.message);
    return json;
  }

  const team = () => teams.find((t) => t.id === $('team').value);
  const model = () => models.find((m) => m.name === $('model').value);
  const modelsOf = (t) => models.filter((m) => !t?.allowed_models || t.allowed_models.includes(m.name));

  // ------------------------------------------------------------ data

  async function refresh() {
    const [t, m, r] = await Promise.all([admin('GET', '/teams'), admin('GET', '/models'), admin('GET', '/requests?limit=50')]);
    teams = t.teams;
    models = m.models;
    requests = r.requests;
    fillSelect($('team'), teams.map((x) => [x.id, x.name]), 'No team yet');
    render();
  }

  function fillSelect(select, options, empty) {
    const list = options.length > 0 ? options : [['', empty]];
    const wanted = JSON.stringify(list);
    if (select.dataset.options === wanted) return;
    const chosen = select.value;
    select.dataset.options = wanted;
    select.replaceChildren(...list.map(([value, text]) => h('option', { value }, text)));
    if (list.some(([value]) => value === chosen)) select.value = chosen;
  }

  // ------------------------------------------------------------ routing panel

  function render() {
    fillSelect($('model'), modelsOf(team()).map((x) => [x.name, x.name]), 'None');
    renderBudget();
    renderStations();
    renderLog();
    renderTeams();
    const t = team();
    $('mode').textContent = demo?.mode ?? (t ? `Playground. Messages are real requests, billed to ${t.name}.` : 'Playground. Create a team first.');
    $('send').disabled = busy || !t || !model();
  }

  function renderBudget() {
    const t = team();
    const limit = t?.budget_usd ?? null;
    const used = t ? t.spent_usd + t.reserved_usd : 0;
    $('spent').textContent = usd(used);
    $('budget').textContent = !t ? 'spent' : limit === null ? `spent ${PERIOD[t.budget_period]}, no budget set` : `of ${usd(limit)} ${PERIOD[t.budget_period]}`;
    const share = limit === null ? 0 : limit === 0 ? 1 : used / limit;
    $('cells').hidden = limit === null;
    $('panel').classList.toggle('over', limit !== null && share >= 1);
    if ($('cells').children.length === 0) $('cells').append(...Array.from({ length: CELLS }, () => h('i')));
    [...$('cells').children].forEach((cell, i) => cell.classList.toggle('on', share > 0 && i < Math.max(1, Math.round(share * CELLS))));
    const limits = [t?.rpm && many(t.rpm, 'request'), t?.tpm && many(t.tpm, 'token')].filter(Boolean);
    $('limits').textContent = limits.length > 0 ? `Up to ${limits.join(' and ')} per minute` : 'No rate limit';
  }

  function stateOf(target) {
    if (target.state === 'resting') return [`Resting ${Math.ceil(target.rest_ms / 1000)} s, ${why(target.last_error)}`, 'failing'];
    if (target.state === 'testing') return ['Will be tested by the next request', 'failing'];
    if (target.max_concurrency && target.in_flight >= target.max_concurrency) return ['At capacity', 'failing'];
    return [target.input_price + target.output_price === 0 ? 'Free' : `${usd(target.input_price)} in, ${usd(target.output_price)} out per million`, ''];
  }

  function renderStations() {
    const targets = model()?.targets ?? [];
    const shape = targets.map((t) => `${t.provider}/${t.model}`).join('|');
    if ($('stations').dataset.shape !== shape) {
      $('stations').dataset.shape = shape;
      $('stations').replaceChildren(...targets.map((t, i) => {
        const el = h('div', { className: 'station' }, h('h2', {}, t.provider), h('p', { className: 'name', title: t.model }, t.model), h('p', { className: 'state' }));
        if (demo) {
          el.append(h('label', { className: 'check' },
            h('input', { type: 'checkbox', checked: demo.isFailing(t.provider), onchange: (e) => demo.setFailing(t.provider, e.target.checked) }),
            ' Make it fail'));
        }
        el.style.top = `${i * (demo ? ROW + 24 : ROW) + 20}px`;
        return el;
      }));
      drawTracks();
    }
    const live = targets.findIndex((t) => t.state !== 'resting');
    [...$('stations').children].forEach((el, i) => {
      const [text, kind] = stateOf(targets[i]);
      el.querySelector('.state').textContent = text;
      el.classList.toggle('failing', kind === 'failing');
      el.classList.toggle('live', i === live);
      if (demo) el.querySelector('input').checked = demo.isFailing(targets[i].provider);
    });
    if (!busy) light(live);
  }

  /** Colours the track a message would take now. */
  function light(index) {
    $('panel').dataset.route = index > 0 ? 'fallback' : 'primary';
    for (const el of $('tracks').querySelectorAll('.branch')) {
      const on = Number(el.dataset.index) === index;
      el.classList.toggle('on', on);
      if (on) $('tracks').querySelector('.approach').before(el); // draws it over the others
    }
  }

  function drawTracks() {
    const box = $('junction').getBoundingClientRect();
    const stations = [...$('stations').children];
    if (stations.length === 0 || box.width === 0) return $('tracks').replaceChildren();
    const ys = stations.map((el) => el.offsetTop + 12);
    const start = 0;
    const end = box.width - stations[0].offsetWidth - 36;
    const split = Math.max(20, end * 0.2);
    const bend = 18;

    const branch = (y) => {
      const drop = y - ys[0];
      if (drop === 0) return `H${end}`;
      // 45 degrees, or steeper when there is little room before the station
      const run = Math.max(8, Math.min(drop, end - split - bend - 4));
      const corner = bend / Math.hypot(run, drop);
      return `L${split + run * (1 - corner)} ${y - drop * corner} Q${split + run} ${y} ${split + run + bend} ${y} H${end}`;
    };
    const svg = (tag, attrs) => {
      const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      return el;
    };
    $('tracks').replaceChildren(
      ...ys.map((y, i) => svg('path', { class: 'track branch', 'data-index': i, d: `M${split} ${ys[0]} ${branch(y)}` })),
      svg('path', { class: 'track approach', d: `M${start} ${ys[0]} H${split}` }),
      svg('circle', { class: 'points', r: 6, cx: split, cy: ys[0] }),
    );
    paths = ys.map((y) => ({
      full: `M${start} ${ys[0]} H${split} ${branch(y)}`,
      from: `M${split} ${ys[0]} ${branch(y)}`,
    }));
    $('junction').style.minHeight = `${ys.at(-1) + (demo ? 88 : 64)}px`;
  }

  async function moveDot(path, duration, backwards = false) {
    const dot = $('dot');
    const way = backwards ? ['100%', '0%'] : ['0%', '100%'];
    dot.style.offsetPath = `path("${path}")`;
    dot.style.offsetDistance = way[1];
    dot.classList.add('shown');
    if (!reducedMotion.matches) await dot.animate({ offsetDistance: way }, { duration, easing: 'ease-in-out' }).finished;
  }

  /** Replays what the gateway did: to each provider that failed and back, then to the one that answered. */
  async function showRoute(attempts) {
    const targets = model()?.targets ?? [];
    let first = true;
    for (const { provider, ok } of attempts) {
      const i = targets.findIndex((t) => t.provider === provider);
      if (i < 0) continue;
      light(i);
      await moveDot(first ? paths[i].full : paths[i].from, first ? 600 : 400);
      first = false;
      if (ok) return;
      $('dot').classList.add('failed');
      await sleep(reducedMotion.matches ? 0 : 250);
      await moveDot(paths[i].from, 300, true);
      $('dot').classList.remove('failed');
    }
  }

  // ------------------------------------------------------------ playground

  function addMessage(kind, text) {
    $('empty')?.remove();
    const body = h('p', {}, text);
    const el = h('div', { className: `msg ${kind}` }, body);
    $('messages').append(el);
    $('messages').scrollTop = $('messages').scrollHeight;
    return {
      set: (value) => {
        el.classList.remove('pending');
        body.textContent = value;
        $('messages').scrollTop = $('messages').scrollHeight;
      },
      fail: (value) => {
        el.classList.replace('pending', 'error');
        el.classList.add('error');
        body.textContent = value;
        $('messages').scrollTop = $('messages').scrollHeight;
      },
      route: (value, fallback) => {
        el.append(h('p', { className: `route${fallback ? ' fallback' : ''}` }, value));
        $('messages').scrollTop = $('messages').scrollHeight;
      },
    };
  }

  /** The gateway only shows a key once, so the playground makes one of its own. */
  async function playgroundKey(teamId) {
    if (!teamKeys.has(teamId)) teamKeys.set(teamId, (await admin('POST', `/teams/${teamId}/keys`, { name: 'Playground' })).key);
    return teamKeys.get(teamId);
  }

  async function send(text) {
    if (busy || !team() || !model()) return;
    busy = true;
    render();
    addMessage('user', text);
    const reply = addMessage('assistant pending', '…');
    try {
      const key = await playgroundKey(team().id);
      const res = await call('/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: model().name, messages: [{ role: 'user', content: text }], stream: true, max_tokens: 1000 }),
      });
      const attempts = (res.headers.get('x-gateway-attempts') ?? '')
        .split(', ')
        .filter(Boolean)
        .map((a) => ({ provider: a.slice(0, a.lastIndexOf(':')), result: a.slice(a.lastIndexOf(':') + 1) }))
        .map((a) => ({ ...a, ok: a.result === '200' }))
        .filter((a) => a.result !== 'circuit_open');
      if (!res.ok) {
        const { error } = await res.json();
        await showRoute((error.attempts ?? []).filter((a) => a.result === 'failed').map((a) => ({ provider: a.provider, ok: false })));
        reply.fail(error.message);
      } else {
        const moving = showRoute(attempts);
        await readReply(res, reply);
        await moving;
      }
    } catch (err) {
      reply.fail(err.message || 'The gateway cannot be reached.');
    }
    $('dot').classList.remove('shown', 'failed');
    busy = false;
    await refresh().catch(() => {});
    const row = requests[0];
    if (row?.provider) {
      reply.route(`${row.provider}, ${many(row.input_tokens + row.output_tokens, 'token')}, ${usd(row.cost_usd)}, ${seconds(row.duration_ms)}`, row.attempts.length > 1);
    }
  }

  async function readReply(res, reply) {
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    let text = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += value;
      const events = buffer.split('\n\n');
      buffer = events.pop();
      for (const event of events) {
        const data = event.replace(/^data: /, '');
        if (data === '[DONE]') continue;
        const chunk = JSON.parse(data);
        if (chunk.error) throw new Error(chunk.error.message);
        text += chunk.choices[0]?.delta?.content ?? '';
        if (text) reply.set(text);
      }
    }
    if (!text) reply.set('The model sent an empty reply.');
  }

  // ------------------------------------------------------------ tables

  function routeCell(r) {
    const cell = h('td', { className: 'route-cell' });
    if (r.outcome === 'blocked') {
      cell.append(h('span', { className: 'bad' }, `Blocked, ${why(r.reason)}`));
      return cell;
    }
    r.attempts.forEach((a, i) => {
      if (i > 0) cell.append(' → ');
      const text = a.result === 'ok' ? a.provider : `${a.provider} (${why(a.reason)})`;
      cell.append(h('span', { className: a.result === 'ok' ? (i > 0 ? 'fallback' : 'primary') : a.result === 'failed' ? 'bad' : 'skipped' }, text));
    });
    if (r.outcome !== 'ok' && r.provider) cell.append(`, ${why(r.reason)}`);
    cell.title = cell.textContent;
    return cell;
  }

  function renderLog() {
    const count = (outcome) => requests.filter((r) => r.outcome === outcome).length;
    const switched = requests.filter((r) => r.outcome === 'ok' && r.attempts.length > 1).length;
    $('tally').textContent = requests.length === 0
      ? 'None yet.'
      : `Last ${requests.length}: ${count('ok')} answered, ${switched} of them after failover, ${count('blocked')} blocked, ${count('failed')} failed`;
    $('logWrap').hidden = requests.length === 0;
    $('log').replaceChildren(...requests.map((r) => h('tr', {},
      h('td', {}, new Date(r.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })),
      h('td', { title: r.team }, r.team),
      routeCell(r),
      h('td', { className: 'num' }, usd(r.cost_usd)),
      h('td', { className: 'num' }, r.outcome === 'blocked' ? '' : seconds(r.duration_ms)),
    )));
  }

  function renderTeams() {
    const shown = JSON.stringify(teams);
    if ($('teams').dataset.shown === shown) return;
    $('teams').dataset.shown = shown;
    const focused = $('teams').contains(document.activeElement) ? document.activeElement.dataset.id : null;
    $('teams').replaceChildren(...teams.map((t) => h('tr', { className: t.disabled ? 'off' : '' },
      h('td', {}, t.name, t.disabled ? ' (turned off)' : ''),
      h('td', {}, t.budget_usd === null ? `${usd(t.spent_usd)} ${PERIOD[t.budget_period]}, no limit` : `${usd(t.spent_usd)} of ${usd(t.budget_usd)} ${PERIOD[t.budget_period]}`),
      h('td', {}, [t.rpm && many(t.rpm, 'request'), t.tpm && many(t.tpm, 'token')].filter(Boolean).join(', ') || 'None'),
      h('td', {}, t.allowed_models ? t.allowed_models.join(', ') || 'None' : 'All'),
      h('td', {}, String(t.active_keys)),
      h('td', { className: 'buttons' },
        h('button', { type: 'button', ariaLabel: `Edit ${t.name}`, 'data-id': `edit-${t.id}`, onclick: () => editTeam(t) }, 'Edit'),
        h('button', { type: 'button', ariaLabel: `Keys of ${t.name}`, 'data-id': `keys-${t.id}`, onclick: () => showKeys(t) }, 'Keys')),
    )));
    if (teams.length === 0) $('teams').append(h('tr', {}, h('td', { colSpan: 6 }, 'Create a team to get a key for your app.')));
    if (focused) $('teams').querySelector(`[data-id="${focused}"]`)?.focus();
  }

  // ------------------------------------------------------------ dialogs

  let editing = null;
  function editTeam(t) {
    editing = t;
    const form = $('teamForm');
    form.reset();
    $('teamError').textContent = '';
    $('teamDialogTitle').textContent = t ? `Edit ${t.name}` : 'New team';
    for (const name of ['name', 'budget_usd', 'budget_period', 'rpm', 'tpm']) form.elements[name].value = t?.[name] ?? (name === 'budget_period' ? 'month' : '');
    form.elements.disabled.checked = t?.disabled ?? false;
    $('modelChecks').replaceChildren(...models.map((m) => h('label', { className: 'check' },
      h('input', { type: 'checkbox', name: 'model', value: m.name, checked: !t?.allowed_models || t.allowed_models.includes(m.name) }), ` ${m.name}`)));
    $('teamDialog').showModal();
  }

  $('teamForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const { elements } = event.target;
    const number = (name) => (elements[name].value === '' ? null : Number(elements[name].value));
    const checks = [...$('modelChecks').querySelectorAll('input')];
    const body = {
      name: elements.name.value,
      budget_usd: number('budget_usd'),
      budget_period: elements.budget_period.value,
      rpm: number('rpm'),
      tpm: number('tpm'),
      allowed_models: checks.every((c) => c.checked) ? null : checks.filter((c) => c.checked).map((c) => c.value),
      disabled: elements.disabled.checked,
    };
    try {
      const saved = await admin(editing ? 'PATCH' : 'POST', editing ? `/teams/${editing.id}` : '/teams', body);
      $('teamDialog').close();
      await refresh();
      if (!editing) {
        $('team').value = saved.id;
        render();
        await showKeys(saved);
      }
    } catch (err) {
      $('teamError').textContent = err.message;
    }
  });

  let keysOf = null;
  async function showKeys(t) {
    keysOf = t;
    $('keysTitle').textContent = `Keys of ${t.name}`;
    $('secret').hidden = true;
    $('secretValue').value = '';
    $('keyError').textContent = '';
    $('keyForm').reset();
    await listKeys();
    $('keysDialog').showModal();
  }

  async function listKeys() {
    const { keys } = await admin('GET', `/teams/${keysOf.id}/keys`);
    const active = keys.filter((k) => !k.revoked_at);
    $('keyList').replaceChildren(...active.map((k) => h('li', {},
      h('span', {}, k.name, h('small', {}, `${k.prefix}…, ${k.last_used_at ? `last used ${new Date(k.last_used_at).toLocaleDateString()}` : 'not used yet'}`)),
      h('button', { type: 'button', ariaLabel: `Revoke ${k.name}`, onclick: (e) => revoke(k, e.target) }, 'Revoke'))));
    if (active.length === 0) $('keyList').append(h('li', {}, 'No keys yet.'));
  }

  async function revoke(key, button) {
    // The first press asks, the second one does it
    if (button.dataset.sure !== 'yes') {
      button.dataset.sure = 'yes';
      button.textContent = 'Apps using it stop working. Revoke?';
      return;
    }
    await admin('DELETE', `/keys/${key.id}`);
    teamKeys.delete(keysOf.id);
    await listKeys();
    await refresh();
  }

  $('keyForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    $('keyError').textContent = '';
    try {
      const { key } = await admin('POST', `/teams/${keysOf.id}/keys`, { name: $('keyName').value });
      $('secret').hidden = false;
      $('secretValue').value = key;
      $('secretValue').select();
      $('keyForm').reset();
      await listKeys();
      await refresh();
    } catch (err) {
      $('keyError').textContent = err.message;
    }
  });

  $('copy').addEventListener('click', async () => {
    await navigator.clipboard.writeText($('secretValue').value);
    $('copy').textContent = 'Copied';
    setTimeout(() => ($('copy').textContent = 'Copy'), 1500);
  });
  document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));
  $('keysDialog').addEventListener('close', () => ($('secretValue').value = ''));

  // ------------------------------------------------------------ start

  $('newTeam').addEventListener('click', () => editTeam(null));
  $('team').addEventListener('change', render);
  $('model').addEventListener('change', render);
  $('composer').addEventListener('submit', (event) => {
    event.preventDefault();
    const text = $('input').value.trim();
    if (!text || busy) return;
    $('input').value = '';
    send(text);
  });
  $('input').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      $('composer').requestSubmit();
    }
  });

  if (demo) {
    $('scenarios').hidden = false;
    for (const s of demo.scenarios) {
      $('scenarios').append(h('button', {
        type: 'button',
        onclick: async () => {
          if (busy) return;
          $('team').value = teams.find((t) => t.name === demo.team).id;
          render();
          $('model').value = demo.model;
          await s.prepare({ admin, team: team() });
          await refresh();
          await send(s.message);
        },
      }, s.label));
    }
  }

  $('app').hidden = false;
  await refresh();
  new ResizeObserver(() => {
    drawTracks();
    render();
  }).observe($('junction'));

  // Other apps use the gateway too, so the page keeps itself up to date
  let failed = false;
  setInterval(async () => {
    if (document.hidden || busy) return;
    try {
      await refresh();
      if (failed) $('notice').hidden = true;
      failed = false;
    } catch {
      failed = true;
      $('notice').hidden = false;
      $('notice').textContent = 'The gateway cannot be reached. Trying again.';
    }
  }, demo ? 1000 : 3000);
}

import { start } from './app.js';

const NAME = 'ai-failover-admin-key';
const $ = (id) => document.getElementById(id);
const call = (path, init) => fetch(path, init);

async function open(adminKey) {
  const res = await call('/admin/models', { headers: { authorization: `Bearer ${adminKey}` } });
  if (!res.ok) throw new Error((await res.json()).error.message);
  sessionStorage.setItem(NAME, adminKey); // kept until this tab is closed
  $('login').hidden = true;
  $('notice').hidden = true;
  await start({ call, adminKey });
}

function askForKey() {
  $('notice').textContent = 'The admin key is ADMIN_KEY from your .env, or the one the server printed when it started.';
  $('login').hidden = false;
  $('adminKey').focus();
}

$('login').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('loginError').textContent = '';
  await open($('adminKey').value.trim()).catch(() => ($('loginError').textContent = 'This key does not work.'));
});

const saved = sessionStorage.getItem(NAME);
if (saved) open(saved).catch(askForKey);
else askForKey();

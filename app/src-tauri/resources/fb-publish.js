const TEXT = __TEXT__;
const GROUP = __GROUP__;
const RUN = window.__spikeRun;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const step = s => { if (window.__spikeRun === RUN) window.__spikeSteps = (window.__spikeSteps || []).concat(s); };
const waitFor = async (fn, ms, what) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await sleep(250);
  }
  throw new Error('timeout: ' + what);
};
const dialogs = () => [...document.querySelectorAll('[role=dialog]')];
const composer = () => dialogs().find(d => d.querySelector('[role=textbox]'));
if (!location.pathname.includes('/groups/' + GROUP)) throw new Error('not on the group page: ' + location.pathname);

step('open composer');
const findOpener = () => [...document.querySelectorAll('[role=button]')].find(b => /Напишите что-нибудь|Write something/i.test(b.innerText || ''));
let opener = null;
try { opener = await waitFor(findOpener, 15000, 'composer button'); } catch {}
if (!opener) {
  if (document.querySelector('input[name=pass]') || location.pathname.includes('/login') || location.href.includes('/login')) {
    throw new Error('not logged in to Facebook: open the Facebook view, sign in, and try again');
  }
  opener = await waitFor(findOpener, 15000, 'composer button');
}
opener.click();
const dialog = await waitFor(composer, 20000, 'composer dialog');
const label = dialog.innerText || '';
if (!/Общедоступная группа|Public group|Закрытая группа|Private group/i.test(label)) {
  throw new Error('composer is not a group post');
}

step('fill text');
const box = dialog.querySelector('[role=textbox]');
box.focus();
document.execCommand('insertText', false, TEXT);
await sleep(500);

step('attach files');
const input = await waitFor(() => dialog.querySelector('input[type=file]'), 15000, 'file input');
const dt = new DataTransfer();
for (const name of Object.keys(window.__spikeFiles || {}).sort()) dt.items.add(window.__spikeFile(name));
input.files = dt.files;
input.dispatchEvent(new Event('change', { bubbles: true }));

step('wait for upload');
await sleep(8000);
await waitFor(() => /Редактировать всё|Edit all/i.test((composer() || dialog).innerText || ''), 60000, 'upload');

step('submit');
const current = composer() || dialog;
const post = [...current.querySelectorAll('[role=button]')].find(b => /^(Отправить|Post)$/i.test((b.innerText || '').trim()));
if (!post) throw new Error('post button not found');
post.click();

step('wait for post');
// No animation frames while the view is hidden, so the dialog may stay open: an emptied composer also means done.
// The textbox is emptied when its text no longer holds the start of ours (it may still show a placeholder).
const probe = (TEXT.split('\n').map(l => l.trim()).find(l => l) || '').slice(0, 30);
const finished = () => {
  const c = composer();
  if (!c) return true;
  const typed = (c.querySelector('[role=textbox]').innerText || '').trim();
  const empty = probe ? !typed.includes(probe) : typed === '';
  return empty && !/Редактировать всё|Edit all/i.test(c.innerText || '');
};
let streak = 0;
const until = Date.now() + 60000;
while (streak < 2) {
  if (Date.now() > until) throw new Error('timeout: post to finish');
  streak = finished() ? streak + 1 : 0;
  await sleep(500);
}
return { posted: true };

const GROUP = __GROUP__;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const feed = () => document.querySelector('[role=feed]') || document;
const articles = () => [...feed().querySelectorAll('[role=article]')].filter(a => !a.parentElement.closest('[role=article]'));
// The feed renders late: give it a few seconds, but an empty feed is a valid answer.
for (let i = 0; i < 40 && articles().length === 0; i++) await sleep(250);
const idOf = href => {
  let url;
  try { url = new URL(href, location.href); } catch { return null; }
  const path = url.pathname.match(new RegExp('/groups/' + GROUP + '/(?:posts|permalink)/([^/?#]+)'));
  if (path) return path[1];
  const multi = url.searchParams.get('multi_permalinks');
  if (multi && /^\d+$/.test(multi) && url.pathname.includes('/groups/' + GROUP)) return multi;
  return null;
};
const found = [];
for (const article of articles()) {
  for (const a of article.querySelectorAll('a[href]')) {
    const id = idOf(a.getAttribute('href'));
    if (id) {
      found.push({ id, url: new URL(a.getAttribute('href'), 'https://www.facebook.com').href.split('#')[0], text: (article.innerText || '').slice(0, 400) });
      break;
    }
  }
}
return found;

// Shared helpers. All user text goes through esc() before touching innerHTML.
const $ = (s, r = document) => r.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => n == null ? '' : '₹' + Number(n).toLocaleString('en-IN');
const img = f => f ? `/uploads/${encodeURIComponent(f)}` : '';
async function api(url, opts = {}) {
  if (opts.body && !(opts.body instanceof FormData)) { opts.headers = { 'Content-Type': 'application/json' }; opts.body = JSON.stringify(opts.body); }
  const r = await fetch(url, opts); let d = {};
  try { d = await r.json(); } catch {}
  if (!r.ok) throw new Error(d.error || 'Something went wrong');
  return d;
}
function show(el, text, ok) { el.innerHTML = text ? `<div class="msg ${ok ? 'ok' : ''}">${esc(text)}</div>` : ''; }
async function header() {
  const { user } = await api('/api/me');
  const links = user
    ? `<a href="${user.role === 'admin' ? '/admin.html' : '/seller.html'}">${user.role === 'admin' ? 'Admin' : 'My brand'}</a><a href="#" id="lo">Log out</a>`
    : `<a href="/seller.html">Sell on STARTZ</a>`;
  $('header').innerHTML = `<div class="bar"><a class="logo" href="/">STARTZ</a><span class="mu">Discover What's Next.</span><span class="sp"></span>${links}</div>`;
  const lo = $('#lo'); if (lo) lo.onclick = async e => { e.preventDefault(); await api('/api/logout', { method: 'POST' }); location.href = '/'; };
  return user;
}

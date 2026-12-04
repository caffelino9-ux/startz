// STARTZ MVP server: Express + built-in node:sqlite
const express = require('express');
const session = require('express-session');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const QRCode = require('qrcode');
const { ZipArchive } = require('archiver'); // archiver v8 exports classes, not a factory function
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const BASE_URL = process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`; // Render sets RENDER_EXTERNAL_URL itself
const PLATFORM_FEE = { amount: 69, months: 2 }; // intro price from the idea doc; easy to change
const TRIAL_DAYS = parseInt(process.env.TRIAL_DAYS ?? '30', 10); // free days given when a brand is first approved (0 = no trial)
const RESET_MINUTES = 60;
const CATEGORIES = ['Fashion', 'Jewellery', 'Food', 'Skincare', 'Art & Craft', 'Accessories', 'Home & Decor', 'Other'];

// Safety check: in production, refuse to start with weak or missing secrets
if (process.env.NODE_ENV === 'production') {
  const problems = [];
  if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32) problems.push('SESSION_SECRET must be set (32+ characters)');
  if (!process.env.ADMIN_PASSWORD || process.env.ADMIN_PASSWORD.length < 12 || process.env.ADMIN_PASSWORD === 'admin12345') problems.push('ADMIN_PASSWORD must be set (12+ characters)');
  if (/localhost|127\.0\.0\.1/.test(BASE_URL)) problems.push('BASE_URL must be your real public address (QR codes use it)');
  if (problems.length) { console.error('Refusing to start:\n - ' + problems.join('\n - ')); process.exit(1); }
} else if (!process.env.SESSION_SECRET) console.warn('Warning: SESSION_SECRET not set. Everyone is logged out on each restart. Use npm start with a .env file.');

const dataDir = process.env.DATA_DIR || path.join(__dirname, 'data'); // on a host, point this at the persistent disk
const uploadDir = path.join(dataDir, 'uploads');
fs.mkdirSync(uploadDir, { recursive: true });

const db = new DatabaseSync(path.join(dataDir, 'startz.db'));
db.exec(`
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'seller', created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS brands (
  id INTEGER PRIMARY KEY, user_id INTEGER UNIQUE NOT NULL REFERENCES users(id),
  slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL, founder TEXT, description TEXT,
  category TEXT, city TEXT, whatsapp TEXT, phone TEXT, logo TEXT,
  status TEXT NOT NULL DEFAULT 'draft', -- draft | pending | approved | rejected
  paid_until TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY, brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  name TEXT NOT NULL, price REAL, description TEXT, image TEXT, hidden INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY, brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  type TEXT NOT NULL, -- view | whatsapp | call
  source TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS reset_tokens (
  token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at TEXT NOT NULL);
`);
try { db.exec('ALTER TABLE users ADD COLUMN reset_requested INTEGER DEFAULT 0'); } catch {} // already exists
try { db.exec('ALTER TABLE brands ADD COLUMN trial_used INTEGER DEFAULT 0'); } catch {}
try { db.exec('ALTER TABLE brands ADD COLUMN nudged_at TEXT'); } catch {}
const NUDGE_DAYS = 10; // nudge sellers when this many days (or fewer) are left

// Seed admin
const adminEmail = (process.env.ADMIN_EMAIL || 'admin@startz.local').toLowerCase();
if (!db.prepare('SELECT id FROM users WHERE role=?').get('admin')) {
  const pw = process.env.ADMIN_PASSWORD || 'admin12345';
  db.prepare('INSERT INTO users (email,password_hash,role) VALUES (?,?,?)').run(adminEmail, bcrypt.hashSync(pw, 10), 'admin');
  console.log(`Admin created: ${adminEmail} / ${process.env.ADMIN_PASSWORD ? '(from ADMIN_PASSWORD)' : 'admin12345 (CHANGE THIS)'}`);
}

const app = express();
app.set('trust proxy', 1); // hosts terminate HTTPS at a proxy; needed for secure cookies
app.use(express.json());
app.use(session({
  secret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
  resave: false, saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure: 'auto', maxAge: 7 * 24 * 3600 * 1000 },
}));
app.use('/uploads', express.static(uploadDir, { setHeaders: r => r.setHeader('X-Content-Type-Options', 'nosniff') }));
app.use(express.static(path.join(__dirname, 'public')));

const upload = multer({
  storage: multer.diskStorage({
    destination: uploadDir,
    filename: (req, file, cb) => cb(null, crypto.randomBytes(12).toString('hex') + ({ 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' }[file.mimetype] || '.bin')),
  }),
  limits: { fileSize: 3 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, ['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)),
});

const wrap = fn => (req, res) => { try { fn(req, res); } catch (e) { console.error(e); res.status(500).json({ error: 'Server error' }); } };
const needLogin = (req, res, next) => req.session.user ? next() : res.status(401).json({ error: 'Please log in' });
const needAdmin = (req, res, next) => req.session.user?.role === 'admin' ? next() : res.status(403).json({ error: 'Admin only' });
const clean = (v, max = 500) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const digits = v => clean(v, 20).replace(/[^\d+]/g, '');
const slugify = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'brand';
const isLive = b => b.status === 'approved' && b.paid_until && new Date(b.paid_until) > new Date();
const delFile = f => { if (f) fs.unlink(path.join(uploadDir, f), () => {}); };

// ---------- Rate limiting (in memory; resets on restart) ----------
const hits = new Map();
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (v.reset < now) hits.delete(k); }, 10 * 60000).unref();
const limit = (name, max, windowMs, keyFn = req => req.ip) => (req, res, next) => {
  const key = `${name}:${keyFn(req)}`, now = Date.now();
  let h = hits.get(key);
  if (!h || h.reset < now) hits.set(key, h = { n: 0, reset: now + windowMs });
  if (++h.n > max) {
    res.set('Retry-After', Math.ceil((h.reset - now) / 1000));
    return res.status(429).json({ error: `Too many attempts. Try again in ${Math.ceil((h.reset - now) / 60000)} minutes.` });
  }
  req.rateKey = key; next();
};
const emailKey = req => clean(req.body?.email, 120).toLowerCase() || 'none';

// ---------- Auth ----------
app.post('/api/register', limit('register', 10, 3600000), wrap((req, res) => {
  const email = clean(req.body.email, 120).toLowerCase(), password = req.body.password || '';
  if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email' });
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
  if (db.prepare('SELECT id FROM users WHERE email=?').get(email)) return res.status(400).json({ error: 'Email already registered' });
  const r = db.prepare('INSERT INTO users (email,password_hash) VALUES (?,?)').run(email, bcrypt.hashSync(password, 10));
  req.session.user = { id: Number(r.lastInsertRowid), email, role: 'seller' };
  res.json({ ok: true });
}));
// Two limits: per IP (stops one machine guessing many accounts) and per email (stops many machines hitting one account)
app.post('/api/login', limit('login-ip', 20, 15 * 60000), limit('login-email', 8, 15 * 60000, emailKey), wrap((req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE email=?').get(clean(req.body.email, 120).toLowerCase());
  if (!u || !bcrypt.compareSync(req.body.password || '', u.password_hash)) return res.status(400).json({ error: 'Wrong email or password' });
  hits.delete(req.rateKey); // successful login clears this email's failed-attempt count
  req.session.user = { id: u.id, email: u.email, role: u.role };
  res.json({ role: u.role });
}));
app.post('/api/logout', (req, res) => req.session.destroy(() => res.json({ ok: true })));
app.get('/api/me', (req, res) => res.json({ user: req.session.user || null }));
app.get('/api/meta', (req, res) => res.json({ categories: CATEGORIES, fee: PLATFORM_FEE, trialDays: TRIAL_DAYS }));

// ---------- Password reset ----------
// No email service yet: a seller asks for a reset, the admin sees it and sends them a one-time link (e.g. on WhatsApp).
const hashToken = t => crypto.createHash('sha256').update(t).digest('hex');
app.post('/api/forgot', limit('forgot', 5, 3600000), wrap((req, res) => {
  const u = db.prepare("SELECT id FROM users WHERE email=? AND role='seller'").get(clean(req.body.email, 120).toLowerCase());
  if (u) db.prepare('UPDATE users SET reset_requested=1 WHERE id=?').run(u.id);
  res.json({ ok: true }); // same answer whether or not the email exists
}));
app.get('/api/reset/:token', wrap((req, res) => {
  const t = db.prepare('SELECT expires_at FROM reset_tokens WHERE token_hash=?').get(hashToken(req.params.token));
  res.json({ valid: !!t && new Date(t.expires_at) > new Date() });
}));
app.post('/api/reset/:token', limit('reset', 10, 3600000), wrap((req, res) => {
  const t = db.prepare('SELECT * FROM reset_tokens WHERE token_hash=?').get(hashToken(req.params.token));
  if (!t || new Date(t.expires_at) <= new Date()) return res.status(400).json({ error: 'This reset link is invalid or has expired. Ask for a new one.' });
  const pw = req.body.password || '';
  if (pw.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
  db.prepare('UPDATE users SET password_hash=?, reset_requested=0 WHERE id=?').run(bcrypt.hashSync(pw, 10), t.user_id);
  db.prepare('DELETE FROM reset_tokens WHERE user_id=?').run(t.user_id); // single use
  res.json({ ok: true });
}));

// ---------- Public ----------
app.get('/api/brands', wrap((req, res) => {
  const q = `%${clean(req.query.q, 60)}%`, cat = clean(req.query.category, 40);
  const rows = db.prepare(`SELECT id,slug,name,founder,category,city,logo,status,paid_until,
      (SELECT image FROM products p WHERE p.brand_id=brands.id AND hidden=0 ORDER BY id LIMIT 1) AS cover,
      (SELECT COUNT(*) FROM products p WHERE p.brand_id=brands.id AND hidden=0) AS product_count
    FROM brands WHERE status='approved' AND (name LIKE ? OR description LIKE ? OR city LIKE ?) AND (?='' OR category=?) ORDER BY id DESC`).all(q, q, q, cat, cat);
  res.json(rows.filter(isLive).map(({ status, paid_until, ...b }) => b));
}));

app.get('/api/brands/:slug', wrap((req, res) => {
  const b = db.prepare('SELECT * FROM brands WHERE slug=?').get(req.params.slug);
  const owner = b && req.session.user?.id === b.user_id;
  if (!b || (!isLive(b) && !owner && req.session.user?.role !== 'admin')) return res.status(404).json({ error: 'Brand not found' });
  const products = db.prepare('SELECT id,name,price,description,image FROM products WHERE brand_id=? AND hidden=0 ORDER BY id DESC').all(b.id);
  if (isLive(b) && !owner) db.prepare('INSERT INTO events (brand_id,type,source) VALUES (?,?,?)').run(b.id, 'view', req.query.src === 'qr' ? 'qr' : 'web');
  const { user_id, status, paid_until, ...pub } = b;
  res.json({ ...pub, products });
}));

// Tracked contact links (customer contacts seller directly)
app.get('/go/:slug/:type', wrap((req, res) => {
  const b = db.prepare('SELECT * FROM brands WHERE slug=?').get(req.params.slug);
  if (!b || !isLive(b)) return res.status(404).send('Not found');
  const wa = req.params.type === 'whatsapp';
  const target = wa ? (b.whatsapp && `https://wa.me/${b.whatsapp.replace(/\D/g, '')}?text=${encodeURIComponent(`Hi ${b.name}, I found you on STARTZ.`)}`) : (b.phone && `tel:${b.phone}`);
  if (!target) return res.status(404).send('No contact set');
  db.prepare('INSERT INTO events (brand_id,type) VALUES (?,?)').run(b.id, wa ? 'whatsapp' : 'call');
  res.redirect(target);
}));

app.get('/api/qr/:slug.png', needLogin, wrap(async (req, res) => {
  const b = db.prepare('SELECT * FROM brands WHERE slug=?').get(req.params.slug);
  if (!b || (b.user_id !== req.session.user.id && req.session.user.role !== 'admin')) return res.status(404).end();
  if (b.status !== 'approved') return res.status(403).json({ error: 'QR is available after approval' });
  const png = await QRCode.toBuffer(`${BASE_URL}/brand.html?b=${b.slug}&src=qr`, { width: 600, margin: 2 });
  res.type('png').send(png);
}));

// ---------- Seller ----------
const myBrand = req => db.prepare('SELECT * FROM brands WHERE user_id=?').get(req.session.user.id);

app.get('/api/seller/brand', needLogin, wrap((req, res) => {
  const b = myBrand(req);
  if (!b) return res.json({ brand: null });
  const products = db.prepare('SELECT * FROM products WHERE brand_id=? ORDER BY id DESC').all(b.id);
  const ev = db.prepare(`SELECT
      SUM(type='view') views, SUM(type='view' AND source='qr') qr_scans,
      SUM(type='whatsapp') whatsapp, SUM(type='call') calls FROM events WHERE brand_id=?`).get(b.id);
  res.json({ brand: { ...b, live: isLive(b) }, products, stats: { views: ev.views || 0, qr_scans: ev.qr_scans || 0, whatsapp: ev.whatsapp || 0, calls: ev.calls || 0 } });
}));

app.post('/api/seller/brand', needLogin, upload.single('logo'), wrap((req, res) => {
  if (req.session.user.role !== 'seller') return res.status(403).json({ error: 'Sellers only' });
  const f = { name: clean(req.body.name, 80), founder: clean(req.body.founder, 80), description: clean(req.body.description, 1500),
    category: CATEGORIES.includes(req.body.category) ? req.body.category : 'Other', city: clean(req.body.city, 60),
    whatsapp: digits(req.body.whatsapp), phone: digits(req.body.phone) };
  if (!f.name) return res.status(400).json({ error: 'Brand name is required' });
  if (!f.whatsapp && !f.phone) return res.status(400).json({ error: 'Add a WhatsApp number or phone number' });
  const b = myBrand(req);
  if (!b) {
    let slug = slugify(f.name);
    while (db.prepare('SELECT id FROM brands WHERE slug=?').get(slug)) slug += '-' + crypto.randomInt(10, 99);
    db.prepare(`INSERT INTO brands (user_id,slug,name,founder,description,category,city,whatsapp,phone,logo) VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(req.session.user.id, slug, f.name, f.founder, f.description, f.category, f.city, f.whatsapp, f.phone, req.file?.filename || null);
  } else {
    if (req.file) delFile(b.logo);
    db.prepare(`UPDATE brands SET name=?,founder=?,description=?,category=?,city=?,whatsapp=?,phone=?,logo=COALESCE(?,logo) WHERE id=?`)
      .run(f.name, f.founder, f.description, f.category, f.city, f.whatsapp, f.phone, req.file?.filename || null, b.id);
  }
  res.json({ ok: true });
}));

app.post('/api/seller/submit', needLogin, wrap((req, res) => {
  const b = myBrand(req);
  if (!b) return res.status(400).json({ error: 'Create your brand first' });
  const n = db.prepare('SELECT COUNT(*) c FROM products WHERE brand_id=?').get(b.id).c;
  if (!b.logo) return res.status(400).json({ error: 'Upload a logo first' });
  if (n < 1) return res.status(400).json({ error: 'Add at least one product first' });
  if (b.status === 'approved') return res.status(400).json({ error: 'Already approved' });
  db.prepare("UPDATE brands SET status='pending' WHERE id=?").run(b.id);
  res.json({ ok: true });
}));

app.post('/api/seller/products', needLogin, upload.single('image'), wrap((req, res) => {
  const b = myBrand(req);
  if (!b) return res.status(400).json({ error: 'Create your brand first' });
  const name = clean(req.body.name, 100), price = parseFloat(req.body.price);
  if (!name) return res.status(400).json({ error: 'Product name is required' });
  if (!req.file) return res.status(400).json({ error: 'Product photo is required (JPG, PNG or WebP, max 3 MB)' });
  if (db.prepare('SELECT COUNT(*) c FROM products WHERE brand_id=?').get(b.id).c >= 50) return res.status(400).json({ error: 'Product limit reached (50)' });
  db.prepare('INSERT INTO products (brand_id,name,price,description,image) VALUES (?,?,?,?,?)')
    .run(b.id, name, isNaN(price) || price < 0 ? null : price, clean(req.body.description, 800), req.file.filename);
  res.json({ ok: true });
}));

app.put('/api/seller/products/:id', needLogin, wrap((req, res) => {
  const b = myBrand(req), p = b && db.prepare('SELECT * FROM products WHERE id=? AND brand_id=?').get(req.params.id, b.id);
  if (!p) return res.status(404).json({ error: 'Not found' });
  const price = parseFloat(req.body.price);
  db.prepare('UPDATE products SET name=?,price=?,description=?,hidden=? WHERE id=?')
    .run(clean(req.body.name, 100) || p.name, isNaN(price) || price < 0 ? p.price : price, clean(req.body.description ?? p.description, 800), req.body.hidden ? 1 : 0, p.id);
  res.json({ ok: true });
}));

app.delete('/api/seller/products/:id', needLogin, wrap((req, res) => {
  const b = myBrand(req), p = b && db.prepare('SELECT * FROM products WHERE id=? AND brand_id=?').get(req.params.id, b.id);
  if (!p) return res.status(404).json({ error: 'Not found' });
  db.prepare('DELETE FROM products WHERE id=?').run(p.id); delFile(p.image);
  res.json({ ok: true });
}));

// ---------- Admin ----------
app.get('/api/admin/overview', needLogin, needAdmin, wrap((req, res) => {
  const brands = db.prepare(`SELECT b.*, u.email, u.reset_requested,
    (SELECT COUNT(*) FROM products p WHERE p.brand_id=b.id) products,
    (SELECT COUNT(*) FROM events e WHERE e.brand_id=b.id AND type='view') views,
    (SELECT COUNT(*) FROM events e WHERE e.brand_id=b.id AND type IN ('whatsapp','call')) contacts,
    (SELECT COUNT(*) FROM events e WHERE e.brand_id=b.id AND type='view' AND source='qr') qr_scans
    FROM brands b JOIN users u ON u.id=b.user_id ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, b.id DESC`).all()
    .map(b => {
      const daysLeft = b.paid_until ? Math.ceil((new Date(b.paid_until) - Date.now()) / 86400000) : null;
      // needs a nudge: approved, has a paid_until, ending soon or just ended, and not already nudged for this period
      const needsNudge = b.status === 'approved' && daysLeft !== null && daysLeft <= NUDGE_DAYS && daysLeft > -30 &&
        !(b.nudged_at && (!b.paid_until || new Date(b.nudged_at) > new Date(new Date(b.paid_until) - (NUDGE_DAYS + 1) * 86400000)));
      return { ...b, live: isLive(b), daysLeft, needsNudge };
    });
  const count = s => brands.filter(b => b.status === s).length;
  res.json({ brands, totals: { sellers: db.prepare("SELECT COUNT(*) c FROM users WHERE role='seller'").get().c, pending: count('pending'), approved: count('approved'), live: brands.filter(b => b.live).length,
    views: brands.reduce((a, b) => a + b.views, 0), contacts: brands.reduce((a, b) => a + b.contacts, 0) } });
}));

app.post('/api/admin/brands/:id/:action', needLogin, needAdmin, wrap((req, res) => {
  const b = db.prepare('SELECT * FROM brands WHERE id=?').get(req.params.id);
  if (!b) return res.status(404).json({ error: 'Not found' });
  const a = req.params.action;
  if (a === 'approve') {
    db.prepare("UPDATE brands SET status='approved' WHERE id=?").run(b.id);
    if (TRIAL_DAYS > 0 && !b.trial_used) { // trial is given once per brand, on first approval
      const end = new Date(Date.now() + TRIAL_DAYS * 86400000);
      const keep = b.paid_until && new Date(b.paid_until) > end ? b.paid_until : end.toISOString();
      db.prepare('UPDATE brands SET trial_used=1, paid_until=? WHERE id=?').run(keep, b.id);
    }
  }
  else if (a === 'reject') db.prepare("UPDATE brands SET status='rejected' WHERE id=?").run(b.id);
  else if (a === 'mark-paid') { // extends from current paid_until if still active
    const from = b.paid_until && new Date(b.paid_until) > new Date() ? new Date(b.paid_until) : new Date();
    from.setMonth(from.getMonth() + PLATFORM_FEE.months);
    db.prepare('UPDATE brands SET paid_until=? WHERE id=?').run(from.toISOString(), b.id);
  } else if (a === 'nudged') db.prepare('UPDATE brands SET nudged_at=? WHERE id=?').run(new Date().toISOString(), b.id);
  else if (a === 'delete') { db.prepare('DELETE FROM brands WHERE id=?').run(b.id); delFile(b.logo); }
  else return res.status(400).json({ error: 'Unknown action' });
  res.json({ ok: true });
}));

app.post('/api/admin/users/:id/reset-link', needLogin, needAdmin, wrap((req, res) => {
  const u = db.prepare("SELECT id FROM users WHERE id=? AND role='seller'").get(req.params.id);
  if (!u) return res.status(404).json({ error: 'Not found' });
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('DELETE FROM reset_tokens WHERE user_id=?').run(u.id);
  db.prepare('INSERT INTO reset_tokens (token_hash,user_id,expires_at) VALUES (?,?,?)').run(hashToken(token), u.id, new Date(Date.now() + RESET_MINUTES * 60000).toISOString());
  res.json({ link: `${BASE_URL}/reset.html?t=${token}`, minutes: RESET_MINUTES });
}));

// Alex voice page: admin only, so strangers can't talk to the agent (it uses your ElevenLabs credits)
app.get('/alex', (req, res) => req.session.user?.role === 'admin'
  ? res.sendFile(path.join(__dirname, 'private', 'alex.html')) : res.redirect('/admin.html'));

// One zip with a consistent database snapshot plus all uploaded photos
app.get('/api/admin/backup', needLogin, needAdmin, wrap((req, res) => {
  const snap = path.join(dataDir, `snapshot-${crypto.randomBytes(6).toString('hex')}.db`);
  db.exec(`VACUUM INTO '${snap.replace(/'/g, "''")}'`);
  const done = () => fs.unlink(snap, () => {});
  res.on('close', done);
  res.attachment(`startz-backup-${new Date().toISOString().slice(0, 10)}.zip`);
  const zip = new ZipArchive({ zlib: { level: 6 } });
  zip.on('error', e => { console.error(e); res.destroy(); });
  zip.pipe(res);
  zip.file(snap, { name: 'startz.db' });
  zip.directory(uploadDir, 'uploads');
  zip.finalize();
}));

app.use((err, req, res, next) => res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Image must be under 3 MB' : 'Upload failed' }));
app.listen(PORT, () => console.log(`STARTZ running at ${BASE_URL}`));

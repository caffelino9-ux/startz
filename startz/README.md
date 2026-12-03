# STARTZ MVP
Run: `npm install` then `node server.js` -> http://localhost:3000
Set before real use: ADMIN_EMAIL, ADMIN_PASSWORD, SESSION_SECRET, BASE_URL (public URL, used inside QR codes).
Needs Node 22+ (uses built-in node:sqlite). Data lives in ./data (db + uploads).
Flow: seller signs up -> brand profile + logo + products -> submit -> admin approves -> admin marks fee paid -> page goes live, QR works.
Trial: TRIAL_DAYS env (default 30, 0 = off). Given once, on a brand's first approval.
Reset: seller clicks "Forgot password?", admin clicks "Reset link" and sends it (valid 60 min, single use).

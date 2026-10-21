/**
 * VIVISKINCARE — Static file server + Paystack payment verification
 *
 * Serves the site pages so they can be viewed at http://localhost:8080.
 * All site data is stored client-side in localStorage — no backend required.
 *
 * PAYMENTS (optional):
 *  - Edit paystack-config.json with your Paystack keys (get them from
 *    https://dashboard.paystack.com/#/settings/developers).
 *  - Or set env vars: PAYSTACK_PUBLIC_KEY, PAYSTACK_SECRET_KEY, PAYSTACK_CURRENCY
 *  - The public key is served to the browser to open the Paystack popup.
 *  - The secret key NEVER leaves this server — it is only used to verify
 *    transactions before an order is recorded as paid.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const https = require('https');

const PORT = process.env.PORT || 8080;
const SITE_DIR = __dirname;
const CONFIG_FILE = path.join(SITE_DIR, 'paystack-config.json');

// ── Paystack configuration ──────────────────────────────────────────────
function loadConfig() {
  const base = { publicKey: '', secretKey: '', currency: 'GHS', fee: 0 };
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      Object.assign(base, JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')));
    }
  } catch (e) { console.error('Could not read paystack-config.json:', e.message); }
  base.publicKey = process.env.PAYSTACK_PUBLIC_KEY || base.publicKey;
  base.secretKey = process.env.PAYSTACK_SECRET_KEY || base.secretKey;
  base.currency = process.env.PAYSTACK_CURRENCY || base.currency;
  return base;
}

function publicConfig() {
  const c = loadConfig();
  return { key: c.publicKey || '', currency: c.currency || 'GHS', fee: parseFloat(c.fee) || 0, configured: !!(c.publicKey && c.secretKey) };
}

function verifyPaystackTransaction(reference) {
  return new Promise((resolve) => {
    const c = loadConfig();
    if (!c.secretKey || !reference) {
      resolve({ verified: false, reason: c.secretKey ? 'missing reference' : 'no secret key configured' });
      return;
    }
    const options = {
      hostname: 'api.paystack.co',
      path: '/transaction/verify/' + encodeURIComponent(reference),
      method: 'GET',
      headers: {
        Authorization: 'Bearer ' + c.secretKey,
        'Content-Type': 'application/json'
      }
    };
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          const body = JSON.parse(data);
          if (body.status === true && body.data && body.data.status === 'success') {
            resolve({
              verified: true,
              reference,
              amount: body.data.amount,
              currency: body.data.currency,
              channel: body.data.channel,
              paidAt: body.data.paid_at
            });
          } else {
            resolve({ verified: false, reason: (body.message || 'transaction not successful') + (body.data ? ' (' + body.data.status + ')' : '') });
          }
        } catch (e) {
          resolve({ verified: false, reason: 'invalid response from Paystack' });
        }
      });
    });
    req.on('error', (e) => resolve({ verified: false, reason: e.message }));
    req.setTimeout(15000, () => req.destroy(new Error('timeout')));
    req.end();
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  // ── API: public key for the browser ──────────────────────────────────
  if (url.pathname === '/api/paystack-key') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(publicConfig()));
    return;
  }

  // ── API: verify a Paystack transaction reference ─────────────────────
  if (url.pathname === '/api/verify-payment' && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', async () => {
      let reference = '';
      try { reference = (JSON.parse(body || '{}').reference || '').toString().trim(); } catch (e) { /* ignore */ }
      const result = await verifyPaystackTransaction(reference);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(result));
    });
    return;
  }

  // ── API: persist public Paystack settings to paystack-config.json ────
  if (url.pathname === '/api/paystack-config' && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      let input = {};
      try { input = JSON.parse(body || '{}'); } catch (e) { /* ignore */ }
      const c = loadConfig();
      if (typeof input.publicKey === 'string') c.publicKey = input.publicKey.trim();
      if (typeof input.currency === 'string') c.currency = input.currency.trim();
      if (typeof input.fee === 'number') c.fee = input.fee;
      fs.writeFile(CONFIG_FILE, JSON.stringify(c, null, 2), (err) => {
        if (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ saved: false, error: err.message }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ saved: true, config: publicConfig() }));
      });
    });
    return;
  }

  // ── Static files ─────────────────────────────────────────────────────
  let filePath = pathnameToFile(url.pathname);
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
});

function pathnameToFile(pathname) {
  const decoded = decodeURIComponent(pathname);
  let rel = decoded === '/' ? 'index.html' : decoded;
  let filePath = path.normalize(path.join(SITE_DIR, rel));
  if (!filePath.startsWith(SITE_DIR)) {
    return path.join(SITE_DIR, 'index.html');
  }
  return filePath;
}

server.listen(PORT, '0.0.0.0', () => {
  const c = loadConfig();
  const nets = require('os').networkInterfaces();
  const addresses = [];
  Object.values(nets).forEach(ifaces => {
    (ifaces || []).forEach(iface => {
      if (iface.family === 'IPv4' && !iface.internal) addresses.push(iface.address);
    });
  });

  console.log('VIVISKINCARE server running');
  console.log('  Local:  http://localhost:' + PORT + '/index.html');
  console.log('  Admin:  http://localhost:' + PORT + '/admin.html');
  if (addresses.length) {
    console.log('  Network: http://' + addresses[0] + ':' + PORT + '/index.html');
  }
  console.log('  (This is a static file server. All data lives in your browser localStorage.)');
  if (c.publicKey && c.secretKey) {
    console.log('  Paystack: configured (' + c.currency + ') — payments active');
  } else if (c.publicKey) {
    console.log('  Paystack: public key set but NO secret key — payments shown but NOT verified');
  } else {
    console.log('  Paystack: not configured — add keys to paystack-config.json to accept payments');
  }
});

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import handler from '../api/auth.js';
import recommendations from '../api/recommendations.js';
import billing from '../api/billing.js';
import webhook from '../api/stripe-webhook.js';
const files = { '/billing-plan.js': ['billing-plan.js', 'text/javascript'], '/watches.js': ['watches.js', 'text/javascript'], '/': ['index.html', 'text/html'], '/index.html': ['index.html', 'text/html'], '/account.html': ['account.html', 'text/html'], '/account.js': ['account.js', 'text/javascript'], '/account.css': ['account.css', 'text/css'] };
http.createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  const api = { '/api/auth': handler, '/api/recommendations': recommendations, '/api/billing': billing, '/api/stripe-webhook': webhook }[path];
  if (api) {
    res.status = code => { res.statusCode = code; return res; };
    res.json = data => res.end(JSON.stringify(data));
    res.setHeader('Content-Type', 'application/json');
    if (path === '/api/stripe-webhook') return webhook(req, res);
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (Buffer.byteLength(body) > 4096) { res.statusCode = 413; return res.end('{}'); }
    }
    try { req.body = body ? JSON.parse(body) : {}; } catch { res.statusCode = 400; return res.end('{}'); }
    return api(req, res);
  }
  if (!files[path]) { res.statusCode = 404; return res.end('Not found'); }
  res.setHeader('Content-Type', files[path][1]);
  res.end(await readFile(files[path][0]));
}).listen(3000, '0.0.0.0', () => console.log('WristWise development server listening on port 3000'));

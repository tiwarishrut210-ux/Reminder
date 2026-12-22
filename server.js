const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const USERS_FILE = path.join(__dirname, 'users.json');
const REMINDERS_FILE = path.join(__dirname, 'reminders.json');

function loadFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return fallback;
  }
}

let users = loadFile(USERS_FILE, {});        // key: lowercase name -> { name, salt, hash }
let reminders = loadFile(REMINDERS_FILE, []); // { id, text, owner, forUser, when, done }
const sessions = new Map();                   // login token -> user key

function saveUsers() {
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
}
function saveReminders() {
  fs.writeFileSync(REMINDERS_FILE, JSON.stringify(reminders, null, 2));
}

function hashPin(pin, salt) {
  return crypto.scryptSync(pin, salt, 32).toString('hex');
}

function newToken() {
  return crypto.randomBytes(24).toString('hex');
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 10000) {
        req.destroy();
        reject(new Error('Request too big'));
      }
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        reject(new Error('Bad JSON'));
      }
    });
    req.on('error', reject);
  });
}

function currentUser(req) {
  const auth = req.headers.authorization || '';
  return sessions.get(auth.replace('Bearer ', '')) || null;
}

function displayName(key) {
  return users[key] ? users[key].name : key;
}

// Only reminders you made, or that were made for you
function visibleReminders(me) {
  return reminders
    .filter(r => r.owner === me || r.forUser === me)
    .map(r => ({
      id: r.id,
      text: r.text,
      when: r.when,
      done: r.done,
      fromName: displayName(r.owner),
      forName: displayName(r.forUser),
      canDelete: r.owner === me,
      repeat: r.repeat || 'none',
      until: r.until || null
    }));
}

const MIME = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css'
};

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  try {
    // Create account
    if (p === '/api/signup' && req.method === 'POST') {
      const body = await readBody(req);
      const cleanName = String(body.name || '').trim().slice(0, 30);
      const key = cleanName.toLowerCase();
      const pin = String(body.pin || '');

      if (!cleanName) return sendJson(res, 400, { error: 'Please type your name.' });
      if (!/^\d{4}$/.test(pin)) return sendJson(res, 400, { error: 'PIN must be exactly 4 digits.' });
      if (users[key]) return sendJson(res, 409, { error: 'That name is taken. Try logging in.' });

      const salt = crypto.randomBytes(16).toString('hex');
      users[key] = { name: cleanName, salt, hash: hashPin(pin, salt) };
      saveUsers();

      const token = newToken();
      sessions.set(token, key);
      return sendJson(res, 201, { token, name: cleanName });
    }

    // One button: creates the account if the name is new, otherwise checks the PIN
    if (p === '/api/enter' && req.method === 'POST') {
      const body = await readBody(req);
      const cleanName = String(body.name || '').trim().slice(0, 30);
      const key = cleanName.toLowerCase();
      const pin = String(body.pin || '').trim();

      if (!cleanName) return sendJson(res, 400, { error: 'Type your name first.' });
      if (!/^\d{4}$/.test(pin)) return sendJson(res, 400, { error: 'PIN must be exactly 4 digits.' });

      let created = false;
      let u = users[key];
      if (!u) {
        const salt = crypto.randomBytes(16).toString('hex');
        u = { name: cleanName, salt, hash: hashPin(pin, salt) };
        users[key] = u;
        saveUsers();
        created = true;
      } else if (hashPin(pin, u.salt) !== u.hash) {
        return sendJson(res, 401, { error: 'Wrong PIN for this name.' });
      }

      const token = newToken();
      sessions.set(token, key);
      return sendJson(res, 200, { token, name: u.name, created });
    }

    // Log in
    if (p === '/api/login' && req.method === 'POST') {
      const body = await readBody(req);
      const key = String(body.name || '').trim().toLowerCase();
      const pin = String(body.pin || '');
      const u = users[key];

      if (!u || hashPin(pin, u.salt) !== u.hash) {
        return sendJson(res, 401, { error: 'Wrong name or PIN.' });
      }

      const token = newToken();
      sessions.set(token, key);
      return sendJson(res, 200, { token, name: u.name });
    }

    // Everything below needs a logged-in user
    if (p.startsWith('/api/')) {
      const me = currentUser(req);
      if (!me) return sendJson(res, 401, { error: 'Please log in.' });

      if (p === '/api/reminders' && req.method === 'GET') {
        return sendJson(res, 200, visibleReminders(me));
      }

      if (p === '/api/reminders' && req.method === 'POST') {
        const body = await readBody(req);
        const text = String(body.text || '').trim().slice(0, 200);
        const when = new Date(body.when);
        const forName = String(body.forName || '').trim();
        const forKey = forName ? forName.toLowerCase() : me;

        if (!text || isNaN(when)) {
          return sendJson(res, 400, { error: 'Please type a reminder and a valid time.' });
        }
        if (!users[forKey]) {
          return sendJson(res, 400, { error: `No one named "${forName}" has signed up yet.` });
        }

        const repeat = ['daily', 'weekly'].includes(body.repeat) ? body.repeat : 'none';
        let until = null;
        if (repeat !== 'none' && body.until) {
          const u = new Date(body.until);
          if (isNaN(u)) return sendJson(res, 400, { error: 'End date is not valid.' });
          if (u < when) return sendJson(res, 400, { error: 'End date must be after the first reminder.' });
          until = u.toISOString();
        }

        reminders.push({
          id: Date.now().toString(36) + crypto.randomBytes(3).toString('hex'),
          text,
          owner: me,
          forUser: forKey,
          when: when.toISOString(),
          repeat,
          until,
          done: false
        });
        saveReminders();
        return sendJson(res, 201, { ok: true });
      }

      const match = p.match(/^\/api\/reminders\/([^/]+)$/);
      if (match) {
        const r = reminders.find(x => x.id === match[1]);
        if (!r || (r.owner !== me && r.forUser !== me)) {
          return sendJson(res, 404, { error: 'Reminder not found.' });
        }

        // Owner or the person it was made for can mark it done
        if (req.method === 'PUT') {
          const body = await readBody(req);
          if (body.next && r.repeat && r.repeat !== 'none') {
            const step = r.repeat === 'daily' ? 86400000 : 604800000;
            let next = new Date(r.when).getTime();
            do { next += step; } while (next <= Date.now());
            if (r.until && next > new Date(r.until).getTime()) {
              r.done = true;
            } else {
              r.when = new Date(next).toISOString();
            }
          } else {
            r.done = !!body.done;
          }
          saveReminders();
          return sendJson(res, 200, { ok: true });
        }

        // Only the person who made it can delete it
        if (req.method === 'DELETE') {
          if (r.owner !== me) {
            return sendJson(res, 403, { error: 'Only the person who made it can delete it.' });
          }
          reminders = reminders.filter(x => x !== r);
          saveReminders();
          return sendJson(res, 200, { ok: true });
        }
      }

      return sendJson(res, 404, { error: 'Not found' });
    }

    // Serve the web page and other files in /public
    let filePath = p === '/' ? '/index.html' : p;
    filePath = path.join(PUBLIC_DIR, path.normalize(filePath));
    if (!filePath.startsWith(PUBLIC_DIR)) {
      res.writeHead(403);
      return res.end('Forbidden');
    }

    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404);
        return res.end('Not found');
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
      res.end(data);
    });
  } catch (e) {
    sendJson(res, 400, { error: e.message });
  }
}).listen(PORT, () => {
  console.log('Server running on port ' + PORT);
});

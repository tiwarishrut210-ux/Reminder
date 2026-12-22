const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set. Add it in Render under Environment.');
}

// Supabase needs SSL. The connection string comes from Render's environment settings.
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

const SCHEMA = `
  create table if not exists app_users (
    key text primary key,
    name text not null,
    salt text not null,
    hash text not null
  );
  create table if not exists app_reminders (
    id text primary key,
    text text not null,
    owner text not null references app_users(key),
    for_user text not null references app_users(key),
    when_at timestamptz not null,
    repeat_mode text not null default 'none',
    until_at timestamptz,
    done boolean not null default false
  );
`;

pool.query(SCHEMA)
  .then(() => console.log('Database ready'))
  .catch(e => console.error('Database setup failed:', e.message));

const sessions = new Map(); // login token -> user key

function hashPin(pin, salt) {
  return crypto.scryptSync(pin, salt, 32).toString('hex');
}

function newToken() {
  return crypto.randomBytes(24).toString('hex');
}

function newId() {
  return Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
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

async function findUser(key) {
  const { rows } = await pool.query(
    'select key, name, salt, hash from app_users where key = $1',
    [key]
  );
  return rows[0] || null;
}

function toApi(r, me) {
  return {
    id: r.id,
    text: r.text,
    when: new Date(r.when_at).toISOString(),
    done: r.done,
    fromName: r.from_name,
    forName: r.for_name,
    canDelete: r.owner === me,
    repeat: r.repeat_mode,
    until: r.until_at ? new Date(r.until_at).toISOString() : null
  };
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
    // One button: creates the account if the name is new, otherwise checks the PIN
    if (p === '/api/enter' && req.method === 'POST') {
      const body = await readBody(req);
      const cleanName = String(body.name || '').trim().slice(0, 30);
      const key = cleanName.toLowerCase();
      const pin = String(body.pin || '').trim();

      if (!cleanName) return sendJson(res, 400, { error: 'Type your name first.' });
      if (!/^\d{4}$/.test(pin)) return sendJson(res, 400, { error: 'PIN must be exactly 4 digits.' });

      let user = await findUser(key);
      let created = false;
      if (!user) {
        const salt = crypto.randomBytes(16).toString('hex');
        await pool.query(
          'insert into app_users (key, name, salt, hash) values ($1, $2, $3, $4)',
          [key, cleanName, salt, hashPin(pin, salt)]
        );
        user = { key, name: cleanName };
        created = true;
      } else if (hashPin(pin, user.salt) !== user.hash) {
        return sendJson(res, 401, { error: 'Wrong PIN for this name.' });
      }

      const token = newToken();
      sessions.set(token, key);
      return sendJson(res, 200, { token, name: user.name, created });
    }

    // Everything below needs a logged-in user
    if (p.startsWith('/api/')) {
      const me = currentUser(req);
      if (!me) return sendJson(res, 401, { error: 'Please log in.' });

      if (p === '/api/reminders' && req.method === 'GET') {
        const { rows } = await pool.query(
          `select r.id, r.text, r.when_at, r.done, r.repeat_mode, r.until_at, r.owner,
                  ou.name as from_name, fu.name as for_name
           from app_reminders r
           join app_users ou on ou.key = r.owner
           join app_users fu on fu.key = r.for_user
           where r.owner = $1 or r.for_user = $1
           order by r.when_at`,
          [me]
        );
        return sendJson(res, 200, rows.map(r => toApi(r, me)));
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
        if (!(await findUser(forKey))) {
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

        await pool.query(
          `insert into app_reminders (id, text, owner, for_user, when_at, repeat_mode, until_at, done)
           values ($1, $2, $3, $4, $5, $6, $7, false)`,
          [newId(), text, me, forKey, when.toISOString(), repeat, until]
        );
        return sendJson(res, 201, { ok: true });
      }

      const match = p.match(/^\/api\/reminders\/([^/]+)$/);
      if (match) {
        const id = match[1];
        const { rows } = await pool.query('select * from app_reminders where id = $1', [id]);
        const r = rows[0];
        if (!r || (r.owner !== me && r.for_user !== me)) {
          return sendJson(res, 404, { error: 'Reminder not found.' });
        }

        // Owner or the person it was made for can mark it done
        if (req.method === 'PUT') {
          const body = await readBody(req);
          if (body.next && r.repeat_mode !== 'none') {
            const step = r.repeat_mode === 'daily' ? 86400000 : 604800000;
            let next = new Date(r.when_at).getTime();
            do { next += step; } while (next <= Date.now());
            if (r.until_at && next > new Date(r.until_at).getTime()) {
              await pool.query('update app_reminders set done = true where id = $1', [id]);
            } else {
              await pool.query('update app_reminders set when_at = $1 where id = $2', [new Date(next).toISOString(), id]);
            }
          } else {
            await pool.query('update app_reminders set done = $1 where id = $2', [!!body.done, id]);
          }
          return sendJson(res, 200, { ok: true });
        }

        // Only the person who made it can delete it
        if (req.method === 'DELETE') {
          if (r.owner !== me) {
            return sendJson(res, 403, { error: 'Only the person who made it can delete it.' });
          }
          await pool.query('delete from app_reminders where id = $1', [id]);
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
    console.error(e);
    sendJson(res, 500, { error: 'Something went wrong on the server. Please try again.' });
  }
}).listen(PORT, () => {
  console.log('Server running on port ' + PORT);
});

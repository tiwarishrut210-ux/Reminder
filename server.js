const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'reminders.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

// Load saved reminders (if the file exists)
let reminders = [];
try {
  reminders = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
} catch (e) {
  reminders = [];
}

function saveReminders() {
  fs.writeFileSync(DATA_FILE, JSON.stringify(reminders, null, 2));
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

const MIME = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css'
};

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  try {
    // List all reminders
    if (url.pathname === '/api/reminders' && req.method === 'GET') {
      return sendJson(res, 200, reminders);
    }

    // Add a reminder
    if (url.pathname === '/api/reminders' && req.method === 'POST') {
      const body = await readBody(req);
      const text = String(body.text || '').trim().slice(0, 200);
      const who = String(body.who || '').trim().slice(0, 50);
      const when = new Date(body.when);

      if (!text || isNaN(when)) {
        return sendJson(res, 400, { error: 'Please give a reminder text and a valid time' });
      }

      const reminder = {
        id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        text,
        who,
        when: when.toISOString(),
        done: false
      };
      reminders.push(reminder);
      saveReminders();
      return sendJson(res, 201, reminder);
    }

    // Mark done (PUT) or delete (DELETE) one reminder
    const match = url.pathname.match(/^\/api\/reminders\/([^/]+)$/);
    if (match) {
      const id = match[1];
      const index = reminders.findIndex(r => r.id === id);
      if (index === -1) {
        return sendJson(res, 404, { error: 'Reminder not found' });
      }

      if (req.method === 'DELETE') {
        reminders.splice(index, 1);
        saveReminders();
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'PUT') {
        const body = await readBody(req);
        reminders[index].done = !!body.done;
        saveReminders();
        return sendJson(res, 200, reminders[index]);
      }
    }

    // Serve the web page and any other file in /public
    let filePath = url.pathname === '/' ? '/index.html' : url.pathname;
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

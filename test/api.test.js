// Integration tests. Requires a reachable MongoDB; uses a throwaway database.
//   MONGODB_URI_TEST=mongodb://127.0.0.1:27017/auth_test npm test
process.env.NODE_ENV = 'test';
process.env.CORS_ORIGIN = 'http://localhost:3000';
process.env.LOGIN_RATE_LIMIT_MAX = '1000'; // the limiter itself is tested separately
process.env.UPLOAD_DIR = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'auth-uploads-'));

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const mongoose = require('mongoose');
const app = require('../src/app');

const MONGODB_URI_TEST = process.env.MONGODB_URI_TEST || 'mongodb://127.0.0.1:27017/auth_test';
const PASSWORD = 'correct horse battery';

let server;
let baseUrl;

// Minimal browser stand-in: keeps the session cookie and CSRF token between calls
const createAgent = () => {
  let cookie = '';
  let csrf = null;

  const request = async (method, path, { body, form, headers = {}, noCsrf = false } = {}) => {
    const unsafe = !['GET', 'HEAD'].includes(method);
    if (unsafe && !csrf && !noCsrf && path.startsWith('/api')) {
      await request('GET', '/api/auth/csrf-token');
    }
    const res = await fetch(baseUrl + path, {
      method,
      headers: {
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
        ...(cookie && { Cookie: cookie }),
        ...(unsafe && csrf && !noCsrf && { 'X-CSRF-Token': csrf }),
        ...headers,
      },
      body: form ?? (body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)),
    });

    const setCookies = res.headers.getSetCookie();
    for (const raw of setCookies) {
      const pair = raw.split(';')[0];
      const value = pair.slice(pair.indexOf('=') + 1);
      if (!value) {
        cookie = '';
        csrf = null;
      } else {
        cookie = pair;
      }
    }

    const text = await res.text();
    const json = text && res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : null;
    if (json?.csrfToken) csrf = json.csrfToken;
    return { status: res.status, body: json, headers: res.headers, setCookies };
  };

  return {
    request,
    get cookie() { return cookie; },
    set cookie(value) { cookie = value; },
    get csrf() { return csrf; },
  };
};

const registerAndLogin = async (username, password = PASSWORD) => {
  const agent = createAgent();
  const reg = await agent.request('POST', '/api/auth/register', { body: { username, password } });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  const res = await agent.request('POST', '/api/auth/login', { body: { username, password } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return { agent, id: res.body.user.id };
};

before(async () => {
  await mongoose.connect(MONGODB_URI_TEST, { serverSelectionTimeoutMS: 3000 });
  await mongoose.connection.dropDatabase();
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()));
  server = app.listen(0);
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server?.close();
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  require('fs').rmSync(process.env.UPLOAD_DIR, { recursive: true, force: true });
});

test('health check, 404 and security headers', async () => {
  const agent = createAgent();
  const res = await agent.request('GET', '/');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-powered-by'), null);
  assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
  assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.match(res.headers.get('strict-transport-security'), /max-age=63072000; includeSubDomains; preload/);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await agent.request('GET', '/nope')).status, 404);

  const api = await agent.request('GET', '/api/auth/csrf-token');
  assert.equal(api.headers.get('cache-control'), 'no-store');
});

test('CORS only allows the configured origin, with credentials', async () => {
  const ok = await fetch(baseUrl + '/api/auth/csrf-token', { headers: { Origin: 'http://localhost:3000' } });
  assert.equal(ok.headers.get('access-control-allow-origin'), 'http://localhost:3000');
  assert.equal(ok.headers.get('access-control-allow-credentials'), 'true');
  const evil = await fetch(baseUrl + '/api/auth/csrf-token', { headers: { Origin: 'https://evil.example' } });
  assert.equal(evil.headers.get('access-control-allow-origin'), null);
});

test('CSRF token is required on state-changing requests', async () => {
  const agent = createAgent();
  const body = { username: 'csrfuser', password: PASSWORD };
  assert.equal((await agent.request('POST', '/api/auth/register', { body, noCsrf: true })).status, 403);
  await agent.request('GET', '/api/auth/csrf-token');
  assert.equal((await agent.request('POST', '/api/auth/register', { body, headers: { 'X-CSRF-Token': 'wrong' } })).status, 403);
  assert.equal((await agent.request('POST', '/api/auth/register', { body })).status, 201);

  // A token from another session is useless
  const other = createAgent();
  await other.request('GET', '/api/auth/csrf-token');
  const stolen = await other.request('POST', '/api/auth/login', { body, headers: { 'X-CSRF-Token': agent.csrf } });
  assert.equal(stolen.status, 403);
});

test('register validation (Zod) and duplicates', async () => {
  const agent = createAgent();
  const reg = (body) => agent.request('POST', '/api/auth/register', { body });
  assert.equal((await reg({})).status, 400);
  assert.equal((await reg({ username: 'ab', password: PASSWORD })).status, 400);
  assert.equal((await reg({ username: 'alice', password: 'short-pass1' })).status, 400, '11 chars is too short');
  assert.equal((await reg({ username: 'alice', password: 'x'.repeat(129) })).status, 400, '129 chars is too long');
  assert.equal((await reg({ username: 'al ice', password: PASSWORD })).status, 400, 'no spaces');
  assert.equal((await reg({ username: { $ne: 1 }, password: PASSWORD })).status, 400);
  assert.equal((await reg('{bad json')).status, 400);
  assert.equal((await reg({ username: 'alice', password: 'x'.repeat(20000) })).status, 413, 'body size limit');

  const ok = await reg({ username: 'alice', password: 'x'.repeat(12) });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.user.password, undefined);
  assert.equal((await reg({ username: 'alice', password: PASSWORD })).status, 409);
});

test('login: secure cookie, session fixation protection, logout', async () => {
  const agent = createAgent();
  await agent.request('POST', '/api/auth/register', { body: { username: 'bob', password: PASSWORD } });
  const before = agent.cookie;
  assert.ok(before, 'anonymous session exists for the CSRF token');

  const res = await agent.request('POST', '/api/auth/login', { body: { username: 'bob', password: PASSWORD } });
  assert.equal(res.status, 200);
  assert.equal(res.body.token, undefined, 'no bearer token');
  assert.ok(res.body.csrfToken);
  const setCookie = res.setCookies.join('\n');
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.match(setCookie, /Path=\//);
  assert.notEqual(agent.cookie, before, 'session id is regenerated on login');

  // The pre-login session id must not be authenticated
  const fixated = createAgent();
  fixated.cookie = before;
  assert.equal((await fixated.request('GET', '/api/auth/profile')).status, 401);

  const session = await agent.request('GET', '/api/auth/session');
  assert.equal(session.status, 200);
  assert.equal(session.body.user.username, 'bob');
  assert.ok(Date.parse(session.body.reauthRequiredAt) - Date.now() > 7.9 * 3600 * 1000);

  // Logout destroys the session server-side: replaying the old cookie fails
  const stolenCookie = agent.cookie;
  assert.equal((await agent.request('POST', '/api/auth/logout')).status, 200);
  assert.equal((await agent.request('GET', '/api/auth/profile')).status, 401);
  const replay = createAgent();
  replay.cookie = stolenCookie;
  assert.equal((await replay.request('GET', '/api/auth/profile')).status, 401);
});

test('login errors are generic and the account locks after 5 failures', async () => {
  const agent = createAgent();
  await agent.request('POST', '/api/auth/register', { body: { username: 'carol', password: PASSWORD } });
  const login = (username, password) => agent.request('POST', '/api/auth/login', { body: { username, password } });

  const unknown = await login('ghost', PASSWORD);
  const wrong = await login('carol', 'wrong password!!');
  assert.equal(unknown.status, 401);
  assert.equal(wrong.status, 401);
  assert.deepEqual(unknown.body, wrong.body, 'same response for unknown user and wrong password');
  assert.deepEqual(wrong.body, { error: 'Invalid username or password' });

  for (let i = 0; i < 4; i++) await login('carol', 'wrong password!!');
  const locked = await login('carol', PASSWORD);
  assert.equal(locked.status, 401, 'correct password is refused while locked');
  assert.deepEqual(locked.body, wrong.body, 'lock is not revealed');
});

test('unknown usernames are checked against a dummy Argon2id hash', async () => {
  const { getDummyHash } = require('../src/utils/password');
  const hash = await getDummyHash();
  assert.match(hash, /^\$argon2id\$v=19\$/);
  for (const param of ['m=65536', 't=3', 'p=4']) assert.ok(hash.includes(param), param);
});

test('legacy bcrypt hashes still log in and get upgraded to argon2', async () => {
  const bcrypt = require('bcryptjs');
  const User = require('../src/models/user.model');
  await User.create({ username: 'legacy', password: await bcrypt.hash('secret123', 8) });

  const agent = createAgent();
  assert.equal((await agent.request('POST', '/api/auth/login', { body: { username: 'legacy', password: 'secret123' } })).status, 200);
  const user = await User.findOne({ username: 'legacy' });
  assert.ok(user.password.startsWith('$argon2id'));
});

test('rate limiter blocks after the limit per IP', async () => {
  const { createAuthLimiter } = require('../src/middleware/rateLimit.middleware');
  const mini = express();
  mini.post('/login', createAuthLimiter({ name: 'test', max: 3 }), (req, res) => res.json({ ok: true }));
  const s = mini.listen(0);
  const url = `http://127.0.0.1:${s.address().port}/login`;
  try {
    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await fetch(url, { method: 'POST' })).status);
    assert.deepEqual(statuses, [200, 200, 200, 429]);
  } finally {
    s.close();
  }
});

test('session idle (30 min) and absolute (8 h) timeouts', async () => {
  const User = require('../src/models/user.model');
  const { requireAuth } = require('../src/middleware/auth.middleware');
  const user = await User.findOne({ username: 'bob' });

  const run = (sessionData) =>
    new Promise((resolve) => {
      const req = {
        session: { ...sessionData, destroy: (cb) => cb() },
        get: () => '',
        originalUrl: '/api/test',
      };
      const res = {
        clearCookie() {},
        status(code) { this.code = code; return this; },
        json(body) { resolve({ status: this.code, body }); },
      };
      requireAuth(req, res, () => resolve({ status: 'next', user: req.user }));
    });

  const now = Date.now();
  const userId = String(user._id);
  assert.equal((await run({ userId, authenticatedAt: now - 1000, lastSeenAt: now - 1000 })).status, 'next');

  const idle = await run({ userId, authenticatedAt: now - 60 * 60e3, lastSeenAt: now - 31 * 60e3 });
  assert.equal(idle.status, 401);
  assert.equal(idle.body.reason, 'IDLE_TIMEOUT');

  const absolute = await run({ userId, authenticatedAt: now - 8 * 3600e3 - 1000, lastSeenAt: now - 1000 });
  assert.equal(absolute.status, 401);
  assert.equal(absolute.body.reason, 'REAUTH_REQUIRED');
});

test('security logs never contain passwords', async () => {
  const { logSecurityEvent } = require('../src/utils/securityLogger');
  const entry = logSecurityEvent('login.failed', { username: 'x', password: 'hunter2', nested: { secretKey: 'abc' } });
  assert.equal(entry.password, '[REDACTED]');
  assert.equal(entry.nested.secretKey, '[REDACTED]');
  assert.ok(!JSON.stringify(entry).includes('hunter2'));
});

test('profile hides private login activity from other users', async () => {
  const erin = await registerAndLogin('erin');
  const frank = await registerAndLogin('frank');

  const own = await erin.agent.request('GET', '/api/auth/profile');
  assert.equal(own.status, 200);
  assert.ok(own.body.user.userAgentString);
  assert.equal(own.body.user.password, undefined);

  const other = await erin.agent.request('GET', `/api/auth/profile/${frank.id}`);
  assert.equal(other.status, 200);
  assert.equal(other.body.user.username, 'frank');
  assert.equal(other.body.user.userAgentString, undefined);

  assert.equal((await erin.agent.request('GET', '/api/auth/profile/not-an-id')).status, 400);
  assert.equal((await erin.agent.request('GET', `/api/auth/profile/${new mongoose.Types.ObjectId()}`)).status, 404);
});

test('todo CRUD, validation and ownership', async () => {
  const { agent: a } = await registerAndLogin('grace');
  const { agent: b } = await registerAndLogin('heidi');

  assert.equal((await a.request('POST', '/api/todos', { body: {} })).status, 400);
  assert.equal((await a.request('POST', '/api/todos', { body: { title: '   ' } })).status, 400);
  assert.equal((await a.request('POST', '/api/todos', { body: { title: ['x'] } })).status, 400);
  assert.equal((await a.request('POST', '/api/todos', { body: { title: 'x'.repeat(101) } })).status, 400);
  assert.equal((await a.request('POST', '/api/todos', { body: { title: 'ok', description: 5 } })).status, 400);

  const created = await a.request('POST', '/api/todos', { body: { title: '  Buy milk ', description: '2L' } });
  assert.equal(created.status, 201);
  assert.equal(created.body.todo.title, 'Buy milk');
  assert.equal(created.body.todo.status, 'created');
  const id = created.body.todo.id;

  assert.equal((await a.request('GET', '/api/todos?status=bogus')).status, 400);
  assert.equal((await a.request('GET', '/api/todos?status=created')).body.count, 1);

  assert.equal((await a.request('PUT', `/api/todos/${id}`, { body: { status: 'nope' } })).status, 400);
  assert.equal((await a.request('PUT', `/api/todos/${id}`, { body: { title: '' } })).status, 400);
  assert.equal((await a.request('PUT', '/api/todos/bad-id', { body: { status: 'done' } })).status, 400);
  assert.equal((await b.request('PUT', `/api/todos/${id}`, { body: { status: 'done' } })).status, 404);

  const updated = await a.request('PUT', `/api/todos/${id}`, { body: { status: 'done' } });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.todo.status, 'done');
  assert.equal(updated.body.todo.title, 'Buy milk');

  assert.equal((await b.request('DELETE', `/api/todos/${id}`)).status, 404);
  assert.equal((await a.request('DELETE', `/api/todos/${id}`)).status, 200);
  assert.equal((await a.request('DELETE', `/api/todos/${id}`)).status, 404);
});

test('about me create/update/validation', async () => {
  const { agent } = await registerAndLogin('ivan');

  assert.equal((await agent.request('GET', '/api/allaboutme')).status, 404);
  assert.equal((await agent.request('POST', '/api/allaboutme', { body: {} })).status, 400, 'name is required');
  assert.equal((await agent.request('POST', '/api/allaboutme', { body: { name: { $gt: '' } } })).status, 400);

  const created = await agent.request('POST', '/api/allaboutme', {
    body: { name: 'Ivan', favoriteColor: 'blue', username: 'hacker', isAdmin: true }
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.aboutMe.username, 'ivan');
  assert.equal(created.body.aboutMe.isAdmin, undefined);

  const updated = await agent.request('POST', '/api/allaboutme', { body: { favoriteFood: 'pizza' } });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.aboutMe.name, 'Ivan');
  assert.equal(updated.body.aboutMe.favoriteFood, 'pizza');

  assert.equal((await agent.request('POST', '/api/allaboutme', { body: { name: null } })).status, 400);
});

test('player profile details and avatar upload', async () => {
  const ivan = await registerAndLogin('ivan2');
  const judy = await registerAndLogin('judy');
  const a = ivan.agent;

  assert.equal((await a.request('PUT', '/api/auth/profile', { body: {} })).status, 400);
  assert.equal((await a.request('PUT', '/api/auth/profile', { body: { bio: 5 } })).status, 400);
  assert.equal((await a.request('PUT', '/api/auth/profile', { body: { displayName: 'x'.repeat(51) } })).status, 400);
  const updated = await a.request('PUT', '/api/auth/profile', {
    body: { displayName: 'Ivan The Great', country: 'Thailand', position: 'Striker', username: 'hacker' }
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.user.username, 'ivan2');
  assert.equal(updated.body.user.profile.displayName, 'Ivan The Great');
  const cleared = await a.request('PUT', '/api/auth/profile', { body: { country: null } });
  assert.equal(cleared.body.user.profile.country, null);
  assert.equal(cleared.body.user.profile.position, 'Striker');

  const upload = (bytes, name = 'a.png') => {
    const form = new FormData();
    form.append('avatar', new Blob([bytes]), name);
    return a.request('POST', '/api/auth/profile/avatar', { form });
  };
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);

  assert.equal((await upload(Buffer.from('<script>alert(1)</script>'), 'evil.png')).status, 400);
  assert.equal((await upload(Buffer.alloc(2 * 1024 * 1024 + 1, 0xff))).status, 400);

  const first = await upload(png);
  assert.equal(first.status, 200);
  assert.match(first.body.avatarUrl, /^\/uploads\/avatars\/[0-9a-f-]+\.png$/);
  const img = await fetch(baseUrl + first.body.avatarUrl);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('x-content-type-options'), 'nosniff');

  const second = await upload(png);
  assert.notEqual(second.body.avatarUrl, first.body.avatarUrl);
  assert.equal((await fetch(baseUrl + first.body.avatarUrl)).status, 404);

  const seen = await judy.agent.request('GET', `/api/auth/profile/${ivan.id}`);
  assert.equal(seen.body.user.avatarUrl, second.body.avatarUrl);
  assert.equal(seen.body.user.profile.displayName, 'Ivan The Great');

  assert.equal((await a.request('DELETE', '/api/auth/profile/avatar')).status, 200);
  assert.equal((await fetch(baseUrl + second.body.avatarUrl)).status, 404);
  assert.equal((await a.request('DELETE', '/api/auth/profile/avatar')).status, 404);
});

test('login location tracking and admin map API', async () => {
  const { setGeoReader, pickLocation } = require('../src/utils/geo');
  const { coarsenOldLoginEvents } = require('../src/jobs/loginEventRetention');
  const User = require('../src/models/user.model');
  const LoginEvent = require('../src/models/loginEvent.model');

  // Stand-in for the GeoLite2 database
  setGeoReader({
    city: () => ({
      country: { isoCode: 'LA' },
      city: { names: { en: 'Vientiane' } },
      location: { latitude: 17.97, longitude: 102.6, accuracyRadius: 20 },
    }),
  });
  const eventsFor = async (filter, count) => {
    for (let i = 0; i < 50; i++) { // events are written without blocking the login
      const found = await LoginEvent.find(filter).sort({ createdAt: 1 }).lean();
      if (found.length >= count) return found;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('login events not written');
  };

  const startedAt = new Date();
  try {
    const { agent, id } = await registerAndLogin('kim'); // login without GPS -> IP location
    const gps = createAgent();
    const ok = await gps.request('POST', '/api/auth/login', {
      body: { username: 'kim', password: PASSWORD, geo: { lat: 17.9757, lng: 102.6331, accuracy: 12.4 } },
    });
    assert.equal(ok.status, 200);
    const junk = createAgent();
    const stillOk = await junk.request('POST', '/api/auth/login', {
      body: { username: 'kim', password: PASSWORD, geo: { lat: 'x', lng: 999 } },
    });
    assert.equal(stillOk.status, 200, 'bad GPS never blocks login');
    await createAgent().request('POST', '/api/auth/login', { body: { username: 'kim', password: 'wrong password!!' } });
    await createAgent().request('POST', '/api/auth/login', { body: { username: 'nobody-here', password: PASSWORD } });

    const kimEvents = await eventsFor({ user: id }, 4);
    assert.deepEqual(kimEvents.map((e) => [e.success, e.source]), [
      [true, 'ip'], [true, 'gps'], [true, 'ip'], [false, 'ip'],
    ]);
    assert.equal(kimEvents[0].accuracyM, 20000, 'MaxMind radius km -> m');
    assert.equal(kimEvents[1].lat, 17.9757);
    assert.equal(kimEvents[1].accuracyM, 12);
    assert.equal(kimEvents[1].country, 'LA', 'country/city always come from the IP');
    const unknown = await eventsFor({ user: null, success: false, createdAt: { $gte: startedAt } }, 1);
    assert.equal(unknown[0].city, 'Vientiane');

    // GPS sanity checks
    const ipGeo = { lat: 1, lng: 2, accuracyM: 50000 };
    assert.equal(pickLocation(ipGeo, { lat: 1, lng: 2, accuracy: 6000 }).source, 'ip', 'too inaccurate');
    assert.equal(pickLocation(ipGeo, { lat: 91, lng: 2, accuracy: 10 }).source, 'ip', 'out of range');

    // Admin API: login required, admin role required
    assert.equal((await createAgent().request('GET', '/api/admin/login-events')).status, 401);
    assert.equal((await agent.request('GET', '/api/admin/login-events')).status, 403);
    assert.equal((await agent.request('GET', '/api/auth/profile')).body.user.role, 'user');

    await User.updateOne({ _id: id }, { $set: { role: 'admin' } }); // what `npm run make-admin` does
    const list = await agent.request('GET', '/api/admin/login-events?days=7');
    assert.equal(list.status, 200);
    assert.ok(list.body.count >= 5);
    const gpsRow = list.body.events.find((e) => e.source === 'gps');
    assert.equal(gpsRow.username, 'kim');
    assert.equal(gpsRow.accuracyM, 12);
    const failedOnly = await agent.request('GET', '/api/admin/login-events?success=false');
    assert.ok(failedOnly.body.events.every((e) => e.success === false));
    assert.equal((await agent.request('GET', '/api/admin/login-events?days=0')).status, 400);
    assert.equal((await agent.request('GET', '/api/admin/login-events?userId=bad')).status, 400);

    // Retention: exact points older than 90 days are dropped, country/city stay
    const old = await LoginEvent.collection.insertOne({
      user: null, success: true, ip: '203.0.113.9', country: 'TH', city: 'Bangkok',
      lat: 13.75, lng: 100.5, accuracyM: 20000, source: 'ip',
      createdAt: new Date(Date.now() - 100 * 24 * 3600 * 1000),
    });
    assert.ok((await coarsenOldLoginEvents()) >= 1);
    const coarsened = await LoginEvent.findById(old.insertedId).lean();
    assert.equal(coarsened.lat, null);
    assert.equal(coarsened.city, 'Bangkok');
    assert.equal((await LoginEvent.findById(kimEvents[1]._id).lean()).lat, 17.9757, 'recent points untouched');
  } finally {
    setGeoReader(null);
  }
});

test('users see only their own login locations', async () => {
  const LoginEvent = require('../src/models/loginEvent.model');
  const User = require('../src/models/user.model');
  const waitForEvents = async (userId, count) => {
    for (let i = 0; i < 50; i++) {
      if ((await LoginEvent.countDocuments({ user: userId })) >= count) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('login events not written');
  };

  const lee = await registerAndLogin('lee');
  const mia = await registerAndLogin('mia');
  await createAgent().request('POST', '/api/auth/login', { body: { username: 'lee', password: 'wrong password!!' } });
  await createAgent().request('POST', '/api/auth/login', {
    body: { username: 'lee', password: PASSWORD, geo: { lat: 17.9757, lng: 102.6331, accuracy: 15 } },
  });
  await waitForEvents(lee.id, 3);
  await waitForEvents(mia.id, 1);
  assert.equal((await User.findById(lee.id)).role, 'user');

  const mine = await lee.agent.request('GET', '/api/auth/login-events');
  assert.equal(mine.status, 200);
  assert.equal(mine.body.count, 3);
  assert.ok(mine.body.events.every((e) => e.username === 'lee'), 'only own events');
  assert.ok(mine.body.events.some((e) => e.success === false), 'failed attempts on my account are shown');
  assert.ok(mine.body.events.some((e) => e.source === 'gps' && e.lat === 17.9757));
  assert.ok(mine.body.events.some((e) => e.lat === null), 'attempts without a location are listed too');
  assert.ok(new Date(mine.body.events[0].createdAt) >= new Date(mine.body.events[2].createdAt), 'newest first');

  // Asking for someone else's events is ignored: still only your own
  const sneaky = await lee.agent.request('GET', `/api/auth/login-events?userId=${mia.id}`);
  assert.equal(sneaky.status, 200);
  assert.ok(sneaky.body.events.every((e) => e.username === 'lee'));

  const failedOnly = await lee.agent.request('GET', '/api/auth/login-events?success=false');
  assert.deepEqual(failedOnly.body.events.map((e) => e.success), [false]);

  assert.equal((await mia.agent.request('GET', '/api/auth/login-events')).body.count, 1);
  assert.equal((await lee.agent.request('GET', '/api/auth/login-events?limit=5000')).status, 400);
  assert.equal((await createAgent().request('GET', '/api/auth/login-events')).status, 401);
  assert.equal((await lee.agent.request('GET', '/api/admin/login-events')).status, 403, 'still no access to everyone');
});

test('Hmong creators: top ranking, admin management and YouTube refresh', async () => {
  const User = require('../src/models/user.model');
  const config = require('../src/config');
  const { refreshYoutubeCreators } = require('../src/jobs/creatorRefresh');

  const viewer = await registerAndLogin('creatorfan');
  const admin = await registerAndLogin('creatoradmin');
  await User.updateOne({ _id: admin.id }, { $set: { role: 'admin' } });

  const add = (body) => admin.agent.request('POST', '/api/admin/creators', { body });
  const yt = await add({ name: 'Big Channel', platform: 'youtube', youtubeChannelId: 'UCs6Jrb-GcbxfTwzpNzF_uYQ', followers: 1000, languages: ['hmong'], niche: 'Music', region: 'Laos' });
  assert.equal(yt.status, 201, JSON.stringify(yt.body));
  assert.equal(yt.body.creator.niche, 'music');
  assert.equal(yt.body.creator.followersSource, 'manual');
  assert.equal((await add({ name: 'Handle Channel', platform: 'youtube', youtubeHandle: 'hmongdid', followers: 50 })).status, 201);
  assert.equal((await add({ name: 'Tok', platform: 'tiktok', followers: 5000, languages: ['vietnamese'], region: 'Vietnam' })).status, 201);
  assert.equal((await add({ name: 'Page', platform: 'facebook', url: 'https://www.facebook.com/page/', followers: 300 })).status, 201);
  assert.equal((await add({ name: 'Unknown', platform: 'facebook' })).status, 201);

  // Validation and conflicts
  assert.equal((await add({ name: 'Tok', platform: 'tiktok' })).status, 409);
  assert.equal((await add({ name: 'X', platform: 'myspace' })).status, 400);
  assert.equal((await add({ name: 'X', platform: 'facebook', url: 'http://insecure.example' })).status, 400);
  assert.equal((await add({ name: 'X', platform: 'tiktok', youtubeHandle: '@nope' })).status, 400);
  assert.equal((await viewer.agent.request('POST', '/api/admin/creators', { body: { name: 'X', platform: 'tiktok' } })).status, 403);

  // Ranking: highest first, unknown counts left out, filters work
  const top = await viewer.agent.request('GET', '/api/creators/top');
  assert.equal(top.status, 200);
  assert.deepEqual(top.body.creators.map((c) => c.name), ['Tok', 'Big Channel', 'Page', 'Handle Channel']);
  assert.deepEqual(top.body.creators.map((c) => c.rank), [1, 2, 3, 4]);
  assert.deepEqual((await viewer.agent.request('GET', '/api/creators/top?platform=youtube&limit=1')).body.creators.map((c) => c.name), ['Big Channel']);
  assert.deepEqual((await viewer.agent.request('GET', '/api/creators/top?language=Hmong')).body.creators.map((c) => c.name), ['Big Channel']);
  assert.deepEqual((await viewer.agent.request('GET', '/api/creators/top?region=viet')).body.creators.map((c) => c.name), ['Tok']);
  assert.equal((await viewer.agent.request('GET', '/api/creators/top?limit=500')).status, 400);
  assert.equal((await createAgent().request('GET', '/api/creators/top')).status, 200);

  const byPlatform = await viewer.agent.request('GET', '/api/creators/top/by-platform?limit=5');
  assert.deepEqual(byPlatform.body.youtube.map((c) => c.name), ['Big Channel', 'Handle Channel']);
  assert.deepEqual(byPlatform.body.tiktok.map((c) => c.name), ['Tok']);
  assert.deepEqual(byPlatform.body.facebook.map((c) => c.name), ['Page']);

  // Manual update
  const upd = await admin.agent.request('PUT', `/api/admin/creators/${top.body.creators[2].id}`, { body: { followers: 9000 } });
  assert.equal(upd.status, 200);
  assert.equal(upd.body.creator.followers, 9000);
  assert.ok(upd.body.creator.followersUpdatedAt);
  assert.equal((await admin.agent.request('PUT', `/api/admin/creators/${top.body.creators[2].id}`, { body: {} })).status, 400);

  // Refresh without a key is refused
  assert.equal((await admin.agent.request('POST', '/api/admin/creators/refresh')).status, 503);

  // YouTube refresh with a stubbed API: by id, by handle (id gets stored), hidden counts kept
  const realFetch = global.fetch;
  const youtubeUrls = [];
  config.YOUTUBE_API_KEY = 'test-key';
  global.fetch = async (url, opts) => {
    if (!String(url).startsWith('https://www.googleapis.com/')) return realFetch(url, opts);
    youtubeUrls.push(String(url));
    const params = new URL(url).searchParams;
    const items = params.get('forHandle') === 'hmongdid'
      ? [{ id: 'UCaaaaaaaaaaaaaaaaaaaaaa', statistics: { hiddenSubscriberCount: true } }]
      : params.get('id') ? [{ id: 'UCs6Jrb-GcbxfTwzpNzF_uYQ', statistics: { subscriberCount: '123456' } }] : [];
    return new Response(JSON.stringify({ items }), { headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const result = await refreshYoutubeCreators();
    assert.deepEqual(result, { checked: 2, updated: 2, notFound: [] });
  } finally {
    global.fetch = realFetch;
    config.YOUTUBE_API_KEY = '';
  }
  assert.equal(youtubeUrls.length, 2);
  const after = (await viewer.agent.request('GET', '/api/creators/top?platform=youtube')).body.creators;
  assert.deepEqual(after.map((c) => [c.name, c.followers, c.followersSource]), [
    ['Big Channel', 123456, 'youtube_api'],
    ['Handle Channel', 50, 'manual'],
  ]);
  const Creator = require('../src/models/creator.model');
  assert.equal((await Creator.findOne({ name: 'Handle Channel' })).youtubeChannelId, 'UCaaaaaaaaaaaaaaaaaaaaaa');

  // Delete
  const del = await admin.agent.request('DELETE', `/api/admin/creators/${yt.body.creator.id}`);
  assert.equal(del.status, 200);
  assert.equal((await admin.agent.request('DELETE', `/api/admin/creators/${yt.body.creator.id}`)).status, 404);
});

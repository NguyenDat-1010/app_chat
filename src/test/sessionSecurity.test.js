const assert = require('node:assert/strict');
const { once } = require('node:events');
const test = require('node:test');
const bcrypt = require('bcrypt');
const cookieParser = require('cookie-parser');
const express = require('express');
const { OAuth2Client } = require('google-auth-library');
const RefreshToken = require('../models/Refreshtoken');
const User = require('../models/User');
const authRoutes = require('../routes/authRoutes');
const errorMiddleware = require('../middleware/errorMiddleware');
const { hashToken } = require('../utils/token');

test('session routes enforce the configured origin and keep refresh cookies scoped', async (t) => {
    const originalEnv = {
        TURNSTILE_SECRET_KEY: process.env.TURNSTILE_SECRET_KEY,
        CLIENT_URL: process.env.CLIENT_URL,
        GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
        JWT_SECRET: process.env.JWT_SECRET,
        NODE_ENV: process.env.NODE_ENV
    };
    t.after(() => {
        for (const [name, value] of Object.entries(originalEnv)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    });
    process.env.JWT_SECRET = 'session-test-secret';
    process.env.TURNSTILE_SECRET_KEY = 'test-secret';
    const localFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (url) => {
        assert.equal(url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
        const hostname = new URL(process.env.CLIENT_URL || 'http://localhost:5173').hostname;
        return Response.json({ success: true, hostname, action: 'login' });
    });
    process.env.GOOGLE_CLIENT_ID = 'session-test-client';
    const email = 'session@example.invalid';
    const password = 'test password';
    const user = {
        _id: '0123456789abcdef01234567',
        password: await bcrypt.hash(password, 4),
        googleId: 'test-google-user',
        avatar: 'https://example.invalid/avatar.png'
    };
    t.mock.method(User, 'findOne', async () => user);
    t.mock.method(OAuth2Client.prototype, 'verifyIdToken', async () => ({
        getPayload: () => ({ sub: user.googleId, email, email_verified: true })
    }));

    const sessions = new Map();
    const create = t.mock.method(RefreshToken, 'create', async (session) => {
        sessions.set(session.tokenHash, { ...session, revokedAt: null });
    });
    const revoke = ({ tokenHash, revokedAt }, update) => {
        const session = sessions.get(tokenHash);
        if (!session || session.revokedAt !== revokedAt) return null;
        Object.assign(session, update);
        return session;
    };
    const rotate = t.mock.method(RefreshToken, 'findOneAndUpdate', revoke);
    const logout = t.mock.method(RefreshToken, 'updateOne', revoke);

    const app = express();
    app.use(express.json(), cookieParser());
    app.use('/api/auth', authRoutes);
    app.use(errorMiddleware);
    const server = app.listen(0, '127.0.0.1');
    t.after(() => new Promise((resolve) => server.close(resolve)));
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}/api/auth`;
    const post = (route, { origin, cookie, body } = {}) => localFetch(`${base}/${route}`, {
        method: 'POST',
        headers: {
            ...(origin !== undefined && { Origin: origin }),
            ...(cookie && { Cookie: cookie }),
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(body ?? {})
    });

    function readCookie(response, secure) {
        const header = response.headers.get('set-cookie');
        assert.match(header, /^refreshToken=/);
        assert.match(header, /; Path=\/api\/auth(?:;|$)/);
        assert.match(header, /; HttpOnly(?:;|$)/);
        assert.match(header, /; SameSite=Lax(?:;|$)/);
        assert.equal(/; Secure(?:;|$)/.test(header), secure);
        return header.split(';')[0];
    }

    delete process.env.CLIENT_URL;
    process.env.NODE_ENV = 'development';
    const login = await post('login', { body: { email, password, turnstileToken: 'dev-token' } });
    assert.equal(login.status, 200);
    const devCookie = readCookie(login, false);
    const devRefresh = await post('refresh', { origin: 'http://localhost:5173', cookie: devCookie });
    assert.equal(devRefresh.status, 200);
    assert.notEqual(readCookie(devRefresh, false), devCookie);

    process.env.NODE_ENV = 'production';
    const origin = 'https://chat.example.invalid';
    process.env.CLIENT_URL = origin;
    const productionLogin = await post('login', { origin, body: { email, password, turnstileToken: 'prod-token' } });
    assert.equal(productionLogin.status, 200);
    readCookie(productionLogin, true);
    const google = await post('google', { origin, body: { idToken: 'test-id-token' } });
    assert.equal(google.status, 200);
    const cookie = readCookie(google, true);
    assert.equal(rotate.mock.callCount(), 1);
    assert.equal(create.mock.callCount(), 4);

    for (const route of ['refresh', 'logout']) {
        for (const invalidOrigin of [undefined, 'null', 'https://other.example.invalid', `${origin}:444`]) {
            const response = await post(route, { origin: invalidOrigin, cookie });
            assert.equal(response.status, 403);
            assert.equal(response.headers.get('set-cookie'), null);
            assert.equal(typeof (await response.json()).message, 'string');
        }
    }
    assert.equal(rotate.mock.callCount(), 1);
    assert.equal(logout.mock.callCount(), 0);
    assert.equal(create.mock.callCount(), 4);

    const refreshed = await post('refresh', { origin, cookie });
    assert.equal(refreshed.status, 200);
    assert.ok((await refreshed.json()).accessToken);
    const rotatedCookie = readCookie(refreshed, true);
    assert.notEqual(rotatedCookie, cookie);
    assert.ok(sessions.get(hashToken(cookie.slice('refreshToken='.length))).revokedAt);

    const loggedOut = await post('logout', { origin, cookie: rotatedCookie });
    assert.equal(loggedOut.status, 200);
    assert.equal(readCookie(loggedOut, true), 'refreshToken=');
    assert.match(loggedOut.headers.get('set-cookie'), /Expires=Thu, 01 Jan 1970/);
    assert.ok(sessions.get(hashToken(rotatedCookie.slice('refreshToken='.length))).revokedAt);
});

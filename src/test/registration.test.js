const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const test = require('node:test');
const bcrypt = require('bcrypt');
const express = require('express');
const mongoose = require('mongoose');
const authRoutes = require('../routes/authRoutes');
const registrationService = require('../services/registrationService');
const errorMiddleware = require('../middleware/errorMiddleware');
const PendingRegistration = require('../models/PendingRegistration');
const RegistrationEmailLimit = require('../models/RegistrationEmailLimit');
const User = require('../models/User');
const { hashToken } = require('../utils/token');

test('registration verifies the mailbox before activating exactly one account', { timeout: 15000 }, async (t) => {
    const dbName = `appchat_registration_test_${randomUUID().replaceAll('-', '')}`;
    await mongoose.connect(process.env.APPCHAT_TEST_MONGO_URL || 'mongodb://127.0.0.1:27017', {
        dbName, serverSelectionTimeoutMS: 3000
    });
    let server;
    const variables = {
        REQUIRE_EMAIL_VERIFY: 'true',
        CLIENT_URL: 'https://chat.example.invalid',
        TURNSTILE_SECRET_KEY: 'test-secret',
        JWT_SECRET: randomUUID(),
        REGISTRATION_OTP_SECRET: 'ab'.repeat(32),
        VERIFY_CODE_TTL_MIN: '2',
        MAILJET_API_KEY: 'test',
        MAILJET_SECRET_KEY: 'secret',
        MAILJET_FROM_EMAIL: 'appchat@example.invalid',
        MAILJET_FROM_NAME: 'AppChat'
    };
    const originalEnv = Object.fromEntries(Object.keys(variables).map((name) => [name, process.env[name]]));
    Object.assign(process.env, variables);
    t.after(async () => {
        for (const [name, value] of Object.entries(originalEnv)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
        if (server) await new Promise((resolve) => server.close(resolve));
        await mongoose.connection.dropDatabase();
        await mongoose.disconnect();
    });
    await Promise.all([User.createIndexes(), PendingRegistration.createIndexes(), RegistrationEmailLimit.createIndexes()]);

    const sent = new Map();
    const localFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        if (url === 'https://challenges.cloudflare.com/turnstile/v0/siteverify') {
            return Response.json({ success: true, hostname: 'chat.example.invalid', action: options.body.get('response') });
        }
        assert.equal(url, 'https://api.mailjet.com/v3.1/send');
        assert.equal(options.method, 'POST');
        assert.equal(options.headers.Authorization, 'Basic ' + Buffer.from('test:secret').toString('base64'));
        const [message] = JSON.parse(options.body).Messages;
        assert.deepEqual(message.From, { Email: variables.MAILJET_FROM_EMAIL, Name: 'AppChat' });
        const address = message.To[0].Email;
        if (address === 'failure@example.invalid') return Response.json({ Messages: [{ Status: 'error' }] });
        assert.ok(message.TextPart.includes(`Mã hết hạn sau ${process.env.VERIFY_CODE_TTL_MIN} phút.`));
        sent.set(address, message.TextPart.match(/\b\d{6}\b/)[0]);
        return Response.json({ Messages: [{ Status: 'success' }] });
    });

    const app = express();
    app.use(express.json());
    app.use('/api/auth', authRoutes);
    app.use(errorMiddleware);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}/api/auth`;
    const post = async (route, body) => {
        if (route !== 'register/verify') body = { ...body, turnstileToken: route.split('/').pop() };
        const response = await localFetch(`${base}/${route}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
        });
        return { status: response.status, data: await response.json(), cookie: response.headers.get('set-cookie') };
    };

    const email = 'member@example.invalid';
    const credentials = { username: 'member', email, password: 'member password' };
    assert.equal((await post('register', { ...credentials, email: [email] })).status, 400);
    assert.equal(sent.size, 0);
    const started = await post('register', { ...credentials, email: ` ${email.toUpperCase()} ` });
    assert.equal(started.status, 202);
    assert.equal(started.cookie, null);
    assert.deepEqual(Object.keys(started.data), ['registrationId']);
    const { registrationId } = started.data;
    const pendingFilter = { registrationHash: hashToken(registrationId) };
    const pending = await PendingRegistration.findOne(pendingFilter).lean();
    assert.equal(pending.codeExpiresAt - pending.sentAt, 120000);
    const firstCode = sent.get(email);
    assert.equal(pending.email, email);
    assert.match(pending.codeHash, /^[a-f0-9]{64}$/);
    assert.ok(await bcrypt.compare(credentials.password, pending.passwordHash));
    assert.equal(await User.countDocuments({ email }), 0);
    assert.equal((await post('login', credentials)).status, 400);
    assert.equal((await post('register', { ...credentials, username: 'other-member' })).status, 429);
    assert.equal((await post('register/resend', { registrationId })).status, 429);

    const incorrectCode = firstCode === '000000' ? '111111' : '000000';
    for (let count = 0; count < 5; count++) {
        assert.equal((await post('register/verify', { registrationId, code: incorrectCode })).status, 400);
    }
    assert.equal((await post('register/verify', { registrationId, code: firstCode })).status, 400);
    assert.equal(await User.countDocuments({ email }), 0);

    const allowResend = async () => {
        const oldDate = new Date(Date.now() - 61000);
        await PendingRegistration.updateOne(pendingFilter, { sentAt: oldDate });
        await RegistrationEmailLimit.updateOne({ _id: hashToken(email) }, { nextSendAt: oldDate });
    };
    await allowResend();
    process.env.VERIFY_CODE_TTL_MIN = '3';
    assert.equal((await post('register/resend', { registrationId })).status, 202);
    const resent = await PendingRegistration.findOne(pendingFilter).lean();
    assert.equal(resent.codeExpiresAt - resent.sentAt, 180000);
    const secondCode = sent.get(email);
    assert.notEqual(secondCode, firstCode);
    assert.equal((await post('register/verify', { registrationId, code: firstCode })).status, 400);
    await PendingRegistration.updateOne(pendingFilter, { codeExpiresAt: new Date(0) });
    assert.equal((await post('register/verify', { registrationId, code: secondCode })).status, 400);

    await allowResend();
    assert.equal((await post('register/resend', { registrationId })).status, 202);
    const code = sent.get(email);
    const results = await Promise.all([post('register/verify', { registrationId, code }), post('register/verify', { registrationId, code })]);
    assert.ok(results.every(({ status, cookie }) => status === 200 && cookie === null));
    assert.equal(await User.countDocuments({ email }), 1);
    assert.ok((await User.findOne({ email })).emailVerifiedAt instanceof Date);
    assert.equal((await post('login', credentials)).status, 200);
    assert.equal((await post('register/resend', { registrationId })).status, 400);
    await PendingRegistration.updateOne(pendingFilter, { codeExpiresAt: new Date(0) });
    assert.equal((await post('register/verify', { registrationId, code })).status, 400);

    await RegistrationEmailLimit.updateOne({ _id: hashToken(email) }, { count: 5, nextSendAt: new Date(0) });
    await User.deleteOne({ email });
    assert.equal((await post('register', credentials)).status, 429);

    const failureEmail = 'failure@example.invalid';
    assert.equal((await post('register', { ...credentials, email: failureEmail })).status, 503);
    assert.equal(await User.countDocuments({ email: failureEmail }), 0);

    await t.test('disabled verification creates a login immediately without sending mail', async () => {
        process.env.REQUIRE_EMAIL_VERIFY = 'false';
        delete process.env.REGISTRATION_OTP_SECRET;
        delete process.env.MAILJET_API_KEY;
        const config = await localFetch(`${base}/register/config`);
        assert.deepEqual(await config.json(), { requireEmailVerify: false });
        const direct = { ...credentials, email: 'direct@example.invalid' };
        const created = await post('register', direct);
        assert.equal(created.status, 201);
        assert.deepEqual(created.data, { registered: true });
        assert.equal(sent.has(direct.email), false);
        assert.equal(await PendingRegistration.countDocuments({ email: direct.email }), 0);
        const account = await User.findOne({ email: direct.email });
        assert.equal(account.emailVerifiedAt, undefined);
        assert.ok(await bcrypt.compare(direct.password, account.password));
        assert.equal((await post('login', direct)).status, 200);
        await assert.rejects(registrationService.start(direct), { status: 409 });
        await assert.rejects(registrationService.resend({ registrationId }), { status: 409 });
        await assert.rejects(registrationService.verify({ registrationId, code }), { status: 409 });
    });
});

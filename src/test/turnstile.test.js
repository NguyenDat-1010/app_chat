const assert = require('node:assert/strict');
const test = require('node:test');
const requireTurnstile = require('../middleware/turnstile');

test('Turnstile rejects invalid tokens, contexts and provider failures', async t => {
    const env = process.env;
    process.env = { ...env, NODE_ENV: 'production', CLIENT_URL: 'https://chat.example', TURNSTILE_SECRET_KEY: 'secret' };
    t.after(() => { process.env = env; });
    const verify = turnstileToken => requireTurnstile('login')({ body: { turnstileToken } }, {}, err => err?.status);
    const valid = { success: true, hostname: 'chat.example', action: 'login' };
    let result = valid;
    const siteverify = t.mock.method(globalThis, 'fetch', async () => Response.json(result));
    for (const token of [undefined, ' ', [], 'a'.repeat(2049)]) assert.equal(await verify(token), 400);
    assert.equal(siteverify.mock.callCount(), 0);
    assert.equal(await verify('token'), undefined);
    const [url, options] = siteverify.mock.calls[0].arguments;
    assert.equal(url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
    assert.equal(options.method, 'POST');
    assert.deepEqual(Object.fromEntries(options.body), { secret: 'secret', response: 'token' });
    for (result of [
        { ...valid, hostname: 'other.example' },
        { ...valid, action: 'register' },
        { success: false, 'error-codes': ['timeout-or-duplicate'] }
    ]) assert.equal(await verify('token'), 403);
    result = { success: false, 'error-codes': ['invalid-input-secret'] };
    assert.equal(await verify('token'), 503);
    siteverify.mock.mockImplementation(async () => { throw new Error('offline'); });
    assert.equal(await verify('token'), 503);
    siteverify.mock.resetCalls();
    for (const key of ['', '1x0000000000000000000000000000000AA']) {
        process.env.TURNSTILE_SECRET_KEY = key;
        assert.equal(await verify('token'), 503);
    }
    assert.equal(siteverify.mock.callCount(), 0);
});

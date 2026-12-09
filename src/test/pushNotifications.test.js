const assert = require('node:assert/strict');
const { createECDH, randomBytes, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const test = require('node:test');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const pushRoutes = require('../routes/pushRoutes');
const errorMiddleware = require('../middleware/errorMiddleware');
const Conversation = require('../models/Conversation');
const Message = require('../models/Message');
const PushSubscription = require('../models/PushSubscription');
const sendPush = require('../services/sendPush');
const { maxAgeMs } = require('../services/pushQueue');

test('push subscription lifecycle and delivery', { timeout: 15000 }, async (t) => {
    await mongoose.connect(process.env.APPCHAT_TEST_MONGO_URL || 'mongodb://127.0.0.1:27017', {
        dbName: `appchat_push_test_${randomUUID().replaceAll('-', '')}`,
        serverSelectionTimeoutMS: 3000
    });
    const app = express();
    app.use(express.json());
    app.use('/api/push', pushRoutes);
    app.use(errorMiddleware);
    const server = app.listen(0, '127.0.0.1');
    t.after(async () => {
        await new Promise((resolve) => server.close(resolve));
        await mongoose.connection.dropDatabase();
        await mongoose.disconnect();
    });
    await once(server, 'listening');
    await PushSubscription.createIndexes();
    process.env.JWT_SECRET = randomUUID();
    process.env.REDIS_URL = 'redis://127.0.0.1:6379';
    process.env.PUSH_VAPID_PUBLIC_KEY = 'example-key';

    const sender = new mongoose.Types.ObjectId();
    const recipient = new mongoose.Types.ObjectId();
    const otherUser = new mongoose.Types.ObjectId();
    const subscription = {
        endpoint: 'https://fcm.googleapis.com/fcm/send/test-subscription',
        keys: {
            auth: randomBytes(16).toString('base64url'),
            p256dh: createECDH('prime256v1').generateKeys().toString('base64url')
        }
    };
    const request = async (method, path, user, data) => {
        const headers = { 'Content-Type': 'application/json' };
        if (user) headers.Authorization = `Bearer ${jwt.sign({ userId: user }, process.env.JWT_SECRET)}`;
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/push${path}`, {
            method, headers, body: data && JSON.stringify(data)
        });
        return { status: response.status, data: response.status === 204 ? undefined : await response.json() };
    };

    await t.test('authenticates subscriptions and validates delivery endpoints', async () => {
        assert.equal((await request('GET', '/config')).status, 401);
        assert.deepEqual(await request('GET', '/config', recipient), {
            status: 200, data: { publicKey: 'example-key' }
        });
        for (const endpoint of [
            'http://fcm.googleapis.com/path', 'https://fcm.googleapis.com.evil.example/path',
            'https://fcm.googleapis.com:444/path', 'https://10.0.0.4/internal'
        ]) {
            assert.equal(
                (await request('POST', '/subscriptions', recipient, { ...subscription, endpoint })).status, 400
            );
        }
    });

    const register = () => request('POST', '/subscriptions', recipient, subscription);
    await t.test('keeps one registration per endpoint and enforces ownership', async () => {
        const [first, second] = await Promise.all([register(), register()]);
        assert.equal(first.status, 200);
        assert.deepEqual(first, second);
        const { id } = first.data;
        const path = `/subscriptions/${id}`;
        assert.equal((await request('POST', '/subscriptions', otherUser, subscription)).status, 409);
        assert.equal((await request('DELETE', path, otherUser)).status, 204);
        assert.deepEqual((await request('GET', path, otherUser)).data, { enabled: false });
        assert.deepEqual((await request('GET', path, recipient)).data, { enabled: true });
    });

    const { data: { id: subscriptionId } } = await register();
    const { id: conversation } = await Conversation.create({ participants: [sender, recipient] });
    const { id: messageId } = await Message.create({ sender, conversation, content: 'Private message' });
    const job = { data: { messageId, subscriptionId }, timestamp: Date.now() };

    await t.test('sends only IDs and skips expired, read, or inaccessible messages', async (t) => {
        const push = t.mock.fn(async () => {});
        await sendPush(job, push);
        assert.equal(push.mock.callCount(), 1);
        const [target, payload, options] = push.mock.calls[0].arguments;
        assert.deepEqual(target, subscription);
        assert.deepEqual(JSON.parse(payload), { conversationId: conversation, messageId });
        assert.equal(options.topic, messageId);
        assert.ok(options.TTL > 0 && options.TTL <= 900);
        await sendPush({ ...job, timestamp: Date.now() - maxAgeMs }, push);
        await Message.updateOne({ _id: messageId }, { $addToSet: { readBy: recipient } });
        await sendPush(job, push);
        await Message.updateOne({ _id: messageId }, { $pull: { readBy: recipient } });
        await Conversation.updateOne({ _id: conversation }, { $pull: { participants: recipient } });
        await sendPush(job, push);
        assert.equal(push.mock.callCount(), 1);
        await Conversation.updateOne({ _id: conversation }, { $addToSet: { participants: recipient } });
    });

    await t.test('retries temporary errors and deletes expired subscriptions', async (t) => {
        let statusCode = 503;
        const push = t.mock.fn(async () => {
            throw Object.assign(new Error('provider response'), { statusCode });
        });
        await assert.rejects(sendPush(job, push), { name: 'Error', message: 'Web Push HTTP 503' });
        statusCode = 403;
        await assert.rejects(sendPush(job, push), { name: 'UnrecoverableError' });
        statusCode = 410;
        await sendPush(job, push);
        assert.equal(await PushSubscription.exists({ _id: subscriptionId }), null);
        await sendPush(job, push);
        assert.equal(push.mock.callCount(), 3);
    });

    await t.test('removes the owner’s subscription on request', async () => {
        const { data: { id } } = await register();
        const path = `/subscriptions/${id}`;
        assert.equal((await request('DELETE', path, recipient)).status, 204);
        assert.deepEqual((await request('GET', path, recipient)).data, { enabled: false });
    });
});

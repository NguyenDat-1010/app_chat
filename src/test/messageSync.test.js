const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const http = require('node:http');
const test = require('node:test');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { io: connectSocket } = require('socket.io-client');
const cloudinary = require('../config/cloudinary');
const Message = require('../models/Message');
const User = require('../models/User');
const Conversation = require('../models/Conversation');
const messageRoutes = require('../routes/messageRoutes');
const errorMiddleware = require('../middleware/errorMiddleware');
const initSocket = require('../socket/initSocket');
const { backfillMessageSearch } = require('../services/messageService');
const { getMyConversation } = require('../services/conversationService');

test('message retries, reconnect pagination and conversation search', { timeout: 20000 }, async (t) => {
    const dbName = `appchat_sync_test_${randomUUID().replaceAll('-', '')}`;
    await mongoose.connect(process.env.APPCHAT_TEST_MONGO_URL || 'mongodb://127.0.0.1:27017', {
        dbName,
        serverSelectionTimeoutMS: 3000
    });
    let closeServer;
    t.after(async () => {
        await closeServer?.();
        await mongoose.connection.dropDatabase();
        await mongoose.disconnect();
    });
    await Message.createIndexes();

    const app = express();
    app.use(express.json());
    app.use('/api/message', messageRoutes);
    app.use(errorMiddleware);
    const server = http.createServer(app);
    const io = initSocket(server);
    app.set('io', io);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');

    process.env.JWT_SECRET = randomUUID();
    const sender = new mongoose.Types.ObjectId();
    const recipient = new mongoose.Types.ObjectId();
    const outsider = new mongoose.Types.ObjectId();
    const { _id: conversationId } = await Conversation.create({ participants: [sender, recipient] });
    const tokenFor = (userId) => jwt.sign({ userId }, process.env.JWT_SECRET);
    const origin = `http://127.0.0.1:${server.address().port}`;
    const client = connectSocket(origin, { autoConnect: false, auth: { token: tokenFor(recipient) } });
    closeServer = async () => {
        client.disconnect();
        await io.close();
    };

    const connect = async () => {
        const ready = once(client, 'chat:ready');
        client.connect();
        await ready;
    };
    const request = async (method, path, body, userId = sender) => {
        const headers = { Authorization: `Bearer ${tokenFor(userId)}` };
        if (body && !(body instanceof FormData)) {
            headers['Content-Type'] = 'application/json';
            body = JSON.stringify(body);
        }
        const response = await fetch(`${origin}/api/message${path}`, { method, headers, body });
        return { status: response.status, ...(await response.json()) };
    };

    await t.test('concurrent uploads return the winner and clean up only the losing upload', async () => {
        const uploads = [];
        const deleted = [];
        t.mock.method(cloudinary.uploader, 'upload_stream', (_options, callback) => ({
            end() {
                const id = `upload-${uploads.length + 1}`;
                uploads.push(() => callback(null, { secure_url: `https://example.invalid/${id}`, public_id: id, resource_type: 'raw' }));
                if (uploads.length === 2) uploads.forEach((finish) => finish());
            }
        }));
        t.mock.method(cloudinary.uploader, 'destroy', async (id) => { deleted.push(id); });

        await connect();
        const emitted = [];
        client.on('message:new', (message) => emitted.push(message));
        const firstEvent = once(client, 'message:new');
        const clientMessageId = randomUUID();
        const send = () => {
            const form = new FormData();
            form.append('conversationId', conversationId.toString());
            form.append('clientMessageId', clientMessageId);
            form.append('files', new Blob(['plain text for test'], { type: 'text/plain' }), 'test.txt');
            return request('POST', '/', form);
        };
        const [first, second] = await Promise.all([send(), send()]);
        await firstEvent;
        const replay = await send();
        assert.deepEqual([first.status, second.status, replay.status], [200, 200, 200]);
        assert.equal(first.data._id, second.data._id);
        assert.equal(first.data._id, replay.data._id);
        assert.equal(uploads.length, 2);
        assert.equal(deleted.length, 1);
        assert.notEqual(deleted[0], first.data.attachments[0].publicId);
        assert.equal(await Message.countDocuments({ conversation: conversationId, clientMessageId }), 1);
        assert.equal((await request('POST', '/', { conversationId, clientMessageId }, outsider)).status, 403);
        assert.equal((await request('POST', '/', { conversationId, content: 'Bad key', clientMessageId: 'bad' })).status, 400);
        // A later acknowledged socket event flushes all earlier packets on this connection.
        await client.emitWithAck('user:online');
        assert.deepEqual(emitted.map((message) => message._id), [first.data._id]);
    });

    await t.test('catch-up pages include tied timestamps and enforce membership', async () => {
        client.disconnect();
        const timestamp = new Date(0);
        const tied = await Message.insertMany(Array.from({ length: 5 }, (_, index) => ({
            sender, conversation: conversationId, content: `Tie ${index}`, createdAt: timestamp
        })));
        const legacy = await request('POST', '/', { conversationId, content: 'Legacy client' });
        assert.equal(legacy.status, 200);
        await connect();

        const path = `/${conversationId}`;
        let cursor = 'start';
        const recovered = [];
        let hasMore;
        do {
            const page = await request('GET', `${path}?limit=2&after=${encodeURIComponent(cursor)}`, undefined, recipient);
            assert.equal(page.status, 200);
            recovered.push(...page.data.map((message) => message._id));
            ({ nextCursor: cursor, hasMore } = page.pagination);
        } while (hasMore);
        assert.equal(recovered.length, 7);
        assert.equal(new Set(recovered).size, 7);
        assert.deepEqual(recovered.slice(0, 5), tied.map((message) => message._id.toString()));

        const latest = await request('GET', `${path}?limit=3`);
        const older = await request('GET', `${path}?limit=4&before=${encodeURIComponent(latest.pagination.nextBeforeCursor)}`);
        assert.deepEqual([...older.data, ...latest.data].map((message) => message._id), recovered);
        assert.equal((await request('GET', `${path}?after=start`, undefined, outsider)).status, 403);
        assert.equal((await request('GET', `${path}?after=invalid`)).status, 400);
        assert.equal((await request('GET', `${path}?after=start&before=2026-01-01`)).status, 400);
    });

    await t.test('search finds old and new text by literal Vietnamese phrases and opens the matching context', async () => {
        const author = await User.create({ username: 'Search author', email: 'search@example.invalid', password: 'fixture' });
        const participants = [sender, author._id];
        const group = await Conversation.create({ participants, isGroup: true, name: 'Search group', admin: sender });
        const other = await Conversation.create({ participants });
        const timestamp = new Date('2025-01-02T00:00:00.000Z');
        const legacy = Array.from({ length: 45 }, (_, index) => ({
            _id: new mongoose.Types.ObjectId(),
            conversation: group._id,
            sender: author._id,
            content: `Điện thoại ${index}`,
            readBy: [author._id],
            createdAt: timestamp,
            updatedAt: timestamp
        }));
        await Message.collection.insertMany(legacy);
        await Message.create({ conversation: other._id, sender: author._id, content: 'Điện thoại ở hội thoại khác' });
        await Message.create({
            conversation: group._id,
            sender: author._id,
            type: 'file',
            attachments: [{
                url: 'https://example.invalid/upload', publicId: 'fixture', name: 'Điện thoại.txt',
                resourceType: 'raw', mimeType: 'text/plain', size: 1
            }]
        });
        await backfillMessageSearch();
        await backfillMessageSearch();
        const stored = await Message.findById(legacy[0]._id).select('+searchContent');
        assert.equal(stored.searchContent, 'dien thoai 0');
        assert.equal(stored.updatedAt.toISOString(), timestamp.toISOString());

        const sent = await request('POST', '/', { conversationId: group._id, content: 'Điện thoại mới .+' });
        assert.equal(sent.status, 200);
        assert.equal('searchContent' in sent.data, false);
        const previews = await getMyConversation({ userId: sender });
        assert.equal('searchContent' in previews.find((item) => item._id.equals(group._id)).lastMessage, false);
        const path = `/${group._id}`;
        const find = (q, extra = '') => request('GET', `${path}/search?q=${encodeURIComponent(q)}${extra}`);
        const first = await find('dien thoai');
        assert.equal(first.status, 200);
        assert.equal(first.data.length, 20);
        assert.equal(first.data[0]._id, sent.data._id);
        assert.equal(first.data[1].sender.username, author.username);
        const recovered = [...first.data];
        let pagination = first.pagination;
        while (pagination.hasMore) {
            const page = await find('ĐIỆN THOẠI', `&before=${encodeURIComponent(pagination.nextCursor)}`);
            assert.equal(page.status, 200);
            recovered.push(...page.data);
            pagination = page.pagination;
        }
        assert.deepEqual(recovered.map(({ _id }) => _id), [sent.data._id, ...legacy.map(({ _id }) => _id.toString()).reverse()]);
        assert.deepEqual((await find('.+')).data.map(({ _id }) => _id), [sent.data._id]);
        assert.deepEqual((await find('zqv')).data, []);
        assert.equal((await find('a')).status, 400);
        assert.equal((await find('dien thoai', '&before=invalid')).status, 400);
        assert.equal((await request('GET', `${path}/search?q=dien`, undefined, outsider)).status, 403);

        const anchor = legacy[22]._id.toString();
        const context = await request('GET', `${path}/context/${anchor}`);
        assert.equal(context.status, 200);
        assert.equal(context.anchorId, anchor);
        assert.deepEqual(context.data.map(({ _id }) => _id), legacy.slice(2, 43).map(({ _id }) => _id.toString()));
        assert.equal('searchContent' in context.data[20], false);
        assert.equal((await request('GET', `/${other._id}/context/${anchor}`)).status, 404);
        assert.equal((await request('GET', `${path}/context/${anchor}`, undefined, outsider)).status, 403);
    });
});

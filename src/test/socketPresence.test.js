const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { createServer } = require('node:http');
const test = require('node:test');
const jwt = require('jsonwebtoken');
const { io: connectSocket } = require('socket.io-client');
const Conversation = require('../models/Conversation');
const User = require('../models/User');
const initSocket = require('../socket/initSocket');
const { onlineUsers } = require('../socket/onlineUsers');

test('typing stays in the room and excludes every tab of the sender', { timeout: 5000 }, async (t) => {
    process.env.JWT_SECRET = randomUUID();
    const conversationId = 'a'.repeat(24);
    t.mock.method(Conversation, 'find', ({ participants }) => Object.assign(Promise.resolve([]), {
        select: async () => participants === 'outside' ? [] : [{ _id: conversationId }]
    }));
    t.mock.method(User, 'findByIdAndUpdate', async () => {});
    const server = createServer();
    const io = initSocket(server);
    const clients = [];
    t.after(async () => {
        clients.forEach((client) => client.disconnect());
        await io.close();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    for (const userId of ['sender', 'sender', 'outside', 'reader']) {
        const client = connectSocket(`http://127.0.0.1:${server.address().port}`, {
            reconnection: false, auth: { token: jwt.sign({ userId }, process.env.JWT_SECRET) }
        });
        clients.push(client);
        await once(client, 'chat:ready');
    }
    const [sender, tab, outside, reader] = clients;
    const received = [];
    for (const client of clients) {
        client.on('message:typing', (data) => received.push([client.id, data]));
    }
    outside.emit('message:typing', { conversationId, isTyping: true });
    await outside.emitWithAck('user:online');
    sender.emit('message:typing', { conversationId, isTyping: 'yes' });
    for (const isTyping of [true, false]) {
        const next = once(reader, 'message:typing');
        sender.emit('message:typing', { conversationId, isTyping, socketId: tab.id, userId: 'reader' });
        await next;
    }
    await Promise.all(clients.map((client) => client.emitWithAck('user:online')));
    assert.deepEqual(received, [true, false].map((isTyping) => [
        reader.id, { conversationId, isTyping, socketId: sender.id, userId: 'sender' }
    ]));
});

test('closing the last socket clears presence while the online update is pending', { timeout: 5000 }, async (t) => {
    process.env.JWT_SECRET = randomUUID();
    const userId = 'a'.repeat(24);
    const updates = [];
    let finishOnlineUpdate;
    const onlineUpdate = new Promise((resolve) => { finishOnlineUpdate = resolve; });
    t.mock.method(Conversation, 'find', () => Object.assign(Promise.resolve([]), {
        select: async () => []
    }));
    t.mock.method(User, 'findByIdAndUpdate', async (_id, update) => {
        updates.push(update.status);
        if (update.status === 'online') await onlineUpdate;
    });

    const server = createServer();
    const io = initSocket(server);
    const clients = [];
    t.after(async () => {
        finishOnlineUpdate();
        clients.forEach((client) => client.disconnect());
        await io.close();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');

    const openTab = async () => {
        const client = connectSocket(`http://127.0.0.1:${server.address().port}`, {
            autoConnect: false,
            reconnection: false,
            auth: { token: jwt.sign({ userId }, process.env.JWT_SECRET) }
        });
        clients.push(client);
        const ready = once(client, 'chat:ready');
        client.connect();
        await ready;
        return client;
    };
    const closeTab = async (client) => {
        const disconnected = once(io.sockets.sockets.get(client.id), 'disconnect');
        client.disconnect();
        await disconnected;
    };

    const firstTab = await openTab();
    const secondTab = await openTab();
    await closeTab(secondTab);
    assert.equal(onlineUsers.get(userId)?.size, 1);
    await closeTab(firstTab);
    assert.equal(onlineUsers.has(userId), false);
    assert.deepEqual(updates, ['online', 'offline']);
});

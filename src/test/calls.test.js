const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { createServer } = require('node:http');
const test = require('node:test');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { io: connect } = require('socket.io-client');
const initSocket = require('../socket/initSocket');
const Conversation = require('../models/Conversation');
const Message = require('../models/Message');
const User = require('../models/User');

test('private calls bind signaling to the accepting tab and persist one result', { timeout: 15000 }, async t => {
    const dbName = 'appchat_call_test_' + randomUUID().replaceAll('-', '');
    await mongoose.connect(process.env.APPCHAT_TEST_MONGO_URL || 'mongodb://127.0.0.1:27017', {
        dbName, serverSelectionTimeoutMS: 3000
    });
    process.env.JWT_SECRET = randomUUID();
    const server = createServer();
    const io = initSocket(server);
    const clients = [];
    t.after(async () => {
        clients.forEach(client => client.disconnect());
        await io.close();
        await mongoose.connection.dropDatabase();
        await mongoose.disconnect();
    });
    await Message.createIndexes();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const open = async userId => {
        const client = connect('http://127.0.0.1:' + server.address().port, {
            auth: { token: jwt.sign({ userId }, process.env.JWT_SECRET) }, reconnection: false
        });
        clients.push(client);
        await once(client, 'chat:ready');
        return client;
    };
    const [alice, bob, carol, dan] = await User.create(['alice', 'bob', 'carol', 'dan'].map(username => ({
        username, email: username + '@example.org', authProvider: 'google'
    })));
    const room = async (participants, isGroup = false) =>
        (await Conversation.create({ participants, isGroup })).id;
    const conversationId = await room([alice, bob]);
    const other = await room([carol, bob]);
    const group = await room([dan, bob], true);
    const a = await open(alice.id);
    const b = await open(bob.id);
    const tab = await open(bob.id);
    const c = await open(carol.id);
    const d = await open(dan.id);
    const invite = (client, id) => client.emitWithAck('call:invite', { conversationId: id, mode: 'video' });
    assert.equal((await invite(c, conversationId)).error, 'invalid');
    assert.equal((await invite(d, group)).error, 'invalid');
    const arrivals = Promise.all([once(b, 'call:incoming'), once(tab, 'call:incoming')]);
    const { callId } = await invite(a, conversationId);
    for (const [data] of await arrivals) assert.equal(data.callId, callId);
    assert.equal((await invite(c, other)).error, 'busy');
    const accepted = once(a, 'call:accept');
    const { token } = await b.emitWithAck('call:accept', { callId });
    await accepted;
    assert.equal((await tab.emitWithAck('call:accept', { callId })).error, 'taken');
    assert.equal(await tab.emitWithAck('call:resume', { callId, token: 'wrong' }), false);
    const leaks = [];
    tab.on('call:offer', data => leaks.push(data));
    c.emit('call:end', { callId });
    tab.emit('call:answer', { callId, sdp: 'fake' });
    const offer = once(b, 'call:offer');
    a.emit('call:offer', { callId, sdp: 'offer' });
    assert.equal((await offer)[0].sdp, 'offer');
    const answer = once(a, 'call:answer');
    b.emit('call:answer', { callId, sdp: 'answer' });
    assert.equal((await answer)[0].sdp, 'answer');
    const connected = once(a, 'call:connected');
    a.emit('call:connected', { callId });
    b.emit('call:connected', { callId });
    await connected;
    b.disconnect();
    const resumed = await open(bob.id);
    assert.equal(await resumed.emitWithAck('call:resume', { callId, token }), true);
    const history = once(a, 'message:new');
    resumed.emit('call:end', { callId });
    a.emit('call:end', { callId });
    const [message] = await history;
    assert.equal(message.call.status, 'completed');
    assert.equal(message.call.mode, 'video');
    assert.equal(message.call.callId, callId);
    assert.equal(await Message.countDocuments({ 'call.callId': callId }), 1);
    assert.deepEqual(leaks, []);

    const rejected = once(a, 'message:new');
    const incoming = once(a, 'call:incoming');
    await invite(resumed, conversationId);
    a.emit('call:reject', { callId: (await incoming)[0].callId });
    assert.equal((await rejected)[0].call.status, 'rejected');
});

test('unanswered, cancelled and offline calls release both users', async t => {
    const messages = require('../services/messageService');
    const outcomes = [];
    t.mock.method(messages, 'saveCall', async (_io, _call, status) => outcomes.push(status));
    t.mock.method(Conversation, 'findOne', () => ({
        populate: async () => ({ participants: [{ _id: 'a' }, { _id: 'b' }] })
    }));
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const rooms = new Map([['user:b', new Set(['tab'])]]);
    const io = { sockets: { adapter: { rooms } }, to: () => io, emit() {} };
    const handlers = {};
    require('../socket/calls')(io)({
        user: { userId: 'a' }, id: 'caller', connected: true,
        rooms: new Set(['conversation:room']), on: (event, fn) => { handlers[event] = fn; }
    });
    const invite = () => new Promise(resolve => handlers['call:invite']({
        conversationId: 'room', mode: 'audio'
    }, resolve));
    const first = await invite();
    assert.ok(first.callId);
    assert.equal((await invite()).error, 'rate');
    t.mock.timers.tick(30000);
    const second = await invite();
    handlers['call:end']({ callId: second.callId });
    t.mock.timers.tick(3000);
    rooms.clear();
    assert.equal((await invite()).error, 'offline');
    assert.deepEqual(outcomes, ['missed', 'cancelled', 'missed']);
});

const { randomUUID } = require('node:crypto');
const Conversation = require('../models/Conversation');
const messages = require('../services/messageService');

module.exports = function calls(io) {
    const active = new Map();
    const cooldown = new Set();
    const room = id => 'user:' + id;
    const endpoint = socket => ({ socketId: socket.id, token: randomUUID() });

    function finish(call, reason) {
        if (active.get(call.caller) !== call) return;
        const { caller, receiver, callId, started } = call;
        clearTimeout(call.timeout);
        for (const id of [caller, receiver]) {
            active.delete(id);
            clearTimeout(call[id]?.grace);
        }
        const status = started ? 'completed' : reason === 'offline' ? 'missed' : reason;
        const duration = started ? Math.floor((Date.now() - started) / 1000) : 0;
        io.to(room(caller)).to(room(receiver)).emit('call:end', { callId, reason: started ? 'completed' : reason });
        messages.saveCall(io, call, status, duration).catch(error => {
            console.error('Could not save call:', callId, error.message);
        });
    }

    return socket => {
        const id = socket.user.userId;
        const current = data => {
            const call = active.get(id);
            return call && data?.callId === call.callId ? call : null;
        };
        const peer = call => call[id === call.caller ? call.receiver : call.caller];

        socket.on('call:invite', async (data, ack) => {
            if (typeof ack !== 'function') return;
            const { conversationId, mode } = data ?? {};
            if (typeof conversationId !== 'string' || !socket.rooms.has('conversation:' + conversationId)
                || !['audio', 'video'].includes(mode)) return ack({ error: 'invalid' });
            if (cooldown.has(id)) return ack({ error: 'rate' });
            cooldown.add(id);
            setTimeout(() => cooldown.delete(id), 3000).unref();
            try {
                const conversation = await Conversation.findOne({
                    _id: conversationId, participants: id, isGroup: false
                }).populate('participants', 'username avatar');
                if (!socket.connected) return;
                const members = conversation?.participants ?? [];
                const caller = members.find(p => String(p._id) === id);
                const other = members.find(p => String(p._id) !== id);
                if (members.length !== 2 || !caller || !other) return ack({ error: 'invalid' });
                const receiver = String(other._id);
                if (active.has(id) || active.has(receiver)) {
                    socket.emit('call:busy', { conversationId });
                    return ack({ error: 'busy' });
                }
                const callId = randomUUID();
                const call = { callId, conversationId, mode, caller: id, receiver, [id]: endpoint(socket) };
                active.set(id, call);
                active.set(receiver, call);
                if (!io.sockets.adapter.rooms.get(room(receiver))?.size) {
                    ack({ error: 'offline' });
                    return finish(call, 'offline');
                }
                ack({ callId, token: call[id].token });
                io.to(room(receiver)).emit('call:incoming', {
                    callId, conversationId, mode, name: caller.username, avatar: caller.avatar
                });
                call.timeout = setTimeout(() => finish(call, 'missed'), 30000);
            } catch (error) {
                console.error('Call invite failed:', error.message);
                ack({ error: 'failed' });
            }
        });

        socket.on('call:accept', (data, ack) => {
            if (typeof ack !== 'function') return;
            const call = current(data);
            if (!call || id !== call.receiver || call[id]) return ack({ error: 'taken' });
            call[id] = endpoint(socket);
            clearTimeout(call.timeout);
            call.timeout = setTimeout(() => finish(call, 'failed'), 20000);
            const { callId } = call;
            ack({ token: call[id].token });
            socket.to(room(id)).emit('call:end', { callId, reason: 'taken' });
            io.to(peer(call).socketId).emit('call:accept', { callId });
        });

        socket.on('call:reject', data => {
            const call = current(data);
            if (call && id === call.receiver && !call[id]) finish(call, data.failed ? 'failed' : 'rejected');
        });

        socket.on('call:end', data => {
            const call = current(data);
            if (!call || call[id]?.socketId !== socket.id) return;
            finish(call, data.failed || call[call.receiver] ? 'failed' : 'cancelled');
        });

        for (const type of ['offer', 'answer', 'ice', 'connected']) {
            socket.on('call:' + type, data => {
                const call = current(data);
                if (!call || call[id]?.socketId !== socket.id || !peer(call)) return;
                const { callId, sdp, candidate } = data;
                if (type === 'connected') {
                    if (!call.answered || call.started) return;
                    call[id].connected = true;
                    if (peer(call).connected) {
                        clearTimeout(call.timeout);
                        call.started = Date.now();
                        io.to(call[id].socketId).to(peer(call).socketId).emit('call:connected', { callId });
                    }
                } else if (type === 'ice') {
                    if (typeof candidate?.candidate !== 'string' || JSON.stringify(candidate).length > 4096) return;
                    io.to(peer(call).socketId).emit('call:ice', { callId, candidate });
                } else {
                    if (typeof sdp !== 'string' || !sdp.length || sdp.length > 65536) return;
                    if (type === 'offer') {
                        if (id !== call.caller || call.offered) return;
                        call.offered = true;
                    } else {
                        if (id !== call.receiver || !call.offered || call.answered) return;
                        call.answered = true;
                    }
                    io.to(peer(call).socketId).emit('call:' + type, { callId, sdp });
                }
            });
        }

        socket.on('disconnect', () => {
            const call = active.get(id);
            if (call?.[id]?.socketId !== socket.id) return;
            call[id].grace = setTimeout(() => finish(call, 'failed'), 10000);
        });

        socket.on('call:resume', (data, ack) => {
            if (typeof ack !== 'function') return;
            const call = current(data);
            if (!call || !call[id] || data.token !== call[id].token) return ack(false);
            clearTimeout(call[id].grace);
            call[id].socketId = socket.id;
            ack(true);
        });
    };
};

const { Server } = require('socket.io');
const authSocket = require('./authSocket.js');
const dotenv = require('dotenv');
dotenv.config();

const Conversation = require('../models/Conversation.js');
const User = require('../models/User.js');

const { onlineUsers, broadcastStatus } = require('./onlineUsers.js');



/**
 * Initialize Socket.io server with authentication middleware.
 * @param {http.Server} httpServer - The HTTP server instance to attach Socket.io.
 * @returns {Server} The configured Socket.io instance.
 */


function initSocket(httpServer) {
  const io = new Server(httpServer, {
    cors: {
      origin: process.env.CLIENT_URL || 'http://localhost:5173',
      credentials: true
    }
  });

  //kiem tra xác thực
  io.use(authSocket);
  const registerCalls = require('./calls')(io);

  io.on('connection', async (socket) => {
    const userId = socket.user?.userId;
    socket.on('user:online', (ack) => {
      if (typeof ack === 'function') ack([...onlineUsers.keys()]);
    });

    socket.on('disconnect', async (reason) => {
      console.log('Socket disconnected:', socket.id, reason);
      const userSockets = onlineUsers.get(userId);
      if (!userSockets?.delete(socket.id) || userSockets.size > 0) return;

      onlineUsers.delete(userId);
      console.log('User Offline:', userId);
      const lastSeen = new Date();
      try {
        await User.findByIdAndUpdate(userId, { status: 'offline', lastSeen });
        await broadcastStatus(io, userId, 'offline', lastSeen);
      } catch (err) {
        console.log('Disconnection error:', err);
      }
    });

    try {
      console.log('Socket connected:', socket.id, 'user:', userId);
      //join vào hộp thư riêng
      socket.join(`user:${userId}`);

      //join vào tất cả conversation cua minh
      const conversations = await Conversation.find({
        participants: userId
      }).select('_id');
      if (!socket.connected) return;
      await socket.join(conversations.map((conversation) => `conversation:${conversation._id}`));
    } catch (error) {
      console.error('Could not join chat rooms:', error);
      socket.disconnect();
      return;
    }

    if (!socket.connected) return;
    socket.on('message:typing', (data) => {
      const { conversationId, isTyping } = data ?? {};
      if (typeof conversationId !== 'string' || typeof isTyping !== 'boolean') return;
      const room = `conversation:${conversationId}`;
      if (!socket.rooms.has(room)) return;
      socket.to(room).except(`user:${userId}`).volatile.emit('message:typing', {
        conversationId, isTyping, socketId: socket.id, userId
      });
    });
    registerCalls(socket);
    socket.emit('chat:ready');
    try {
      //neu user chua co trong danh sach online thi Luu vao danh sach online
      if (!onlineUsers.has(userId)) {
        onlineUsers.set(userId, new Set());
      }
      //neu da ton tai trong danh sach online
      onlineUsers.get(userId).add(socket.id);
      if (onlineUsers.get(userId).size === 1) {
        //cap nhat status
        await User.findByIdAndUpdate(userId, { status: 'online' });
        await broadcastStatus(io, userId, 'online', null);
      }
    } catch (err) {
      console.log('Connection error:', err);
    }
  });

  return io;
}

// Export the function directly for simple require usage
module.exports = initSocket;

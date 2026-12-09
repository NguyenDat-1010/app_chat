const { Queue } = require('bullmq');
const IORedis = require('ioredis');
const PushSubscription = require('../models/PushSubscription');
const { onlineUsers } = require('../socket/onlineUsers');

const queueName = 'web-push';
const maxAgeMs = 15 * 60 * 1000;
let queue;
let connection;

const startPushQueue = () => {
    if (!process.env.REDIS_URL || !process.env.PUSH_VAPID_PUBLIC_KEY || connection) return;
    connection = new IORedis(process.env.REDIS_URL, {
        enableOfflineQueue: false,
        maxRetriesPerRequest: 0,
        commandTimeout: 1000
    });
    connection.on('error', (error) => console.error('Web Push Redis producer:', error.code || error.name));
};

const enqueuePush = async (messageId, participants, senderId) => {
    if (!connection) return;

    const recipients = participants.filter((id) => !id.equals(senderId) && !onlineUsers.has(id.toString()));
    if (!recipients.length) return;

    const subscriptions = await PushSubscription.find({ user: { $in: recipients } }).select('_id').lean();
    if (!subscriptions.length) return;

    if (connection.status !== 'ready') throw new Error('Web Push Redis is unavailable');
    if (!queue) {
        queue = new Queue(queueName, { connection });
        queue.on('error', (error) => console.error('Web Push queue:', error.code || error.name));
    }

    await queue.addBulk(subscriptions.map(({ _id }) => ({
        name: 'new-message',
        data: { messageId: messageId.toString(), subscriptionId: _id.toString() },
        opts: {
            jobId: `${messageId}-${_id}`,
            attempts: 4,
            backoff: { type: 'exponential', delay: 1000 },
            removeOnComplete: { age: 3600, count: 10000 },
            removeOnFail: { age: 86400, count: 10000 }
        }
    })));
};

module.exports = { startPushQueue, enqueuePush, queueName, maxAgeMs };

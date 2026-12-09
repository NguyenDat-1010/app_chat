const { UnrecoverableError } = require('bullmq');
const Conversation = require('../models/Conversation');
const Message = require('../models/Message');
const PushSubscription = require('../models/PushSubscription');
const { maxAgeMs } = require('./pushQueue');

const sendPush = async (job, sendNotification) => {
    if (Date.now() - job.timestamp >= maxAgeMs) return;
    const { messageId, subscriptionId } = job.data;
    const subscription = await PushSubscription.findById(subscriptionId).lean();
    if (!subscription) return;

    const { user, endpoint, keys } = subscription;
    const message = await Message.findOne({ _id: messageId, sender: { $ne: user }, readBy: { $ne: user } })
        .select('conversation createdAt').lean();
    if (!message || !await Conversation.exists({ _id: message.conversation, participants: user })) return;

    const ttl = Math.floor((message.createdAt.getTime() + maxAgeMs - Date.now()) / 1000);
    if (ttl <= 0) return;

    try {
        await sendNotification({ endpoint, keys }, JSON.stringify({
            conversationId: message.conversation.toString(),
            messageId
        }), {
            TTL: ttl,
            topic: messageId,
            timeout: 5000
        });
    } catch (error) {
        const status = error.statusCode;
        if (status === 404 || status === 410) {
            await PushSubscription.deleteOne({ _id: subscriptionId, endpoint, 'keys.auth': keys.auth });
            return;
        }
        if (status && status !== 429 && status < 500) {
            throw new UnrecoverableError(`Web Push HTTP ${status}`);
        }
        throw new Error(status ? `Web Push HTTP ${status}` : 'Web Push connection failed');
    }
};

module.exports = sendPush;

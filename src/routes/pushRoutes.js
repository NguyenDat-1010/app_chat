const express = require('express');
const mongoose = require('mongoose');
const authMiddleware = require('../middleware/authMiddleware');
const PushSubscription = require('../models/PushSubscription');
const AppError = require('../utils/appError');

const routes = express.Router();
routes.use(authMiddleware);

const pushHosts = /^(?:fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|(?:[a-z0-9-]+\.)+push\.apple\.com|(?:[a-z0-9-]+\.)+notify\.windows\.com)$/i;
const isKey = (value, size) => typeof value === 'string' &&
    /^[A-Za-z0-9_-]+={0,2}$/.test(value) && value.length <= 90 &&
    Buffer.from(value, 'base64url').length === size;

const validateSubscription = (body) => {
    const { endpoint, keys } = body ?? {};
    const url = typeof endpoint === 'string' && endpoint.length <= 2048 && URL.canParse(endpoint)
        ? new URL(endpoint)
        : null;
    if (!url || url.protocol !== 'https:' || url.port || url.username || url.password || url.hash ||
        !pushHosts.test(url.hostname) || !isKey(keys?.p256dh, 65) || !isKey(keys?.auth, 16)) {
        throw new AppError('Đăng ký thông báo không hợp lệ.', 400);
    }
    return { endpoint: url.href, keys: { p256dh: keys.p256dh, auth: keys.auth } };
};

const getSubscriptionFilter = (req) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) {
        throw new AppError('Mã đăng ký thông báo không hợp lệ.', 400);
    }
    return { _id: req.params.id, user: req.user.userId };
};

routes.get('/config', (_req, res) => {
    const publicKey = process.env.REDIS_URL && process.env.PUSH_VAPID_PUBLIC_KEY;
    res.json({ publicKey: publicKey || null });
});

routes.get('/subscriptions/:id', async (req, res) => {
    const subscription = await PushSubscription.exists(getSubscriptionFilter(req));
    res.json({ enabled: Boolean(subscription) });
});

routes.post('/subscriptions', async (req, res) => {
    if (!process.env.REDIS_URL || !process.env.PUSH_VAPID_PUBLIC_KEY) {
        throw new AppError('Máy chủ chưa bật thông báo.', 503);
    }
    const { endpoint, keys } = validateSubscription(req.body);
    const filter = { endpoint, user: req.user.userId };

    try {
        const subscription = await PushSubscription.findOneAndUpdate(
            filter, { $set: { keys } }, { upsert: true, returnDocument: 'after', projection: '_id' }
        );
        res.json({ id: subscription.id });
    } catch (error) {
        if (error.code !== 11000) throw error;
        const existing = await PushSubscription.exists(filter);
        if (!existing) throw new AppError('Trình duyệt này đã đăng ký với tài khoản khác.', 409);
        res.json({ id: existing._id.toString() });
    }
});

routes.delete('/subscriptions/:id', async (req, res) => {
    await PushSubscription.deleteOne(getSubscriptionFilter(req));
    res.sendStatus(204);
});

module.exports = routes;

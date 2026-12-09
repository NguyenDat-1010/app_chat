require('dotenv').config();

const { Worker } = require('bullmq');
const IORedis = require('ioredis');
const mongoose = require('mongoose');
const webPush = require('web-push');
const connectDB = require('./config/db');
const { queueName } = require('./services/pushQueue');
const sendPush = require('./services/sendPush');

const start = async () => {
    const { REDIS_URL, PUSH_VAPID_SUBJECT, PUSH_VAPID_PUBLIC_KEY, PUSH_VAPID_PRIVATE_KEY } = process.env;
    if (!REDIS_URL || !PUSH_VAPID_SUBJECT || !PUSH_VAPID_PUBLIC_KEY || !PUSH_VAPID_PRIVATE_KEY) {
        throw new Error('Configure REDIS_URL and PUSH_VAPID_SUBJECT/PUBLIC_KEY/PRIVATE_KEY.');
    }
    webPush.setVapidDetails(PUSH_VAPID_SUBJECT, PUSH_VAPID_PUBLIC_KEY, PUSH_VAPID_PRIVATE_KEY);
    await connectDB();

    const connection = new IORedis(REDIS_URL, { maxRetriesPerRequest: null });
    const worker = new Worker(queueName, (job) => sendPush(job, webPush.sendNotification), {
        connection, concurrency: 5
    });
    worker.on('ready', () => console.log('Web Push worker ready'));
    worker.on('error', (error) => console.error('Web Push worker:', error.code || error.name));
    worker.on('failed', (job, error) => console.error('Web Push job failed:', job?.id, job?.attemptsMade, error.name));

    const stop = async () => {
        await worker.close();
        connection.disconnect();
        await mongoose.disconnect();
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
};

start().catch((error) => {
    console.error('Could not start Web Push worker:', error.message);
    process.exitCode = 1;
});

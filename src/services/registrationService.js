const bcrypt = require('bcrypt');
const crypto = require('node:crypto');
const User = require('../models/User');
const PendingRegistration = require('../models/PendingRegistration');
const RegistrationEmailLimit = require('../models/RegistrationEmailLimit');
const AppError = require('../utils/appError');
const { hashToken } = require('../utils/token');
const registrationMail = require('./registrationMail');

const registrationLifetime = 60 * 60 * 1000;
const resendInterval = 60 * 1000;
const maxAttempts = 5;
const maxEmailsPerHour = 5;
const requiresEmailVerification = () => process.env.REQUIRE_EMAIL_VERIFY !== 'false';
const ensureVerificationEnabled = () => {
    if (!requiresEmailVerification()) {
        throw new AppError('Xác minh email đang tắt. Vui lòng đăng ký lại.', 409);
    }
};
const emailPattern = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;

const registrationError = () => new AppError('Mã xác minh không hợp lệ, đã hết hạn hoặc hết lượt thử.', 400);
const sendLimitError = () => new AppError('Chưa thể gửi thêm mã. Vui lòng thử lại sau.', 429);
const accountConflict = () => new AppError('Email hoặc tên hiển thị đã được sử dụng.', 409);

const hashCode = (registrationHash, code) => {
    const secret = process.env.REGISTRATION_OTP_SECRET;
    if (!secret || !/^[a-f0-9]{64}$/i.test(secret)) {
        throw new AppError('Máy chủ chưa cấu hình xác minh đăng ký.', 503);
    }
    return crypto.createHmac('sha256', Buffer.from(secret, 'hex')).update(`${registrationHash}:${code}`).digest('hex');
};

const getRegistrationHash = (registrationId) => {
    if (typeof registrationId !== 'string' || !/^[a-f0-9]{64}$/.test(registrationId)) {
        throw registrationError();
    }
    return hashToken(registrationId);
};

const generateCode = (registrationHash, now, oldHash) => {
    const configuredMinutes = Number(process.env.VERIFY_CODE_TTL_MIN);
    const ttlMinutes = Number.isInteger(configuredMinutes) && configuredMinutes > 0 &&
        configuredMinutes * 60000 <= registrationLifetime ? configuredMinutes : 2;
    let code;
    let codeHash;
    do {
        code = String(crypto.randomInt(1000000)).padStart(6, '0');
        codeHash = hashCode(registrationHash, code);
    } while (codeHash === oldHash);
    return {
        code, ttlMinutes,
        fields: { codeHash, codeExpiresAt: new Date(now.getTime() + ttlMinutes * 60000), sentAt: now, attempts: 0 }
    };
};

const reserveEmail = async (email, now) => {
    // The email key and conditional upsert make the limit shared across API instances.
    const activeWindow = { $gt: ['$windowEndsAt', now] };
    try {
        await RegistrationEmailLimit.updateOne({
            _id: hashToken(email),
            nextSendAt: { $lte: now },
            $or: [{ windowEndsAt: { $lte: now } }, { count: { $lt: maxEmailsPerHour } }]
        }, [{ $set: {
            count: { $cond: [activeWindow, { $add: ['$count', 1] }, 1] },
            windowEndsAt: { $cond: [activeWindow, '$windowEndsAt', new Date(now.getTime() + registrationLifetime)] },
            nextSendAt: new Date(now.getTime() + resendInterval),
            purgeAt: new Date(now.getTime() + registrationLifetime)
        } }], { upsert: true, updatePipeline: true });
    } catch (error) {
        if (error.code === 11000) throw sendLimitError();
        throw error;
    }
};

const start = async ({ username, email, password }) => {
    if (typeof username !== 'string' || !username.trim() || typeof email !== 'string' ||
        typeof password !== 'string' || password.length < 6 || Buffer.byteLength(password) > 72) {
        throw new AppError('Nhập tên, email và mật khẩu hợp lệ (ít nhất 6 ký tự, tối đa 72 byte).', 400);
    }
    username = username.trim();
    email = email.trim().toLowerCase();
    if (email.length > 254 || !emailPattern.test(email)) {
        throw new AppError('Địa chỉ email không hợp lệ.', 400);
    }
    if (await User.exists({ $or: [{ email }, { username }] })) throw accountConflict();

    if (!requiresEmailVerification()) {
        const passwordHash = await bcrypt.hash(password, 10);
        try {
            await User.create({ username, email, password: passwordHash });
        } catch (error) {
            if (error.code === 11000) throw accountConflict();
            throw error;
        }
        return { registered: true };
    }

    const mail = registrationMail.getRegistrationMailer();
    const now = new Date();
    const registrationId = crypto.randomBytes(32).toString('hex');
    const registrationHash = hashToken(registrationId);
    const { code, ttlMinutes, fields } = generateCode(registrationHash, now);
    await reserveEmail(email, now);
    const passwordHash = await bcrypt.hash(password, 10);
    await PendingRegistration.create({
        registrationHash, username, email, passwordHash, ...fields,
        purgeAt: new Date(now.getTime() + registrationLifetime)
    });
    await mail(email, code, ttlMinutes);
    return { registrationId };
};

const resend = async ({ registrationId }) => {
    ensureVerificationEnabled();
    const registrationHash = getRegistrationHash(registrationId);
    const now = new Date();
    const filter = { registrationHash, purgeAt: { $gt: now }, verifiedAt: null };
    const pending = await PendingRegistration.findOne(filter).select('email codeHash sentAt').lean();
    if (!pending) throw registrationError();
    if (now - pending.sentAt < resendInterval) throw sendLimitError();

    const mail = registrationMail.getRegistrationMailer();
    const { code, ttlMinutes, fields } = generateCode(registrationHash, now, pending.codeHash);
    await reserveEmail(pending.email, now);
    const updated = await PendingRegistration.updateOne({ ...filter, codeHash: pending.codeHash }, fields);
    if (!updated.modifiedCount) throw registrationError();

    await mail(pending.email, code, ttlMinutes);
};

const verify = async ({ registrationId, code }) => {
    ensureVerificationEnabled();
    const registrationHash = getRegistrationHash(registrationId);
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) throw registrationError();

    const now = new Date();
    const codeHash = hashCode(registrationHash, code);
    const filter = { registrationHash, purgeAt: { $gt: now }, codeExpiresAt: { $gt: now } };
    let pending = await PendingRegistration.findOneAndUpdate({
        ...filter, verifiedAt: null, attempts: { $lt: maxAttempts }
    }, [{ $set: {
        attempts: { $add: ['$attempts', 1] },
        verifiedAt: { $cond: [{ $eq: ['$codeHash', codeHash] }, now, null] }
    } }], { returnDocument: 'after', updatePipeline: true }).lean();

    // A retry with the same verified challenge can finish account creation after a failed write.
    if (!pending) {
        pending = await PendingRegistration.findOne({ ...filter, verifiedAt: { $ne: null }, codeHash }).lean();
    }
    if (!pending?.verifiedAt) throw registrationError();

    try {
        await User.create({
            _id: pending._id,
            username: pending.username,
            email: pending.email,
            password: pending.passwordHash,
            emailVerifiedAt: pending.verifiedAt
        });
    } catch (error) {
        if (error.code !== 11000) throw error;
        if (!await User.exists({ _id: pending._id })) throw accountConflict();
    }
};

module.exports = { start, resend, verify, requiresEmailVerification };

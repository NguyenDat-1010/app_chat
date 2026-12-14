const mongoose = require('mongoose');

const schema = new mongoose.Schema({
    registrationHash: { type: String, required: true, unique: true },
    username: { type: String, required: true },
    email: { type: String, required: true },
    passwordHash: { type: String, required: true },
    codeHash: { type: String, required: true },
    codeExpiresAt: { type: Date, required: true },
    sentAt: { type: Date, required: true },
    attempts: { type: Number, default: 0 },
    verifiedAt: { type: Date, default: null },
    purgeAt: { type: Date, required: true, expires: 0 }
});

module.exports = mongoose.model('PendingRegistration', schema);

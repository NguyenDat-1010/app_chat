const mongoose = require('mongoose');

const schema = new mongoose.Schema({
    _id: String,
    count: Number,
    nextSendAt: Date,
    windowEndsAt: Date,
    purgeAt: { type: Date, expires: 0 }
});

module.exports = mongoose.model('RegistrationEmailLimit', schema);

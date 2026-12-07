const mongoose = require('mongoose');
const User = require('./User');
const Conversation = require('./Conversation');
const { url } = require('../config/cloudinary');
const normalizeMessageSearch = require('../utils/normalizeMessageSearch');


const attachmentSchema = new mongoose.Schema(
    {
        url: { type: String, required: true },
        publicId: { type: String, required: true },
        resourceType: { type: String, required: true },
        name: { type: String, required: true },
        mimeType: { type: String, required: true },
        size: { type: Number, required: true },
        width: Number,
        height: Number
    },
    {
        _id: false
    }
);

const messageSchema = new mongoose.Schema(
    {
        sender: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true
        },
        conversation: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Conversation',
            required: true
        },
        content: {
            type: String,
            trim: true,
            default: ''
        },
        searchContent: { type: String, select: false },
        readBy: [
            {
                type: mongoose.Schema.Types.ObjectId,
                ref: 'User'

            }
        ],
        type: {
            type: String,
            enum: ['text', 'image', 'file'],
            default: 'text'
        },
        attachments: [attachmentSchema],
        clientMessageId: { type: String }
    },
    {
        timestamps: true,
        toJSON: {
            transform(_document, result) {
                delete result.searchContent;
                return result;
            }
        }
    }
);
messageSchema.pre('validate', function () {
    if (this.isNew || this.isModified('content')) {
        this.searchContent = normalizeMessageSearch(this.content ?? '');
    }
});
messageSchema.index({ conversation: 1, createdAt: -1 });
messageSchema.index({ conversation: 1, createdAt: -1, _id: -1 });
messageSchema.index({ conversation: 1, sender: 1, clientMessageId: 1 }, {
    name: 'unique_client_message',
    unique: true,
    partialFilterExpression: { clientMessageId: { $type: 'string' } }
});

module.exports = mongoose.model('Message', messageSchema);

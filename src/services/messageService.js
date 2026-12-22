const mongoose = require('mongoose');
const Message = require('../models/Message');
const Conversation = require('../models/Conversation');
const AppError = require('../utils/appError');
const { emitnewMessage, emitmessageRead } = require('../socket/emitterSocket');
const { uploadFiles, deleteFiles } = require('./storage');
const { checkFile } = require('../utils/fileValidation');
const normalizeMessageSearch = require('../utils/normalizeMessageSearch');
const { enqueuePush } = require('./pushQueue');

const verifyMember = async (conversationId, userId) => {
    if (!mongoose.Types.ObjectId.isValid(conversationId)) {
        throw new AppError('Conversation ID khong hop le', 400);
    }

    const conversation = await Conversation.findById(conversationId).select('participants');
    if (!conversation) {
        throw new AppError('Conversation khong ton tai', 404);
    }

    const isParticipant = conversation.participants.some(
        (participant) => participant.toString() === userId.toString()
    );
    if (!isParticipant) {
        throw new AppError('Ban khong thuoc conversation nay', 403);
    }

    return conversation;
};

const senderFields = 'username avatar';
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const createMessage = async ({ userId, conversationId, content = '', clientMessageId, files = [], io }) => {
    if (!conversationId || typeof content !== 'string') {
        throw new AppError('thieu conversation hoac noi dung file', 400);
    }
    if (clientMessageId !== undefined &&
        (typeof clientMessageId !== 'string' || !uuidPattern.test(clientMessageId))) {
        throw new AppError('clientMessageId khong hop le', 400);
    }

    const conversation = await verifyMember(conversationId, userId);
    const messageKey = clientMessageId === undefined ? null : {
        conversation: conversationId,
        sender: userId,
        clientMessageId: clientMessageId.toLowerCase()
    };
    if (messageKey) {
        const existing = await Message.findOne(messageKey).populate('sender', senderFields);
        if (existing) return existing;
    }

    const trimmedContent = content.trim();
    if (!trimmedContent && files.length === 0) {
        throw new AppError('thieu conversation hoac noi dung file', 400);
    }

    let attachments = [];
    let message;
    try {
        if (files.length > 0) {
            const items = await Promise.all(
                files.map(async (file) => {
                    const { isImage } = await checkFile(file);
                    return { file, isImage };
                })
            );
            attachments = await uploadFiles(items);
        }

        let type = 'text';
        if (attachments.length > 0) {
            type = attachments.every((a) => a.resourceType === 'image') ? 'image' : 'file';
        }

        message = await Message.create({
            sender: userId,
            conversation: conversationId,
            ...(messageKey && { clientMessageId: messageKey.clientMessageId }),
            content: trimmedContent,
            type,
            attachments,
            readBy: [userId]
        });
    } catch (error) {
        if (attachments.length > 0) {
            await deleteFiles(attachments);
        }
        if (messageKey && error.code === 11000 && error.keyPattern?.clientMessageId === 1) {
            const existing = await Message.findOne(messageKey).populate('sender', senderFields);
            if (existing) return existing;
        }
        throw error;
    }

    await publishMessage(io, message, conversationId);
    enqueuePush(message._id, conversation.participants, userId).catch((error) => {
        console.error('Could not queue Web Push:', message._id.toString(), error.code || error.name);
    });
    return message;
};

async function publishMessage(io, message, conversationId) {
    await Promise.all([
        Conversation.updateOne(
            { _id: conversationId },
            { $max: { updatedAt: message.createdAt } },
            { timestamps: false }
        ).catch((error) => console.error('Could not update conversation timestamp:', error)),
        message.populate('sender', senderFields)
    ]);
    if (io) emitnewMessage(io, message);
}

async function saveCall(io, { conversationId, caller, callId, mode }, status, duration) {
    const kind = mode === 'video' ? 'Cuộc gọi video' : 'Cuộc gọi thoại';
    const time = [Math.floor(duration / 60), duration % 60].map(n => String(n).padStart(2, '0')).join(':');
    const label = { completed: time, missed: 'Nhỡ', rejected: 'Bị từ chối', cancelled: 'Đã hủy', failed: 'Không kết nối được' };
    const message = await Message.create({
        conversation: conversationId, sender: caller, readBy: [caller], type: 'call',
        content: kind + ' · ' + label[status], call: { callId, mode, status, duration }
    });
    await publishMessage(io, message, conversationId);
}

const cursorFor = (message) => message
    ? `${message.createdAt.toISOString()}_${message._id}`
    : null;

const cursorFilter = (value, operator, allowLegacyDate) => {
    if (typeof value !== 'string') throw new AppError('Con tro tin nhan khong hop le', 400);
    const parts = value.split('_');
    const [date, id] = parts;
    const createdAt = new Date(date);
    if (Number.isNaN(createdAt.getTime())) throw new AppError('Con tro tin nhan khong hop le', 400);
    if (allowLegacyDate && parts.length === 1) return { createdAt: { [operator]: createdAt } };
    if (parts.length !== 2 || createdAt.toISOString() !== date || !/^[0-9a-f]{24}$/i.test(id)) {
        throw new AppError('Con tro tin nhan khong hop le', 400);
    }
    return {
        $or: [
            { createdAt: { [operator]: createdAt } },
            { createdAt, _id: { [operator]: new mongoose.Types.ObjectId(id) } }
        ]
    };
};

const backfillMessageSearch = async () => {
    const missingSearchContent = { searchContent: { $exists: false } };
    const batchSize = 500;
    let afterId;

    for (;;) {
        const filter = afterId ? { ...missingSearchContent, _id: { $gt: afterId } } : missingSearchContent;
        const messages = await Message.find(filter).select('_id content').sort({ _id: 1 }).limit(batchSize).lean();
        if (!messages.length) return;

        await Message.bulkWrite(messages.map(({ _id, content }) => ({
            updateOne: {
                filter: { _id, ...missingSearchContent },
                update: { $set: { searchContent: normalizeMessageSearch(content ?? '') } }
            }
        })), { timestamps: false });
        afterId = messages.at(-1)._id;
        if (messages.length < batchSize) return;
    }
};

const searchMessages = async ({ userId, conversationId, q, before, limit }) => {
    await verifyMember(conversationId, userId);
    if (typeof q !== 'string' || q.trim().length > 100) {
        throw new AppError('Từ khóa phải có từ 2 đến 100 ký tự', 400);
    }
    const keyword = normalizeMessageSearch(q);
    if (keyword.length < 2) throw new AppError('Từ khóa phải có từ 2 đến 100 ký tự', 400);

    const pageSize = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
    const literal = keyword.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
    const filter = { conversation: conversationId, searchContent: { $regex: literal } };
    if (before !== undefined) Object.assign(filter, cursorFilter(before, '$lt', false));

    const messages = await Message.find(filter)
        .select('_id content sender createdAt')
        .sort({ createdAt: -1, _id: -1 })
        .limit(pageSize + 1)
        .populate('sender', senderFields);

    const hasMore = messages.length > pageSize;
    if (hasMore) messages.pop();
    return { data: messages, pagination: { hasMore, nextCursor: cursorFor(messages.at(-1)) } };
};

const getMessageContext = async ({ userId, conversationId, messageId }) => {
    await verifyMember(conversationId, userId);
    if (!mongoose.Types.ObjectId.isValid(messageId)) throw new AppError('ID tin nhắn không hợp lệ', 400);

    const anchor = await Message.findOne({ _id: messageId, conversation: conversationId })
        .populate('sender', senderFields);
    if (!anchor) throw new AppError('Không tìm thấy tin nhắn trong hội thoại', 404);

    const cursor = cursorFor(anchor);
    const getNeighbors = (operator, direction) => Message.find({
        conversation: conversationId,
        ...cursorFilter(cursor, operator, false)
    }).sort({ createdAt: direction, _id: direction }).limit(20).populate('sender', senderFields);
    const [older, newer] = await Promise.all([getNeighbors('$lt', -1), getNeighbors('$gt', 1)]);
    return { anchorId: anchor._id, data: [...older.reverse(), anchor, ...newer] };
};

const getMessages = async ({ userId, conversationId, limit, before, after }) => {
    await verifyMember(conversationId, userId);

    const forward = after !== undefined;
    if (forward && before !== undefined) {
        throw new AppError('Chi dung mot trong before va after', 400);
    }
    const parsedLimit = parseInt(limit, 10) || 20;
    const finalLimit = Math.min(Math.max(parsedLimit, 1), 100);

    const query = { conversation: conversationId };
    if (forward && after !== 'start') Object.assign(query, cursorFilter(after, '$gt', false));
    if (before !== undefined) Object.assign(query, cursorFilter(before, '$lt', true));
    const direction = forward ? 1 : -1;

    const messages = await Message.find(query)
        .sort({ createdAt: direction, _id: direction })
        .limit(finalLimit + 1)
        .populate('sender', senderFields);

    const hasMore = messages.length > finalLimit;
    if (hasMore) {
        messages.pop();
    }

    if (forward) {
        return {
            data: messages,
            pagination: { hasMore, nextCursor: cursorFor(messages.at(-1)) }
        };
    }
    messages.reverse();

    return {
        data: messages,
        pagination: {
            hasMore,
            nextCursor: messages[0]?.createdAt ?? null,
            nextBeforeCursor: cursorFor(messages[0])
        }
    };
};


const markAsRead = async ({ userId, conversationId, io }) => {
    await verifyMember(conversationId, userId);

    const result = await Message.updateMany(
        { conversation: conversationId, readBy: { $ne: userId } },
        { $addToSet: { readBy: userId } }
    );

    if (result.modifiedCount > 0 && io) {
        emitmessageRead(io, conversationId, userId);
    }

    return { updated: result.modifiedCount };
};

module.exports = {
    saveCall,
    backfillMessageSearch,
    createMessage,
    getMessages,
    searchMessages,
    getMessageContext,
    markAsRead
};

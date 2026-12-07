const messageService = require('../services/messageService');

const createMessage = async (req, res, next) => {
    try {
        const { conversationId, content, clientMessageId } = req.body ?? {};
        const message = await messageService.createMessage({
            userId: req.user.userId,
            conversationId,
            content,
            clientMessageId,
            files: req.files || [],
            io: req.app.get('io')
        });

        res.status(200).json({
            message: 'Gui tin nhan thanh cong',
            data: message
        });
    } catch (error) {
        next(error);
    }
};

const getMessage = async (req, res, next) => {
    try {
        const { data, pagination } = await messageService.getMessages({
            userId: req.user.userId,
            conversationId: req.params.conversationId,
            limit: req.query.limit,
            before: req.query.before,
            after: req.query.after
        });

        res.status(200).json({
            message: 'Lay message thanh cong',
            data,
            pagination
        });
    } catch (error) {
        next(error);
    }
};

const searchMessages = async (req, res, next) => {
    try {
        const result = await messageService.searchMessages({
            userId: req.user.userId,
            conversationId: req.params.conversationId,
            q: req.query.q,
            before: req.query.before,
            limit: req.query.limit
        });
        res.json(result);
    } catch (error) {
        next(error);
    }
};

const getMessageContext = async (req, res, next) => {
    try {
        const result = await messageService.getMessageContext({
            userId: req.user.userId,
            conversationId: req.params.conversationId,
            messageId: req.params.messageId
        });
        res.json(result);
    } catch (error) {
        next(error);
    }
};

const markasRead = async (req, res, next) => {
    try {
        const result = await messageService.markAsRead({
            userId: req.user.userId,
            conversationId: req.params.conversationId,
            io: req.app.get('io')
        });

        res.json(result);
    } catch (error) {
        next(error);
    }
};

module.exports = {
    createMessage,
    getMessage,
    searchMessages,
    getMessageContext,
    markasRead
};

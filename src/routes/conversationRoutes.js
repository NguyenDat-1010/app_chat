const express = require('express');
const { createConversation, getMyConversation, creatGroup, addmembertoGroup, removememberfromGroup, updateGroup } = require('../controllers/conversationController');
const authMiddleware = require('../middleware/authMiddleware');
const uploadMiddleware = require('../middleware/uploadMiddleware');

const routes = express.Router();

//1-1 chat
routes.post('/create', authMiddleware, createConversation);
routes.get('/', authMiddleware, getMyConversation);

//groupchat

routes.post('/group/create', authMiddleware, uploadMiddleware.single('avatar'), creatGroup);
routes.put('/group/:conversationId/add', authMiddleware, addmembertoGroup);
routes.put('/group/:conversationId/remove', authMiddleware, removememberfromGroup);
routes.put('/group/:conversationId', authMiddleware, uploadMiddleware.single('avatar'), updateGroup);

module.exports = routes;

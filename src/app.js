const express = require('express');
const morgan = require('morgan');
const cors = require('cors');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const connectDB = require("./config/db.js");

const http = require('http');


//import socket
const initSocket = require('./socket/initSocket');


require('dotenv').config();

const authRoutes = require('./routes/authRoutes.js');
const messageRoutes = require('./routes/messageRoutes.js');
const conversationRoutes = require('./routes/conversationRoutes.js');
const userRoutes = require('./routes/userRoutes.js');
const pushRoutes = require('./routes/pushRoutes.js');
const errorMiddleware = require('./middleware/errorMiddleware.js');
const { apiLimiter } = require('./middleware/rateLimitMiddleware.js');
const Message = require('./models/Message.js');
const User = require('./models/User.js');
const PendingRegistration = require('./models/PendingRegistration.js');
const RegistrationEmailLimit = require('./models/RegistrationEmailLimit.js');
const PushSubscription = require('./models/PushSubscription.js');
const { backfillMessageSearch } = require('./services/messageService.js');
const { startPushQueue } = require('./services/pushQueue');

const app = express();
const port = process.env.PORT;
if (process.env.TRUST_PROXY === '1') {
  app.set('trust proxy', 1);
}
app.use(helmet());
app.use(cors({
  origin: process.env.CLIENT_URL || 'http://localhost:5173',
  credentials: true
}));

app.use(express.json({ limit: '100kb' }));
app.use(cookieParser());

app.use(morgan('combined'));

app.get('/', (req, res) => {
  res.send('Hello World!');
});

//routes
app.use('/api', apiLimiter);
app.get('/api/calls/ice-servers', require('./middleware/authMiddleware'), require('./routes/iceServers'));
app.use('/api/auth', authRoutes);
app.use('/api/conversation', conversationRoutes);
app.use('/api/message', messageRoutes);
app.use('/api/user', userRoutes);
app.use('/api/push', pushRoutes);

app.use(errorMiddleware);


const httpServer = http.createServer(app);

//Khởi tạo socket
const io = initSocket(httpServer);

app.set('io', io);


const start = async () => {
  await connectDB();
  await Message.createIndexes();
  await Promise.all([User.createIndexes(), PendingRegistration.createIndexes(), RegistrationEmailLimit.createIndexes()]);
    if (process.env.REDIS_URL && process.env.PUSH_VAPID_PUBLIC_KEY) await PushSubscription.createIndexes();
  await backfillMessageSearch();
    startPushQueue();
  httpServer.listen(port, () => {
    console.log(`Example app listening on port ${port}`);
  });
};

start().catch((error) => {
  console.error('Could not start AppChat:', error.message);
  process.exit(1);
});

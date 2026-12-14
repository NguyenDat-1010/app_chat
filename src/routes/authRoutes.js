const express = require('express');
const { register, verifyRegistration, resendRegistration, login, googleLogin, logout, refresh } = require('../controllers/authController');
const authMiddleware = require('../middleware/authMiddleware');
const requireTurnstile = require('../middleware/turnstile');
const { requiresEmailVerification } = require('../services/registrationService');
const { loginLimiter, authLimiter, registrationSendLimiter, registrationVerifyLimiter } = require('../middleware/rateLimitMiddleware');
const AppError = require('../utils/appError');


const routes = express.Router();

const requireSessionOrigin = (req, _res, next) => {
    const origin = req.get('Origin');
    const clientOrigin = process.env.CLIENT_URL || 'http://localhost:5173';
    if (origin === 'null' || origin !== clientOrigin) {
        return next(new AppError('Nguon yeu cau khong duoc phep', 403));
    }
    next();
};

routes.get('/test_auth', authMiddleware, (req, res) => {
    res.json({
        message: "Ban da login thanh cong",
        user: req.user
    });
});

routes.get('/register/config', (_req, res) => {
    res.set('Cache-Control', 'no-store').json({ requireEmailVerify: requiresEmailVerification() });
});
routes.post('/register', registrationSendLimiter, requireTurnstile('register'), register);
routes.post('/register/resend', registrationSendLimiter, requireTurnstile('resend'), resendRegistration);
routes.post('/register/verify', registrationVerifyLimiter, verifyRegistration);
routes.post('/login', loginLimiter, requireTurnstile('login'), login);
routes.post('/google', authLimiter, googleLogin);
routes.post('/refresh', requireSessionOrigin, authLimiter, refresh);
routes.post('/logout', requireSessionOrigin, logout);


module.exports = routes;

const AppError = require('../utils/appError');

const endpoint = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const unavailable = () => new AppError('Không thể xác minh bảo mật. Vui lòng thử lại sau.', 503);

const requireTurnstile = (action) => async (req, _res, next) => {
    const secret = process.env.TURNSTILE_SECRET_KEY?.trim();
    const clientUrl = process.env.CLIENT_URL || 'http://localhost:5173';
    if (!URL.canParse(clientUrl)) return next(unavailable());
    const { hostname } = new URL(clientUrl);
    // Cloudflare's dummy keys return example.com without an action.
    const testKey = /^[123]x0+AA$/.test(secret);
    const localDev = process.env.NODE_ENV === 'development' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
    if (!secret || !hostname || (testKey && !localDev)) return next(unavailable());

    const token = req.body?.turnstileToken;
    if (typeof token !== 'string' || !token.trim() || token.length > 2048) {
        return next(new AppError('Vui lòng hoàn tất xác minh bảo mật.', 400));
    }

    let result;
    try {
        const response = await fetch(endpoint, {
            method: 'POST',
            body: new URLSearchParams({ secret, response: token }),
            signal: AbortSignal.timeout(7000),
            redirect: 'error'
        });
        if (!response.ok) return next(unavailable());
        result = await response.json();
    } catch {
        return next(unavailable());
    }

    if (typeof result?.success !== 'boolean' ||
        result['error-codes']?.some?.(code => ['internal-error', 'invalid-input-secret', 'missing-input-secret'].includes(code))) {
        return next(unavailable());
    }
    const matches = testKey ? result.hostname === 'example.com' :
        result.hostname === hostname && result.action === action;
    if (!result.success || !matches) {
        return next(new AppError('Xác minh bảo mật thất bại hoặc đã hết hạn. Vui lòng thử lại.', 403));
    }
    next();
};

module.exports = requireTurnstile;

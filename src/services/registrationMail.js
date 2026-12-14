const AppError = require('../utils/appError');

const getRegistrationMailer = () => {
    const { MAILJET_API_KEY, MAILJET_SECRET_KEY } = process.env;
    const fromEmail = process.env.MAILJET_FROM_EMAIL || process.env.MAIL_FROM_EMAIL;
    const fromName = process.env.MAILJET_FROM_NAME || process.env.MAIL_FROM_NAME || 'AppChat';
    if (!MAILJET_API_KEY || !MAILJET_SECRET_KEY || !fromEmail) {
        throw new AppError('Máy chủ chưa cấu hình gửi email xác minh.', 503);
    }

    const credentials = Buffer.from(`${MAILJET_API_KEY}:${MAILJET_SECRET_KEY}`).toString('base64');

    return async (email, code, ttlMinutes) => {
        let status;
        try {
            const response = await fetch('https://api.mailjet.com/v3.1/send', {
                method: 'POST',
                headers: { Authorization: `Basic ${credentials}`, 'Content-Type': 'application/json' },
                signal: AbortSignal.timeout(10000),
                body: JSON.stringify({
                    Messages: [{
                        From: { Email: fromEmail, Name: fromName },
                        To: [{ Email: email }],
                        Subject: 'Mã xác minh đăng ký AppChat',
                        TextPart: `Mã xác minh của bạn là ${code}. Mã hết hạn sau ${ttlMinutes} phút. Chỉ nhập mã trên trang AppChat nếu bạn vừa đăng ký.`
                    }]
                })
            });
            status = response.status;
            const result = await response.json();
            const message = result.Messages?.[0];
            if (response.ok && message?.Status === 'success') return;

            // Keep provider diagnostics server-side without logging addresses, codes or credentials.
            const failure = message?.Errors?.[0] ?? result;
            console.error('Mailjet rejected registration email', {
                status,
                errorCode: failure.ErrorCode,
                accountBlocked: /account has been temporarily blocked/i.test(failure.ErrorMessage)
            });
        } catch (error) {
            console.error('Mailjet request failed', { status, reason: error.cause?.code ?? error.name });
        }
        throw new AppError('Không thể gửi mã xác minh. Vui lòng thử lại sau.', 503);
    };
};

module.exports = { getRegistrationMailer };

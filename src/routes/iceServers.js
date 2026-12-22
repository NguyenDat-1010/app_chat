const { createHmac } = require('node:crypto');

module.exports = (req, res) => {
    const { CALL_STUN_URLS = 'stun:stun.l.google.com:19302', CALL_TURN_URLS = '', CALL_TURN_SECRET } = process.env;
    const urls = value => value.split(',').map(url => url.trim()).filter(Boolean);
    const iceServers = [];
    const stun = urls(CALL_STUN_URLS);
    if (stun.length) iceServers.push({ urls: stun });
    const turn = urls(CALL_TURN_URLS);
    if (turn.length && CALL_TURN_SECRET) {
        const username = Math.floor(Date.now() / 1000 + 3600) + ':' + req.user.userId;
        const credential = createHmac('sha1', CALL_TURN_SECRET).update(username).digest('base64');
        iceServers.push({ urls: turn, username, credential });
    }
    res.set('Cache-Control', 'no-store').json({ iceServers });
};

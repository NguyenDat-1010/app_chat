const normalizeMessageSearch = (text) => text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/đ/g, 'd')
    .trim();

module.exports = normalizeMessageSearch;

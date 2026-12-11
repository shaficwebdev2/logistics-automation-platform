'use strict';

// One JSON object per line. Never pass document text, passwords or tokens in `fields`.

const log = (level, message, fields = {}) => console.log(JSON.stringify({ ts: new Date().toISOString(), level, message, ...fields }));

module.exports = { log };

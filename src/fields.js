'use strict';

// A field is "open" while it is flagged and nobody has decided what to do with it.
const isOpen = (field) => (field.status === 'review' || field.status === 'missing') && !field.human;

module.exports = { isOpen };

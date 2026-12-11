'use strict';

// An error whose message is safe to show to the person who uploaded the file. Anything that is
// not one of these is treated as an internal fault: the user gets a generic message and the
// details go to the server log only.

class UserFacingError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UserFacingError';
    this.safe = true;
  }
}

const GENERIC_READ_ERROR = 'This file could not be read. It may be damaged or too complex. Try uploading it again, or a clearer copy.';

module.exports = { UserFacingError, GENERIC_READ_ERROR };

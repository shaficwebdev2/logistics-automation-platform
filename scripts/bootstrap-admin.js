#!/usr/bin/env node
'use strict';

// First start on a host that has no terminal (for example Render).
//
// The server refuses to listen on a public address until one user exists, and scripts/users.js asks for the
// password at a hidden prompt, which a hosting dashboard cannot give it. This script closes that one gap:
//
//   ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='at least 10 characters' node scripts/bootstrap-admin.js
//
// It creates that admin ONLY when there are no users at all. Once any user exists it does nothing: it never
// reads, changes or resets a password, so leaving the two variables set cannot be used to take over an account.
// Remove ADMIN_PASSWORD from the host's settings after the first sign-in anyway; it is not needed again.
//
// Exit code 0: nothing to do, or the first admin was created.
// Exit code 1: there are no users and one could not be created (the message says why; it never shows the password).

const auth = require('../src/auth');

async function main() {
  if (!auth.isOpenMode()) {
    console.log('bootstrap-admin: users already exist, nothing to do.');
    return;
  }
  const { ADMIN_EMAIL: email, ADMIN_PASSWORD: password } = process.env;
  if (!email || !password) {
    throw new Error('There are no users yet. Set ADMIN_EMAIL and ADMIN_PASSWORD (at least 10 characters) so the first admin can be created.');
  }
  const user = await auth.createUser({ email, role: 'admin', password });
  console.log(`bootstrap-admin: created the first admin, ${user.email}.`);
}

main().catch((error) => {
  console.error(`bootstrap-admin: ${error.message}`);
  process.exit(1);
});

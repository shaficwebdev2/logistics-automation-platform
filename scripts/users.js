#!/usr/bin/env node
'use strict';

// Manage the people who can sign in. Run on the machine that holds the data.
//
//   node scripts/users.js add you@example.com approver     (roles: reviewer, approver, admin)
//   node scripts/users.js list
//   node scripts/users.js reset-password you@example.com
//   node scripts/users.js disable you@example.com
//   node scripts/users.js enable you@example.com
//
// Passwords are typed at a hidden prompt, never on the command line. For scripted setup only, the
// NEW_PASSWORD environment variable is used instead (it is visible to other processes on the machine).
// The data folder is DATA_DIR, the same one the server uses (default data/store).

const auth = require('../src/auth');

function promptHidden(question) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      reject(new Error('Passwords are typed on an interactive terminal. For scripted use set NEW_PASSWORD.'));
      return;
    }
    process.stdout.write(question);
    const typed = [];
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    const finish = () => {
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdin.removeListener('data', onData);
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\u0003') { finish(); process.stdout.write('\n'); process.exit(130); } // Ctrl-C
        if (ch === '\r' || ch === '\n') { finish(); process.stdout.write('\n'); resolve(typed.join('')); return; }
        if (ch === '\u007f' || ch === '\b') typed.pop(); else typed.push(ch);
      }
    };
    process.stdin.on('data', onData);
  });
}

async function newPassword() {
  if (process.env.NEW_PASSWORD) return process.env.NEW_PASSWORD;
  const first = await promptHidden('New password (at least 10 characters): ');
  const second = await promptHidden('Type it again: ');
  if (first !== second) throw new Error('The two passwords did not match.');
  return first;
}

async function main(args) {
  const [command, email, role] = args;
  switch (command) {
    case 'add': {
      if (!email || !role) throw new Error('Usage: node scripts/users.js add <email> <reviewer|approver|admin>');
      const user = await auth.createUser({ email, role, password: await newPassword() });
      console.log(`Created ${user.email} (${user.role}).`);
      return;
    }
    case 'list': {
      const users = auth.listUsers();
      if (users.length === 0) console.log('No users yet: the server runs in open demo mode, on this machine only.');
      for (const u of users) console.log(`${u.email.padEnd(40)} ${u.role.padEnd(9)} ${u.disabled ? 'disabled' : 'active'}`);
      return;
    }
    case 'reset-password': {
      if (!email) throw new Error('Usage: node scripts/users.js reset-password <email>');
      await auth.setPassword(email, await newPassword());
      console.log(`Password changed for ${email}. They are signed out everywhere.`);
      return;
    }
    case 'disable':
    case 'enable': {
      if (!email) throw new Error(`Usage: node scripts/users.js ${command} <email>`);
      auth.setDisabled(email, command === 'disable');
      console.log(`${email} is now ${command === 'disable' ? 'disabled' : 'active'}.`);
      return;
    }
    default:
      throw new Error('Commands: add, list, reset-password, disable, enable. See the comment at the top of this file.');
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(`Error: ${error.message}`);
  process.exit(1);
});

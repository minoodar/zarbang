import { stdin, stdout } from 'node:process';
import { StringDecoder } from 'node:string_decoder';
import { hashPassword } from '../worker/src/security.js';

function readHidden(prompt) {
  if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') throw new Error('Run this command in a private interactive terminal.');
  return new Promise((resolve, reject) => {
    const decoder = new StringDecoder('utf8');
    let value = '';
    const cleanup = () => { stdin.off('data', onData); stdin.setRawMode(false); stdout.write('\n'); };
    const onData = (chunk) => {
      for (const character of decoder.write(chunk)) {
        if (character === '\u0003') { cleanup(); reject(new Error('Cancelled.')); return; }
        if (character === '\r' || character === '\n') { cleanup(); resolve(value); return; }
        if (character === '\u007f' || character === '\b') value = Array.from(value).slice(0, -1).join('');
        else if (character >= ' ') value += character;
      }
    };
    stdout.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
  });
}

try {
  const password = await readHidden('New admin password (minimum 14 characters): ');
  const confirmation = await readHidden('Repeat password: ');
  if (password !== confirmation) throw new Error('Passwords do not match.');
  if (password.length < 14 || password.length > 128) throw new Error('Password must contain 14 to 128 characters.');
  const passwordHash = await hashPassword(password);
  console.log('\nOwner-only D1 SQL (sensitive; do not save or commit it):');
  console.log(`UPDATE admins SET password_hash = '${passwordHash}', updated_at = unixepoch() * 1000 WHERE id = 1;`);
  console.log('UPDATE sessions SET revoked_at = unixepoch() * 1000 WHERE revoked_at IS NULL;');
  console.log('\nApply once using the owner-controlled D1 console after separate deployment approval. TOTP remains mandatory and is not reset by this command.');
} finally {
  if (stdin.isTTY && stdin.isRaw) stdin.setRawMode(false);
}
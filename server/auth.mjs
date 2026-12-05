// Access token for the local API. Host, Origin and X-Pi-Console stop web pages; the token also stops other
// programs and other users on this machine, which can send any header they like.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { paths } from './util.mjs';
import { currentSid, lockDown, posixProblem, sddlProblem, windowsSecurity, writePrivateFile } from './acl.mjs';

const TOKEN_RE = /^[0-9a-f]{64}$/;
export const tokenFile = () => path.join(paths.dataDir, 'token');

// libuv's UV_FS_O_EXLOCK (not in fs.constants): on Windows no other handle can open, rename or delete the file
// while ours is open
const WIN_EXLOCK = 0x10000000;
const LOCK_TRIES = 50;
const LOCK_WAIT_MS = 100;
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Open a file; on Windows with no other handle allowed, waiting while another Pi Console has it open. */
function openLocked(file, flags) {
  if (process.platform !== 'win32') return fs.openSync(file, flags, 0o600);
  for (let i = 0; ; i++) {
    try {
      return fs.openSync(file, flags | WIN_EXLOCK, 0o600);
    } catch (e) {
      if (e.code !== 'EBUSY' || i >= LOCK_TRIES) throw e;
      pause(LOCK_WAIT_MS);
    }
  }
}

let dataDirNote = null;
/** Why the data folder is not private to this user (found when the token was loaded), or null. Shown, not fatal. */
export const dataDirProblem = () => dataDirNote;

/** The commands, in order, that make the data folder private: this user, SYSTEM and Administrators on Windows. */
export function dataDirFix(dir) {
  if (process.platform === 'win32') {
    // /grant:r replaces only the named accounts' entries, so /reset first drops entries given to anyone else
    return [`icacls "${dir}" /reset`, `icacls "${dir}" /inheritance:r /grant:r "*${currentSid()}:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F"`];
  }
  return [`chmod 700 '${dir.replace(/'/g, "'\\''")}'`];
}

/** Read an existing token, checking that only this user can open it. token is null when there is none. */
function readToken(file) {
  if (process.platform === 'win32') {
    let fd;
    try {
      // locked from the check to the read, so the file cannot be swapped in between
      fd = openLocked(file, fs.constants.O_RDONLY);
    } catch (e) {
      if (e.code === 'ENOENT') return { token: null, dirProblem: checkWindows([paths.dataDir])[paths.dataDir] };
      throw e;
    }
    try {
      const problems = checkWindows([paths.dataDir, file]);
      return { token: fs.readFileSync(fd, 'utf8').trim(), problem: problems[file], dirProblem: problems[paths.dataDir] };
    } finally {
      fs.closeSync(fd);
    }
  }
  const dirProblem = posixProblem(fs.statSync(paths.dataDir), process.getuid(), { dir: true });
  let fd;
  try {
    // one open file for the check and the read, and never through a symlink
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (e) {
    if (e.code === 'ENOENT') return { token: null, dirProblem };
    throw e;
  }
  try {
    return { token: fs.readFileSync(fd, 'utf8').trim(), problem: posixProblem(fs.fstatSync(fd), process.getuid()), dirProblem };
  } finally {
    fs.closeSync(fd);
  }
}

function checkWindows(files) {
  const { sid, sddl } = windowsSecurity(files);
  return Object.fromEntries(files.map((f) => [f, sddlProblem(sddl[f], sid)]));
}

// a new token is re-read after it is linked; a file that keeps vanishing (another account deleting it) is an error
const MAX_TOKEN_TRIES = 3;

/**
 * The token lives in the data folder and survives restarts, so the desktop window and "Restart server" keep working.
 * Delete the file to get a new one at the next start.
 */
export function loadToken(attempt = 1) {
  const file = tokenFile();
  if (!fs.existsSync(paths.dataDir)) {
    fs.mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
    lockDown(paths.dataDir, { dir: true }); // a folder made here is private from the start
  }
  const { token, problem, dirProblem } = readToken(file);
  dataDirNote = dirProblem
    ? `${paths.dataDir} ${dirProblem}. Pi Console keeps its access token private and refuses one that others could read, ` +
      `but the sessions in the trash, settings backups and groups kept there are open to those accounts. ` +
      // chmod and icacls cannot take a folder back from its owner
      (/owned by another|belongs to another/.test(dirProblem)
        ? 'Set PI_CONSOLE_DATA to a folder of your own instead.'
        : `To make the folder private, run: ${dataDirFix(paths.dataDir).join('  and then: ')}`)
    : null;
  if (token !== null) {
    if (!TOKEN_RE.test(token)) throw new Error(`${file} does not hold a valid access token; delete it and start again`);
    // the token may already have been read, so a new one is safer than tightening the old file's permissions
    if (problem) throw new Error(`${file} ${problem}; delete it and start Pi Console again: a new token is made, readable only by you`);
    return token;
  }
  if (attempt > MAX_TOKEN_TRIES) throw new Error(`${file} was removed each time a new token was made; check who else can change ${paths.dataDir}`);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    writePrivateFile(tmp, crypto.randomBytes(32).toString('hex') + '\n');
  } catch (e) {
    throw new Error(`could not make a private token file in ${paths.dataDir}: ${e.message}`);
  }
  try {
    // two servers starting at once: the first link wins and the other reads its token
    fs.linkSync(tmp, file);
  } catch (e) {
    if (e.code !== 'EEXIST') {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
  }
  fs.rmSync(tmp, { force: true });
  // read back through the same checks, in case the file was swapped after it was linked
  return loadToken(attempt + 1);
}

export function tokenMatches(token, given) {
  if (typeof given !== 'string') return false;
  // equal-length digests, so odd input (wrong length, non-ASCII) is simply a mismatch
  const h = (s) => crypto.createHash('sha256').update(s).digest();
  return crypto.timingSafeEqual(h(given), h(token));
}

/**
 * Proof that this server knows the token, for the desktop shell: HMAC-SHA256(token, "<nonce>:<port>"), hex.
 * The port is the one the request arrived on, so a squatter on the console's port cannot relay the check to a real
 * server listening elsewhere.
 */
export function proof(token, nonce, port) {
  return crypto.createHmac('sha256', token).update(`${nonce}:${port}`).digest('hex');
}

export const accessLink = (token, port) => `http://127.0.0.1:${port}/#token=${token}`;

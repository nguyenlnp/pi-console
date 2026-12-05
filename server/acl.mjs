// Who can open a file or folder. Used for the access token and the data folder.
// Windows answers come as SDDL with SIDs, so they do not depend on the system language.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// Windows' own tools by full path (a Unix-style whoami can come first on PATH, as under Git Bash)
const sys32 = () => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const POWERSHELL = () => path.join(sys32(), 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const run = (exe, args, opts = {}) => execFileSync(path.join(sys32(), exe), args, { windowsHide: true, timeout: 20_000, ...opts });

/** The account's SID from the process token, not from USERNAME/USERDOMAIN, which can be stale or wrong. */
export function currentSid() {
  const sid = /"(S-1-[\d-]+)"/.exec(run('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }))?.[1];
  if (!sid) throw new Error('could not read the current user SID from whoami');
  return sid;
}

/**
 * Limit a file or folder to this user. POSIX: mode 0600 / 0700. Windows: drop inherited entries and grant this user,
 * SYSTEM and Administrators (a folder passes that on to what is created in it).
 */
export function lockDown(target, { dir = false } = {}) {
  if (process.platform !== 'win32') return fs.chmodSync(target, dir ? 0o700 : 0o600);
  const inherit = dir ? '(OI)(CI)' : '';
  const grants = dir ? [`*${currentSid()}:${inherit}F`, `*S-1-5-18:${inherit}F`, `*S-1-5-32-544:${inherit}F`] : [`*${currentSid()}:F`];
  run('icacls.exe', [target, '/inheritance:r', '/grant:r', ...grants], { stdio: 'ignore' });
}

/**
 * Create `file` (it must not exist) holding `content`, private to this user from the moment it exists. On Windows the
 * access list is set by the call that creates the file: one set afterwards leaves a gap in which an account with Full
 * control of the folder can open the file to change its permissions, and keep that handle.
 */
export function writePrivateFile(file, content) {
  if (process.platform !== 'win32') {
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    try {
      fs.writeSync(fd, content);
    } finally {
      fs.closeSync(fd);
    }
    return;
  }
  const script =
    "$ErrorActionPreference = 'Stop'; $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value; " +
    '$fs = New-Object System.Security.AccessControl.FileSecurity; $fs.SetSecurityDescriptorSddlForm("O:${sid}D:P(A;;FA;;;${sid})"); ' +
    '$f = New-Object IO.FileStream($env:PI_CONSOLE_FILES, [IO.FileMode]::CreateNew, [Security.AccessControl.FileSystemRights]::FullControl, [IO.FileShare]::None, 4096, [IO.FileOptions]::None, $fs); ' +
    'try { $b = [Text.Encoding]::ASCII.GetBytes($env:PI_CONSOLE_CONTENT); $f.Write($b, 0, $b.Length) } finally { $f.Dispose() }';
  // path and content go in through the environment, never through the command line
  execFileSync(POWERSHELL(), ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true,
    timeout: 30_000,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, PI_CONSOLE_FILES: file, PI_CONSOLE_CONTENT: content },
  });
}

/**
 * Owner and access list of each path as SDDL (null where it cannot be read, with the reason in `errors`), and this
 * user's SID: one PowerShell run. .NET is called directly rather than Get-Acl, which needs a module that can fail to
 * load (another PowerShell's module folder first on PSModulePath, as when Node is started from PowerShell 7).
 */
export function windowsSecurity(files) {
  const script =
    "$ErrorActionPreference = 'Stop'; $sec = [Security.AccessControl.AccessControlSections]'Owner, Group, Access'; " +
    '$r = @{ sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value; sddl = @{}; errors = @{} }; ' +
    "foreach ($f in ($env:PI_CONSOLE_FILES -split \"`n\")) { try { " +
    '$acl = if ([IO.Directory]::Exists($f)) { [IO.Directory]::GetAccessControl($f, $sec) } else { [IO.File]::GetAccessControl($f, $sec) }; ' +
    '$r.sddl[$f] = $acl.GetSecurityDescriptorSddlForm($sec) } catch { $r.sddl[$f] = $null; $r.errors[$f] = $_.Exception.Message } }; ' +
    '$r | ConvertTo-Json -Compress';
  // paths go in through the environment, never through the command line
  const out = execFileSync(POWERSHELL(), ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true,
    timeout: 30_000,
    encoding: 'utf8',
    env: { ...process.env, PI_CONSOLE_FILES: files.join('\n') },
  });
  return JSON.parse(out);
}

const TRUSTEE = /^(S-1-[0-9-]+|[A-Z]{2})/;

/** { owner, nullDacl, aces: [{ type, flags, trustee }] } from SDDL, or null where it is not in the expected shape. */
export function parseSddl(sddl) {
  let rest = String(sddl ?? '');
  const out = { owner: null, nullDacl: false, aces: [] };
  for (const tag of ['O', 'G']) {
    if (!rest.startsWith(`${tag}:`)) continue;
    const m = TRUSTEE.exec(rest.slice(2));
    if (!m) return null;
    if (tag === 'O') out.owner = m[1];
    rest = rest.slice(2 + m[1].length);
  }
  if (!rest.startsWith('D:')) return null;
  const flags = /^[A-Z_]*/.exec(rest.slice(2))[0];
  out.nullDacl = flags.includes('NO_ACCESS_CONTROL');
  rest = rest.slice(2 + flags.length);
  while (rest.startsWith('(')) {
    // conditional entries hold parentheses of their own
    let depth = 0;
    let end = -1;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '(') depth++;
      else if (rest[i] === ')' && --depth === 0) {
        end = i;
        break;
      }
    }
    if (end < 0) return null;
    const [type, aceFlags, , , , trustee] = rest.slice(1, end).split(';');
    if (!trustee) return null;
    out.aces.push({ type, flags: aceFlags, trustee });
    rest = rest.slice(end + 1);
  }
  // the whole access list must have been read: only the audit part (S:) may follow
  return rest === '' || rest.startsWith('S:') ? out : null;
}

const NOT_ALLOW = new Set(['D', 'OD', 'XD', 'AU', 'OU', 'XU', 'AL', 'OL']); // deny, audit and alarm entries
// SDDL writes the built-in Administrator account (RID 500) as LA instead of its SID
const TRUSTED = (sid) => [sid, 'SY', 'BA', ...(sid.endsWith('-500') ? ['LA'] : [])];

/**
 * Why a Windows file or folder is not private to `sid`, or null. SYSTEM and Administrators may own and open it;
 * CREATOR OWNER entries stand for whoever creates something inside, which is this user.
 */
export function sddlProblem(sddl, sid) {
  const d = parseSddl(sddl);
  if (!d) return 'has permissions that could not be read';
  if (!d.owner) return 'has an owner that could not be read';
  if (!TRUSTED(sid).includes(d.owner)) return `is owned by another account (${d.owner})`;
  if (d.nullDacl) return 'has no access list, so everyone can open it';
  const others = [...new Set(d.aces.filter((a) => !NOT_ALLOW.has(a.type) && ![...TRUSTED(sid), 'CO'].includes(a.trustee)).map((a) => a.trustee))];
  return others.length ? `can be opened by other accounts (${others.join(', ')})` : null;
}

/** sddlProblem for each path, with the reason added when its permissions could not be read. */
export function windowsProblems(files) {
  const { sid, sddl, errors = {} } = windowsSecurity(files);
  return Object.fromEntries(
    files.map((f) => {
      const problem = sddlProblem(sddl[f], sid);
      const detail = sddl[f] ? (parseSddl(sddl[f]) ? null : sddl[f]) : errors[f];
      return [f, problem && detail ? `${problem} (${detail})` : problem];
    }),
  );
}

/** Why a POSIX file or folder with this stat is not private to user `uid`, or null. */
export function posixProblem(st, uid, { dir = false } = {}) {
  if (st.uid !== uid) return `belongs to another user (uid ${st.uid})`;
  // a folder others may list is fine, one they may change is not; a file is private only at 0600
  if (st.mode & (dir ? 0o022 : 0o077)) return `can be ${dir ? 'changed' : 'read or changed'} by other users (mode ${(st.mode & 0o777).toString(8)})`;
  return null;
}

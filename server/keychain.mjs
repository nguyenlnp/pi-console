// API keys kept in the operating system's secret store. auth.json only gets a "!command" that Pi runs to read the key,
// so the key itself is never written to a file. The secret never goes on a command line (other users can read those):
// Windows and Linux take it on stdin or through the environment, macOS as hex on the stdin of `security -i`.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { paths, HttpError } from './util.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// a letter or digit first, so a target can never read as an option (`--help`) to the tools below
const NAME = '[A-Za-z0-9][A-Za-z0-9._-]{0,79}';
const TARGET = new RegExp(`^pi-console/${NAME}$`);
const SERVICE = 'pi-console';
const ACCOUNT = 'pi';

/** Run a program; resolves { code, stdout, stderr }. `input` goes to stdin. */
export function runProgram(cmd, args, { input = '', env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true, env: env ? { ...process.env, ...env } : process.env, timeout: 20_000 });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    // 'close', not 'exit': output can still be arriving when the process has exited
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.on('error', () => {}); // a tool that exits before reading its input; its exit code says what went wrong
    child.stdin.end(input);
  });
}

/** The program's absolute path from PATH, or null. */
function which(name, env = process.env) {
  for (const d of (env.PATH || '').split(path.delimiter)) {
    const f = d && path.isAbsolute(d) ? path.join(d, name) : null;
    if (f && fs.existsSync(f)) return f;
  }
  return null;
}

// system tools by full path, so a same-named program earlier on PATH never receives a secret
// SystemRoot goes into the command Pi runs through a shell, so only a plain path is taken from it
const SYSTEM_ROOT = /^[A-Za-z]:\\[\w .\\-]*$/.test(process.env.SystemRoot || '') ? process.env.SystemRoot : 'C:\\Windows';
const POWERSHELL = path.win32.join(SYSTEM_ROOT, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const SECURITY = '/usr/bin/security';

// What Pi runs to read a key on Windows: a get-only script with the key's name built in, passed whole as
// -EncodedCommand, so there is no script file that someone else could swap (set and delete use tools/wincred.ps1
// from the app folder, run by the server itself)
function wincredGetScript(target) {
  return [
    "$ErrorActionPreference = 'Stop'",
    `$Target = '${target}'`,
    "$ProgressPreference = 'SilentlyContinue'",
    "Add-Type -Namespace PiConsole -Name CredGet -MemberDefinition @'",
    '[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]',
    'public struct CREDENTIAL {',
    '  public int Flags; public int Type; public string TargetName; public string Comment;',
    '  public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;',
    '  public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;',
    '  public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;',
    '}',
    '[DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    'public static extern bool CredReadW(string target, int type, int flags, out IntPtr cred);',
    '[DllImport("advapi32.dll")]',
    'public static extern void CredFree(IntPtr cred);',
    "'@",
    '$p = [IntPtr]::Zero',
    'if (-not [PiConsole.CredGet]::CredReadW($Target, 1, 0, [ref]$p)) { [Console]::Error.WriteLine("not found: $Target"); exit 1 }',
    '$c = [Runtime.InteropServices.Marshal]::PtrToStructure($p, [type][PiConsole.CredGet+CREDENTIAL])',
    '[Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringUni($c.CredentialBlob, $c.CredentialBlobSize / 2))',
    '[PiConsole.CredGet]::CredFree($p)',
  ].join('\n');
}
const encodePs = (script) => Buffer.from(script, 'utf16le').toString('base64');
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const WINCRED_COMMAND = new RegExp(
  `^!"(?:[A-Za-z]:\\\\Windows|${escapeRe(SYSTEM_ROOT)})\\\\System32\\\\WindowsPowerShell\\\\v1\\.0\\\\powershell\\.exe" ` +
    '-NoProfile -NonInteractive -EncodedCommand ([A-Za-z0-9+/]+={0,2})$',
  'i',
);

const fail = (store, r) => new HttpError(500, `${store}: ${r.stderr.trim() || `exit ${r.code}`}`);

const BACKENDS = {
  win32: (run) => {
    const store = 'Windows Credential Manager';
    const ps = (mode, target, secret) =>
      run(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(HERE, 'tools', 'wincred.ps1'), mode, target], { env: { PI_CONSOLE_SECRET: secret ?? '' } });
    return {
      store,
      available: () => true,
      command: (target) => `!"${POWERSHELL}" -NoProfile -NonInteractive -EncodedCommand ${encodePs(wincredGetScript(target))}`,
      match: (key) => {
        // Windows' own PowerShell (X:\Windows, or this machine's SystemRoot), running exactly the script this version
        // writes, for the name it names
        const m = WINCRED_COMMAND.exec(key);
        if (!m) return null;
        const script = Buffer.from(m[1], 'base64').toString('utf16le');
        const target = new RegExp(`^\\$ErrorActionPreference = 'Stop'\\n\\$Target = '(pi-console/${NAME})'\\n`).exec(script)?.[1];
        return target && script === wincredGetScript(target) ? target : null;
      },
      async set(target, secret) {
        const r = await ps('set', target, secret);
        if (r.code !== 0) throw fail(store, r);
      },
      async remove(target) {
        await ps('delete', target);
      },
    };
  },
  darwin: (run) => {
    const store = 'macOS Keychain';
    return {
      store,
      available: () => true,
      command: (target) => `!${SECURITY} find-generic-password -s ${target} -a ${ACCOUNT} -w`,
      match: (key) => new RegExp(`^!(?:/usr/bin/)?security find-generic-password -s (pi-console/${NAME}) -a ${ACCOUNT} -w$`).exec(key)?.[1] ?? null,
      async set(target, secret) {
        // `security -i` reads lines of at most 4096 bytes, and `-w` prints anything but printable ASCII as hex
        if (!/^[\x20-\x7e]{1,1500}$/.test(secret)) throw new HttpError(400, 'the macOS Keychain here takes keys of printable ASCII up to 1500 characters; paste it into auth.json or use a command instead');
        // -X takes the password as hex, so no quoting is needed and nothing secret is on a command line
        const hex = Buffer.from(secret, 'utf8').toString('hex');
        const r = await run(SECURITY, ['-i'], { input: `add-generic-password -U -s ${target} -a ${ACCOUNT} -X ${hex}\n` });
        // `security -i` can exit 0 after a failed command: read the item back to be sure
        const back = await run(SECURITY, ['find-generic-password', '-s', target, '-a', ACCOUNT, '-w']);
        if (r.code !== 0 || back.code !== 0 || back.stdout.replace(/\n$/, '') !== secret) throw fail(store, r.code !== 0 ? r : { ...back, stderr: back.stderr || 'the key could not be read back' });
      },
      async remove(target) {
        await run(SECURITY, ['delete-generic-password', '-s', target, '-a', ACCOUNT]);
      },
    };
  },
  linux: (run) => {
    const store = 'Secret Service (libsecret)';
    const attrs = (target) => ['service', SERVICE, 'provider', target.slice(SERVICE.length + 1)];
    // the full path where it is a plain one (it goes unquoted into the command Pi runs)
    const tool = () => {
      const f = which('secret-tool');
      return f && /^[\w./-]+$/.test(f) ? f : 'secret-tool';
    };
    return {
      store,
      available: () => !!which('secret-tool'),
      command: (target) => `!${tool()} lookup ${attrs(target).join(' ')}`,
      match: (key) => {
        const m = new RegExp(`^!(?:/[\\w./-]*/)?secret-tool lookup service pi-console provider (${NAME})$`).exec(key);
        return m ? `${SERVICE}/${m[1]}` : null;
      },
      async set(target, secret) {
        const r = await run(tool(), ['store', '--label', 'Pi API key (Pi Console)', ...attrs(target)], { input: secret });
        if (r.code !== 0) throw fail(store, r);
      },
      async remove(target) {
        await run(tool(), ['clear', ...attrs(target)]);
      },
    };
  },
};

/**
 * The secret store of this OS: { store, available(), command(target), match(key), set(target, secret), remove(target) },
 * or null where there is none. A target is `pi-console/<provider id>`.
 */
export function keychain(platform = process.platform, run = runProgram) {
  const make = BACKENDS[platform];
  if (!make) return null;
  const k = make(run);
  const checked = (target) => {
    if (!TARGET.test(String(target))) throw new HttpError(400, 'bad key name');
    return target;
  };
  return {
    ...k,
    command: (target) => k.command(checked(target)),
    async set(target, secret) {
      if (typeof secret !== 'string' || !secret || secret.length > 20000) throw new HttpError(400, 'empty key');
      return k.set(checked(target), secret);
    },
    async remove(target) {
      return k.remove(checked(target));
    },
  };
}

/** The store's name when it can be used here, else null (the UI then offers only auth.json and commands). */
export function keychainName(platform = process.platform) {
  const k = keychain(platform);
  return k?.available() ? k.store : null;
}

/** Which store and target a stored "!command" key reads from, on any OS (auth.json can come from another machine). */
export function matchKeychain(key) {
  for (const platform of Object.keys(BACKENDS)) {
    const k = keychain(platform);
    const target = k.match(key);
    if (target) return { platform, store: k.store, target };
  }
  return null;
}

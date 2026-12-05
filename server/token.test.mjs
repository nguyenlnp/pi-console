// The access-token file (WP4): an existing token that other accounts can read is refused, not used. Temp folders only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-console-token-'));
process.env.PI_CONSOLE_DATA = path.join(root, 'data');
const auth = await import('./auth.mjs');
const acl = await import('./acl.mjs');
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('a token readable by other accounts is refused, with the fix in the message', () => {
  const t = auth.loadToken();
  assert.equal(auth.loadToken(), t, 'the token made for this user is used again');
  const file = auth.tokenFile();
  if (process.platform === 'win32') {
    const icacls = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');
    execFileSync(icacls, [file, '/grant', '*S-1-5-32-545:R'], { windowsHide: true, stdio: 'ignore' }); // BUILTIN\Users
    assert.throws(() => auth.loadToken(), /can be opened by other accounts \(BU\).*delete it/);
  } else {
    fs.chmodSync(file, 0o644);
    assert.throws(() => auth.loadToken(), /other users \(mode 644\).*delete it/);
  }
  fs.rmSync(file);
  assert.notEqual(auth.loadToken(), t, 'deleting it gives a new token');
});

test('writePrivateFile makes a file that only this user can open, and never reuses one that exists', () => {
  const f = path.join(root, 'private-test');
  acl.writePrivateFile(f, 'abc\n');
  assert.equal(fs.readFileSync(f, 'utf8'), 'abc\n');
  if (process.platform === 'win32') {
    assert.equal(acl.windowsProblems([f])[f], null);
  } else {
    assert.equal(acl.posixProblem(fs.statSync(f), process.getuid()), null);
  }
  assert.throws(() => acl.writePrivateFile(f, 'other'));
  assert.equal(fs.readFileSync(f, 'utf8'), 'abc\n');
});

test('permissions are read even when PSModulePath lists another PowerShell first', { skip: process.platform !== 'win32' && 'Windows only' }, () => {
  // as when Node is started from PowerShell 7 (GitHub's Windows runners): Windows PowerShell 5.1 then finds
  // PowerShell 7's Microsoft.PowerShell.Security first and cannot load it
  const mods = path.join(root, 'ps7-modules');
  const sec = path.join(mods, 'Microsoft.PowerShell.Security');
  fs.mkdirSync(sec, { recursive: true });
  // like PowerShell 7's own manifest: a low PowerShellVersion, and a .NET Core assembly 5.1 cannot load
  fs.writeFileSync(
    path.join(sec, 'Microsoft.PowerShell.Security.psd1'),
    "@{ ModuleVersion = '7.0.0.0'; PowerShellVersion = '3.0'; CompatiblePSEditions = @('Core'); NestedModules = @('Microsoft.PowerShell.Security.dll'); CmdletsToExport = @('Get-Acl') }\n",
  );
  fs.writeFileSync(path.join(sec, 'Microsoft.PowerShell.Security.dll'), 'not a .NET Framework assembly');
  const f = path.join(root, 'ps7-test');
  const saved = process.env.PSModulePath;
  process.env.PSModulePath = `${mods};${saved ?? ''}`;
  try {
    acl.writePrivateFile(f, 'x');
    assert.equal(acl.windowsProblems([f])[f], null);
  } finally {
    process.env.PSModulePath = saved;
  }
});

test('posixProblem: owner and mode', () => {
  assert.equal(acl.posixProblem({ uid: 501, mode: 0o100600 }, 501), null);
  assert.match(acl.posixProblem({ uid: 0, mode: 0o100600 }, 501), /belongs to another user/);
  assert.match(acl.posixProblem({ uid: 501, mode: 0o100640 }, 501), /mode 640/);
  assert.equal(acl.posixProblem({ uid: 501, mode: 0o40755 }, 501, { dir: true }), null, 'others may list a folder');
  assert.match(acl.posixProblem({ uid: 501, mode: 0o40777 }, 501, { dir: true }), /changed by other users \(mode 777\)/);
});

test('sddlProblem: owned by this user, SYSTEM or Administrators, and open to nobody else', () => {
  const me = 'S-1-5-21-1-2-3-1000';
  const own = `O:${me}G:S-1-5-21-1-2-3-513`;
  assert.equal(acl.sddlProblem(`${own}D:PAI(A;;FA;;;${me})`, me), null);
  assert.equal(acl.sddlProblem(`O:BAG:SYD:PAI(A;;FA;;;${me})(A;;FA;;;SY)(A;;FA;;;BA)(D;;FA;;;WD)`, me), null, 'deny entries only take access away');
  assert.equal(acl.sddlProblem(`${own}D:P`, me), null, 'an empty list lets nobody in');
  assert.equal(acl.sddlProblem(`${own}D:P(A;OICIIO;FA;;;CO)(A;OICI;FA;;;${me})S:AI`, me), null, 'creator owner and an audit part');
  assert.match(acl.sddlProblem(`${own}D:AI(A;;FA;;;${me})(A;ID;0x1200a9;;;BU)`, me), /opened by other accounts \(BU\)/);
  assert.match(acl.sddlProblem(`O:S-1-5-21-9-9-9-1001D:P(A;;FA;;;${me})`, me), /owned by another account/, 'a file another account planted');
  assert.match(acl.sddlProblem(`${own}D:P(XA;;FA;;;${me};(Member_of {SID(BA)}))(A;;FA;;;WD)`, me), /\(WD\)/, 'entries after a conditional one are still read');
  assert.match(acl.sddlProblem(`${own}D:NO_ACCESS_CONTROL`, me), /everyone/);
  assert.match(acl.sddlProblem(`D:P(A;;FA;;;${me})`, me), /owner that could not be read/);
  assert.match(acl.sddlProblem(`${own}D:P(A;;FA;;;${me}`, me), /could not be read/, 'an unclosed entry');
  assert.match(acl.sddlProblem(`${own}D:P(A;;FA;;;${me})junk`, me), /could not be read/, 'anything after the list');
  assert.match(acl.sddlProblem(null, me), /could not be read/);
  const admin = 'S-1-5-21-1-2-3-500';
  assert.equal(acl.sddlProblem('O:LAG:SYD:PAI(A;;FA;;;LA)', admin), null, 'the built-in Administrator appears as LA');
  assert.match(acl.sddlProblem('O:LAG:SYD:PAI(A;;FA;;;LA)', me), /owned by another account \(LA\)/, 'but LA is not anyone else');
});

test('a data folder others can open is reported with the command that fixes it', () => {
  fs.rmSync(auth.tokenFile(), { force: true });
  const dir = process.env.PI_CONSOLE_DATA;
  if (process.platform === 'win32') {
    const icacls = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');
    execFileSync(icacls, [dir, '/grant', '*S-1-5-32-545:(OI)(CI)R'], { windowsHide: true, stdio: 'ignore' });
  } else {
    fs.chmodSync(dir, 0o777);
  }
  auth.loadToken();
  const note = auth.dataDirProblem();
  assert.match(note, /sessions in the trash.*are open to those accounts/);
  const fix = /run: (.*)$/.exec(note)[1].split('  and then: ');
  assert.deepEqual(fix, auth.dataDirFix(dir));
  // as pasted into PowerShell on Windows, where a bare (OI) would be read as an expression
  const shell = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : true;
  for (const cmd of fix) execFileSync(cmd, { shell, windowsHide: true, stdio: 'ignore' });
  fs.rmSync(auth.tokenFile());
  auth.loadToken();
  assert.equal(auth.dataDirProblem(), null, 'running the command makes the folder private');
});

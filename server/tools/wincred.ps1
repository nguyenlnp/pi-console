# Pi Console: read or write a generic credential in Windows Credential Manager.
#   wincred.ps1 get <target>     prints the secret (Pi runs this as a "!command" API key)
#   wincred.ps1 set <target>     stores $env:PI_CONSOLE_SECRET (never taken from the command line)
#   wincred.ps1 delete <target>
param([Parameter(Mandatory)][ValidateSet('get', 'set', 'delete')][string]$Mode, [Parameter(Mandatory)][string]$Target)
$ErrorActionPreference = 'Stop'
Add-Type -Namespace PiConsole -Name Cred -MemberDefinition @'
[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
public struct CREDENTIAL {
  public int Flags; public int Type; public string TargetName; public string Comment;
  public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
  public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
  public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
}
[DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
public static extern bool CredReadW(string target, int type, int flags, out IntPtr cred);
[DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
public static extern bool CredWriteW(ref CREDENTIAL cred, int flags);
[DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
public static extern bool CredDeleteW(string target, int type, int flags);
[DllImport("advapi32.dll")]
public static extern void CredFree(IntPtr cred);
'@
switch ($Mode) {
  'get' {
    $p = [IntPtr]::Zero
    if (-not [PiConsole.Cred]::CredReadW($Target, 1, 0, [ref]$p)) { [Console]::Error.WriteLine("not found: $Target"); exit 1 }
    $c = [Runtime.InteropServices.Marshal]::PtrToStructure($p, [type][PiConsole.Cred+CREDENTIAL])
    $s = [Runtime.InteropServices.Marshal]::PtrToStringUni($c.CredentialBlob, $c.CredentialBlobSize / 2)
    [PiConsole.Cred]::CredFree($p)
    [Console]::Out.Write($s)
  }
  'set' {
    $secret = $env:PI_CONSOLE_SECRET
    if (-not $secret) { [Console]::Error.WriteLine('PI_CONSOLE_SECRET is empty'); exit 2 }
    $bytes = [Text.Encoding]::Unicode.GetBytes($secret)
    $c = New-Object PiConsole.Cred+CREDENTIAL
    $c.Type = 1; $c.TargetName = $Target; $c.UserName = 'pi'; $c.Persist = 2; $c.Comment = 'Pi API key (Pi Console)'
    $c.CredentialBlobSize = $bytes.Length
    $c.CredentialBlob = [Runtime.InteropServices.Marshal]::AllocHGlobal($bytes.Length)
    [Runtime.InteropServices.Marshal]::Copy($bytes, 0, $c.CredentialBlob, $bytes.Length)
    $ok = [PiConsole.Cred]::CredWriteW([ref]$c, 0)
    [Runtime.InteropServices.Marshal]::FreeHGlobal($c.CredentialBlob)
    if (-not $ok) { [Console]::Error.WriteLine('CredWrite failed'); exit 3 }
  }
  'delete' { [void][PiConsole.Cred]::CredDeleteW($Target, 1, 0) }
}

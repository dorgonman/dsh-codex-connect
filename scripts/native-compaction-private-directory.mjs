import { spawnSync } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { join, resolve } from 'node:path'

// Node reports synthetic POSIX permissions on Windows. Restrict only new probe
// directories and check the actual inherited rights before writing any state.
const windowsAcl = `
$ErrorActionPreference = 'Stop'
$path = $env:PROBE_DIRECTORY
$item = Get-Item -LiteralPath $path -Force
if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { exit 1 }
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = Get-Acl -LiteralPath $path
if ($acl.GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid) { exit 1 }
if ($env:PROBE_NEW -eq '1') {
  $acl.SetAccessRuleProtection($true, $false)
  $acl.SetAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
    $sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
  Set-Acl -LiteralPath $path -AclObject $acl
  $acl = Get-Acl -LiteralPath $path
}
$rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
if (!$acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid) { exit 1 }
if ($rules.Count -ne 1 -or $rules[0].IdentityReference -ne $sid -or $rules[0].AccessControlType -ne 'Allow' -or
    $rules[0].FileSystemRights -ne 'FullControl' -or $rules[0].InheritanceFlags -ne 'ContainerInherit, ObjectInherit' -or
    $rules[0].PropagationFlags -ne 'None') { exit 1 }
Write-Output 'private'
`

/** Existing ledgers must already be private. Never repair one on a retry. */
export async function privateProbeDirectory(directory, created) {
  const info = await lstat(directory, { bigint: true })
  if (!info.isDirectory() || info.isSymbolicLink()) return false
  if (process.platform !== 'win32') return (info.mode & 0o077n) === 0n && info.uid === BigInt(process.getuid())
  const system = process.env.SystemRoot
  if (!system) return false
  const result = spawnSync(join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', windowsAcl], {
      windowsHide: true, encoding: 'utf8', timeout: 10_000,
      env: { SystemRoot: system, PROBE_DIRECTORY: resolve(directory), PROBE_NEW: created ? '1' : '0' },
    })
  if (result.status !== 0 || result.stdout.trim() !== 'private') return false
  const actual = await lstat(directory, { bigint: true })
  return actual.isDirectory() && !actual.isSymbolicLink() && actual.dev === info.dev && actual.ino === info.ino
}

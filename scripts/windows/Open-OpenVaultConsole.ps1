#Requires -Version 5.1
<#
.SYNOPSIS
  Open the OpenVault console in your default browser, already signed in.

.DESCRIPTION
  The console only acts with the admin token for a browser that signed in
  once. This script reads the admin token file, makes a sign-in link that
  works for ten minutes, and opens it in your default browser. The browser
  then stays signed in for thirty days.

  The link carries the sign-in code after "#", so it never reaches a server
  log, and the script does not print it.

  The token file is found the same way the console finds it:
  -AdminTokenPath, else $env:OPENVAULT_ADMIN_TOKEN_PATH, else
  <OpenVaultHome>\admin_token, where OpenVaultHome is -OpenVaultHome, else
  $env:OPENVAULT_HOME, else ~\.openvault.

  If other accounts on this computer can read the token file, the script warns
  and prints the icacls command that limits it to you.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\windows\Open-OpenVaultConsole.ps1

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\windows\Open-OpenVaultConsole.ps1 -OpenVaultHome D:\OpenVaultData -Page /keys
#>
param(
  [string]$OpenVaultHome = "",
  [string]$AdminTokenPath = "",
  [string]$ConsoleUrl = "http://127.0.0.1:3010",
  [string]$Page = "/"
)

$ErrorActionPreference = "Stop"

function Resolve-AdminTokenPath {
  if ($AdminTokenPath) { return $AdminTokenPath }
  if ($env:OPENVAULT_ADMIN_TOKEN_PATH) { return $env:OPENVAULT_ADMIN_TOKEN_PATH.Trim() }
  $vaultHome = if ($OpenVaultHome) { $OpenVaultHome }
               elseif ($env:OPENVAULT_HOME) { $env:OPENVAULT_HOME.Trim() }
               else { Join-Path $HOME ".openvault" }
  return Join-Path $vaultHome "admin_token"
}

# Users, Authenticated Users, Everyone: groups that include other accounts.
$BroadReaders = @("S-1-5-32-545", "S-1-5-11", "S-1-1-0")

function Test-TokenFileShared([string]$File) {
  try {
    $acl = Get-Acl -LiteralPath $File
  } catch {
    # exFAT and FAT drives have no permissions to read.
    return $false
  }
  $read = [System.Security.AccessControl.FileSystemRights]::ReadData
  foreach ($rule in $acl.Access) {
    if ($rule.AccessControlType -ne "Allow") { continue }
    if (($rule.FileSystemRights -band $read) -eq 0) { continue }
    try {
      $sid = $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value
    } catch {
      continue
    }
    if ($BroadReaders -contains $sid) { return $true }
  }
  return $false
}

$uri = [Uri]$ConsoleUrl
if ($uri.Host -ne "127.0.0.1") {
  throw "Console sign-in only works at http://127.0.0.1 (for example http://127.0.0.1:3010), not at $($uri.Host)."
}
if (-not $Page.StartsWith("/") -or $Page.StartsWith("//") -or $Page.Contains("\")) { $Page = "/" }

$tokenFile = Resolve-AdminTokenPath
if (-not (Test-Path -LiteralPath $tokenFile)) {
  throw "No admin token file at $tokenFile. Start OpenVault once, or pass -OpenVaultHome."
}
if (Test-TokenFileShared $tokenFile) {
  Write-Warning "Other accounts on this computer can read $tokenFile. To limit it to you, run:"
  Write-Warning "  icacls `"$tokenFile`" /inheritance:r /grant:r `"$($env:USERDOMAIN)\$($env:USERNAME):(R,W)`" `"*S-1-5-18:(F)`" `"*S-1-5-32-544:(F)`""
}
$token = (Get-Content -LiteralPath $tokenFile -Raw).Trim()
if (-not $token) { throw "The admin token file at $tokenFile is empty." }

# Same code as apps/web/src/server/authz/consoleSession.ts mintLoginCode:
# "<unix seconds>.<hex HMAC-SHA256(token, 'openvault-console-login:v1:' + seconds)>".
$ts = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
$hmac = New-Object System.Security.Cryptography.HMACSHA256 (,[Text.Encoding]::UTF8.GetBytes($token))
try {
  $digest = $hmac.ComputeHash([Text.Encoding]::UTF8.GetBytes("openvault-console-login:v1:$ts"))
} finally {
  $hmac.Dispose()
}
$hex = -join ($digest | ForEach-Object { $_.ToString("x2") })
$token = $null

$base = $ConsoleUrl.TrimEnd("/")
$next = [Uri]::EscapeDataString($Page)
Start-Process "$base/signin#code=$ts.$hex&next=$next"
Write-Host "Opened the sign-in link in your default browser. It works for 10 minutes."

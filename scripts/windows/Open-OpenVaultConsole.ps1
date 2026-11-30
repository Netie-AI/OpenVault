#Requires -Version 5.1
<#
.SYNOPSIS
  Sign this computer's browser in to the OpenVault console, then open it.

.DESCRIPTION
  The console only acts with the admin token for a browser that signed in
  once. This script reads the admin token file (only your Windows account can
  read it), makes a sign-in link that works for ten minutes, and opens it in
  your default browser. The browser then stays signed in for thirty days.

  Nothing is printed: the link is a short-lived credential.

  The token file is found the same way the console finds it:
  -AdminTokenPath, else $env:OPENVAULT_ADMIN_TOKEN_PATH, else
  <OpenVaultHome>\admin_token, where OpenVaultHome is -OpenVaultHome, else
  $env:OPENVAULT_HOME, else ~\.openvault.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\windows\Open-OpenVaultConsole.ps1 -OpenVaultHome C:\netie-run\openvault-home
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

$uri = [Uri]$ConsoleUrl
if (@("127.0.0.1", "localhost", "[::1]") -notcontains $uri.Host) {
  throw "Console sign-in only works on this computer (127.0.0.1 or localhost)."
}
if (-not $Page.StartsWith("/") -or $Page.StartsWith("//")) { $Page = "/" }

$tokenFile = Resolve-AdminTokenPath
if (-not (Test-Path -LiteralPath $tokenFile)) {
  throw "No admin token file at $tokenFile. Start OpenVault once, or pass -OpenVaultHome."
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
Start-Process "$base/console/login?code=$ts.$hex&next=$next"
Write-Host "Opened the OpenVault console. This browser is now signed in for 30 days."

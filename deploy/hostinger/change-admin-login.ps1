# Changes a CRM login's email and password in the Neon database used by
# crm.deepshitech.online. Signs out all of that user's existing sessions.
#
# Run from the project folder in your own PowerShell window:
#   powershell -ExecutionPolicy Bypass -File deploy\hostinger\change-admin-login.ps1 -CurrentEmail old@example.com -NewEmail new@example.com
# Leave out -NewEmail to change only the password.
#
# Reads the Neon owner connection from the git-ignored .env.hostinger.
# Asks for the new password with hidden input; it is never shown, saved or logged.
# Runs under Node 22 (via npx) because argon2 crashes under Node 20 on this PC.
param(
  [Parameter(Mandatory = $true)][string]$CurrentEmail,
  [string]$NewEmail = ''
)
$ErrorActionPreference = 'Stop'
Set-Location (Resolve-Path "$PSScriptRoot\..\..")

$line = Get-Content .env.hostinger | Where-Object { $_ -match '^DATABASE_URL_UNPOOLED=' } | Select-Object -Last 1
if (-not $line) { throw 'DATABASE_URL_UNPOOLED not found in .env.hostinger. Run: neon env pull --file .env.hostinger' }
$url = ($line -replace '^DATABASE_URL_UNPOOLED=', '').Trim('"')
$url = $url -replace 'channel_binding=[^&]*&?', '' -replace '[?&]$', ''
$url = $url -replace 'sslmode=require', 'sslmode=verify-full'

function ConvertTo-PlainText([Security.SecureString]$s) {
  $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
  try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
}
$p1 = ConvertTo-PlainText (Read-Host 'New password (12-128 characters)' -AsSecureString)
$p2 = ConvertTo-PlainText (Read-Host 'Repeat new password' -AsSecureString)
if ($p1 -ne $p2) { throw 'Passwords do not match.' }

try {
  $env:MIGRATION_DATABASE_URL = $url
  $env:CURRENT_EMAIL = $CurrentEmail
  $env:NEW_EMAIL = $NewEmail
  $env:NEW_PASSWORD = $p1
  npx -y node@22 scripts/change-admin-login.mjs
  if ($LASTEXITCODE -ne 0) { throw 'Login change failed (see message above).' }
  Write-Host 'Sign in at https://crm.deepshitech.online with the new details.'
}
finally {
  'MIGRATION_DATABASE_URL', 'CURRENT_EMAIL', 'NEW_EMAIL', 'NEW_PASSWORD' |
    ForEach-Object { Remove-Item "env:$_" -ErrorAction SilentlyContinue }
  $p1 = $null; $p2 = $null
}

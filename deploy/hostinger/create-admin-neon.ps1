# Creates the institute and its first admin login in the Neon database used by
# the Hostinger web-hosting deployment (crm.deepshitech.online).
#
# Run from the project folder in your own PowerShell window:
#   powershell -ExecutionPolicy Bypass -File deploy\hostinger\create-admin-neon.ps1 -InstituteName "My Institute" -AdminEmail admin@example.com
#
# Reads the Neon owner connection from the git-ignored .env.hostinger.
# Asks for the password with hidden input; it is never shown, saved or logged.
# Runs under Node 22 (via npx) because argon2 crashes under Node 20 on this PC.
param(
  [Parameter(Mandatory = $true)][string]$InstituteName,
  [Parameter(Mandatory = $true)][string]$AdminEmail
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
$p1 = ConvertTo-PlainText (Read-Host 'Admin password (12-128 characters)' -AsSecureString)
$p2 = ConvertTo-PlainText (Read-Host 'Repeat password' -AsSecureString)
if ($p1 -ne $p2) { throw 'Passwords do not match.' }

try {
  $env:MIGRATION_DATABASE_URL = $url
  $env:INSTITUTE_NAME = $InstituteName
  $id = (npx -y node@22 scripts/create-institute.mjs | Select-Object -Last 1).Trim()
  if ($LASTEXITCODE -ne 0 -or $id -notmatch '^[0-9a-f-]{36}$') { throw 'Could not create the institute.' }
  Write-Host "Institute '$InstituteName' id: $id"

  $env:BOOTSTRAP_ADMIN_INSTITUTE_ID = $id
  $env:BOOTSTRAP_ADMIN_EMAIL = $AdminEmail
  $env:BOOTSTRAP_ADMIN_PASSWORD = $p1
  npx -y node@22 scripts/bootstrap-admin.mjs
  if ($LASTEXITCODE -ne 0) { throw 'Admin creation failed (see message above).' }
  Write-Host "Done. Sign in at https://crm.deepshitech.online with $AdminEmail"
}
finally {
  'MIGRATION_DATABASE_URL', 'INSTITUTE_NAME', 'BOOTSTRAP_ADMIN_INSTITUTE_ID', 'BOOTSTRAP_ADMIN_EMAIL', 'BOOTSTRAP_ADMIN_PASSWORD' |
    ForEach-Object { Remove-Item "env:$_" -ErrorAction SilentlyContinue }
  $p1 = $null; $p2 = $null
}

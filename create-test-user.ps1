# Create a test admin user for Institute A
# This is a one-time setup script

$env:DATABASE_URL = "postgres://app_user:change_me@127.0.0.1:55432/postgres"
$env:AUTH_DATABASE_URL = Get-Content .env | Select-String "^AUTH_DATABASE_URL=" | ForEach-Object { $_ -replace "^AUTH_DATABASE_URL=", "" }
$env:BOOTSTRAP_ADMIN_EMAIL = "admin@crm.test"
$env:BOOTSTRAP_ADMIN_PASSWORD = "TestPassword123!"
$env:BOOTSTRAP_ADMIN_INSTITUTE_ID = "11111111-1111-1111-1111-111111111111"

Write-Host "Creating test admin user..." -ForegroundColor Cyan
Write-Host "Email: admin@crm.test" -ForegroundColor Green
Write-Host "Password: TestPassword123!" -ForegroundColor Green
Write-Host "Institute: Institute A" -ForegroundColor Green
Write-Host ""

node --env-file=.env scripts/bootstrap-admin.mjs

$env:BOOTSTRAP_ADMIN_PASSWORD = ""

Write-Host ""
Write-Host "✅ Test user created!" -ForegroundColor Green
Write-Host ""
Write-Host "Login credentials:" -ForegroundColor Yellow
Write-Host "  Email:    admin@crm.test" -ForegroundColor White
Write-Host "  Password: TestPassword123!" -ForegroundColor White
Write-Host ""
Write-Host "Open http://localhost:3000 to login" -ForegroundColor Cyan

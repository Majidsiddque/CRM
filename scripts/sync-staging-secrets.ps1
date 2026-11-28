param(
  [string]$EnvPath = (Join-Path (Get-Location) '.env'),
  [string]$Region = 'ap-southeast-2'
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $EnvPath)) {
  throw "Environment file not found: $EnvPath"
}

$values = @{}
foreach ($line in [System.IO.File]::ReadAllLines((Resolve-Path -LiteralPath $EnvPath))) {
  if ($line -match '^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') {
    $value = $Matches[2].Trim()
    if (($value.StartsWith('"') -and $value.EndsWith('"')) -or
        ($value.StartsWith("'") -and $value.EndsWith("'"))) {
      $value = $value.Substring(1, $value.Length - 2)
    }
    $values[$Matches[1]] = $value
  }
}

$mapping = @(
  @{ Key = 'OPS_TOKEN'; Secret = 'crm-staging/ops-token' },
  @{ Key = 'RAZORPAY_KEY_ID'; Secret = 'crm-staging/razorpay-key-id' },
  @{ Key = 'RAZORPAY_KEY_SECRET'; Secret = 'crm-staging/razorpay-key-secret' },
  @{ Key = 'RAZORPAY_WEBHOOK_SECRET'; Secret = 'crm-staging/razorpay-webhook-secret' }
)

foreach ($item in $mapping) {
  if (-not $values[$item.Key]) {
    throw "Missing required setting $($item.Key) in the environment file."
  }
}
if (-not $values['RAZORPAY_KEY_ID'].StartsWith('rzp_test_')) {
  throw 'Refusing to upload Razorpay credentials unless RAZORPAY_KEY_ID is TEST mode.'
}

$tempDirectory = Join-Path $env:TEMP ("crm-staging-secrets-" + [guid]::NewGuid().ToString('N'))
$resolvedTempDirectory = [System.IO.Path]::GetFullPath($tempDirectory)
$resolvedTempRoot = [System.IO.Path]::GetFullPath($env:TEMP).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
if (-not $resolvedTempDirectory.StartsWith($resolvedTempRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
  throw 'Temporary secret directory resolved outside the system temp folder.'
}
New-Item -ItemType Directory -Path $tempDirectory | Out-Null
try {
  foreach ($item in $mapping) {
    $tempFile = Join-Path $tempDirectory ([guid]::NewGuid().ToString('N') + '.txt')
    [System.IO.File]::WriteAllText($tempFile, $values[$item.Key], [System.Text.UTF8Encoding]::new($false))
    $awsResult = & aws secretsmanager put-secret-value `
      --secret-id $item.Secret `
      --secret-string "file://$tempFile" `
      --region $Region 2>&1
    if ($LASTEXITCODE -ne 0) {
      throw "Failed to update Secrets Manager entry $($item.Secret): $($awsResult -join ' ')"
    }
    Remove-Item -LiteralPath $tempFile -Force
    Write-Output "Updated Secrets Manager entry: $($item.Secret)"
  }
}
finally {
  if ((Test-Path -LiteralPath $resolvedTempDirectory) -and $resolvedTempDirectory.StartsWith($resolvedTempRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
    Remove-Item -LiteralPath $resolvedTempDirectory -Recurse -Force
  }
}

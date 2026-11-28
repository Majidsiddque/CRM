param(
  [string]$Region = 'ap-southeast-2',
  [string]$Name = 'crm-staging',
  [string]$PaymentId = '',
  [string]$InstituteId = ''
)

$ErrorActionPreference = 'Stop'
if ([bool]$PaymentId -ne [bool]$InstituteId) {
  throw 'Provide both PaymentId and InstituteId, or neither.'
}

$networkJson = & aws ecs describe-services --cluster $Name --services "$Name-backend" `
  --region $Region --query 'services[0].networkConfiguration.awsvpcConfiguration' --output json
if ($LASTEXITCODE -ne 0) { throw 'Could not read ECS service network settings.' }
$network = $networkJson | ConvertFrom-Json
$subnets = $network.subnets -join ','
$securityGroups = $network.securityGroups -join ','
$assignPublicIp = $network.assignPublicIp
$overrides = @{
  containerOverrides = @(@{
    name = 'backend'
    command = @('node', 'dist/staging-report.js')
    environment = @(
      if ($PaymentId) { @{ name = 'STAGING_REPORT_PAYMENT_ID'; value = $PaymentId } }
      if ($InstituteId) { @{ name = 'STAGING_REPORT_INSTITUTE_ID'; value = $InstituteId } }
    )
  })
} | ConvertTo-Json -Depth 8

$overridesPath = Join-Path $env:TEMP ("crm-report-overrides-" + [guid]::NewGuid().ToString('N') + '.json')
[System.IO.File]::WriteAllText($overridesPath, $overrides, [System.Text.UTF8Encoding]::new($false))
try {
  $networkConfig = "awsvpcConfiguration={subnets=[$subnets],securityGroups=[$securityGroups],assignPublicIp=$assignPublicIp}"
  $runJson = & aws ecs run-task --cluster $Name --launch-type FARGATE `
    --task-definition "$Name-backend" --network-configuration $networkConfig `
    --overrides "file://$overridesPath" --region $Region --output json
  if ($LASTEXITCODE -ne 0) { throw 'ECS could not start the read-only staging report task.' }
  $run = $runJson | ConvertFrom-Json
  if (-not $run.tasks -or $run.failures) {
    $run.failures | ConvertTo-Json -Depth 5 | Write-Output
    throw 'ECS returned no report task.'
  }
  $taskArn = $run.tasks[0].taskArn
  Write-Output "Report task: $taskArn"
  & aws ecs wait tasks-stopped --cluster $Name --tasks $taskArn --region $Region
  if ($LASTEXITCODE -ne 0) { throw 'Timed out waiting for the report task.' }
  $detailsJson = & aws ecs describe-tasks --cluster $Name --tasks $taskArn --region $Region `
    --query 'tasks[0].{exitCode:containers[0].exitCode,logStream:containers[0].logStreamName,reason:stoppedReason}' --output json
  if ($LASTEXITCODE -ne 0) { throw 'Could not inspect the report task.' }
  $details = $detailsJson | ConvertFrom-Json
  Write-Output "Report task exit code: $($details.exitCode)"
  if (-not $details.logStream) { throw "Report task stopped without a log stream: $($details.reason)" }
  & aws logs get-log-events --log-group-name "/ecs/$Name-backend" --log-stream-name $details.logStream `
    --region $Region --query 'events[].message' --output text
  if ($LASTEXITCODE -ne 0) { throw 'Could not read the staging report output.' }
  if ($details.exitCode -ne 0) { throw "Report task failed: $($details.reason)" }
}
finally {
  if (Test-Path -LiteralPath $overridesPath) { Remove-Item -LiteralPath $overridesPath -Force }
}

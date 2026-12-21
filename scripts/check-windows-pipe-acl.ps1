param(
  [string]$StatePath = (Join-Path $env:LOCALAPPDATA 'OrcaQQWeChatBridge\pipe.json'),
  [string]$PipePath,
  [ValidateRange(0, 300)][int]$WaitSeconds = 0,
  [switch]$SelfTestOnly
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'windows-pipe-acl.ps1')

$sid = Get-OrcaCurrentSid
foreach ($mask in @('FA', 'GA')) {
  $descriptor = [System.Security.AccessControl.RawSecurityDescriptor]::new("O:${sid}D:P(A;;${mask};;;${sid})")
  Assert-OrcaPrivateDacl $descriptor $sid 'Self-test'
}

$invalid = [ordered]@{
  'extra SYSTEM and Administrators ACEs' = "O:${sid}D:P(A;;FA;;;${sid})(A;;FA;;;SY)(A;;FA;;;BA)"
  'foreign SID only' = "O:${sid}D:P(A;;FA;;;WD)"
  'deny ACE' = "O:${sid}D:P(D;;FA;;;${sid})"
  'inherited ACE' = "O:${sid}D:P(A;ID;FA;;;${sid})"
  'missing rights' = "O:${sid}D:P(A;;FR;;;${sid})"
  'extra rights' = "O:${sid}D:P(A;;0x11f01ff;;;${sid})"
  'unprotected DACL' = "O:${sid}D:(A;;FA;;;${sid})"
  'empty DACL' = "O:${sid}D:P"
  'missing owner' = "D:P(A;;FA;;;${sid})"
}
foreach ($case in $invalid.GetEnumerator()) {
  $descriptor = [System.Security.AccessControl.RawSecurityDescriptor]::new($case.Value)
  try {
    Assert-OrcaPrivateDacl $descriptor $sid 'Self-test'
  } catch {
    if ($_.Exception.Message -notlike 'Self-test DACL verification failed:*') { throw }
    continue
  }
  throw "Self-test accepted $($case.Key)"
}
Write-Host 'PASS: accepted FA and GA and rejected descriptors with unexpected ACEs, rights, owner or protection.'
if ($SelfTestOnly) { return }
Initialize-OrcaPipeSecurity

if ($WaitSeconds -gt 0) {
  if (Test-Path -LiteralPath $StatePath) {
    throw 'pipe.json already exists. Stop the worker before starting the publication check.'
  }
  Write-Host 'Waiting for publication. Start the worker now.'
  $elapsed = [System.Diagnostics.Stopwatch]::StartNew()
  while (-not (Test-Path -LiteralPath $StatePath)) {
    if ($elapsed.Elapsed.TotalSeconds -ge $WaitSeconds) { throw 'pipe.json was not published before the deadline' }
    Start-Sleep -Milliseconds 50
  }
}

# Treat the first visible record as final. ACL errors must fail the check immediately.
Assert-OrcaPrivatePipeState $StatePath $sid
$state = Get-Content -LiteralPath $StatePath -Raw | ConvertFrom-Json
$id = [Guid]::Empty
if ($state.id -isnot [string] -or -not [Guid]::TryParseExact($state.id, 'D', [ref]$id)) {
  throw 'pipe.json has no valid pipe id'
}
$publishedPipe = "\\.\pipe\orca-qq-wechat-bridge-$id"
if ($PipePath -and $PipePath -ne $publishedPipe) { throw 'Pipe path does not match pipe.json' }
Assert-OrcaPrivatePipe $publishedPipe
Write-Host 'PASS: pipe.json and the published kernel pipe are protected and grant full access only to the current user.'

<#
  Restore a backup made by backup-mongo.ps1 / backup-mongo.sh. DESTRUCTIVE with -Drop: target collections are replaced.

    $env:MONGO_URI = "mongodb://127.0.0.1:27081/dexter_erp?replicaSet=rs0&directConnection=true"
    powershell -File scripts\restore-mongo.ps1 -Archive backups\dexter-erp-20261126T021500Z.archive.gz -ToDb dexter_erp_restore_test

  -Drop      drop each collection before restoring it
  -Yes       skip the confirmation prompt
  -FromDb    database inside the archive (default dexter_erp)
  -ToDb      restore into another database (restore drills)
#>
param(
  [Parameter(Mandatory = $true)][string]$Archive,
  [string]$MongoUri = $env:MONGO_URI,
  [switch]$Drop,
  [switch]$Yes,
  [string]$FromDb = 'dexter_erp',
  [string]$ToDb = ''
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath $Archive)) { throw "Archive not found: $Archive" }
if (-not $MongoUri) { throw 'MONGO_URI is required (-MongoUri or $env:MONGO_URI)' }
if (-not (Get-Command mongorestore -ErrorAction SilentlyContinue)) { throw 'mongorestore not found (install MongoDB Database Tools)' }

$sumFile = "$Archive.sha256"
if (Test-Path -LiteralPath $sumFile) {
  $expected = ((Get-Content $sumFile -TotalCount 1) -split '\s+')[0].ToLower()
  $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $Archive).Hash.ToLower()
  if ($expected -ne $actual) { throw 'Checksum mismatch - refusing to restore' }
  Write-Output 'checksum OK'
}

$targetHost = ($MongoUri -replace '^[a-z+]+://([^@/]*@)?([^/?]+).*$', '$2')
$db = if ($ToDb) { $ToDb } else { $FromDb }
Write-Output "Restore $Archive -> host $targetHost, db $db$(if ($Drop) { ' (DROP existing collections)' })"
if (-not $Yes) {
  $answer = Read-Host 'Type RESTORE to continue'
  if ($answer -ne 'RESTORE') { throw 'aborted' }
}

$restoreArgs = @("--uri=$MongoUri", "--archive=$Archive", '--gzip')
if ($Drop) { $restoreArgs += '--drop' }
if ($ToDb) { $restoreArgs += @("--nsFrom=$FromDb.*", "--nsTo=$ToDb.*") }
& mongorestore @restoreArgs
if ($LASTEXITCODE -ne 0) { throw "mongorestore failed with exit code $LASTEXITCODE" }
Write-Output 'restore finished'

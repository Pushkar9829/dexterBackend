<#
  MongoDB backup with retention (Windows / PowerShell 5.1+): one gzip archive per run, old archives pruned.

    $env:MONGO_URI = "mongodb+srv://backup-user:***@cluster.example.mongodb.net/dexter_erp"
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\backup-mongo.ps1 -BackupDir D:\backups\dexter -RetentionDays 14

  -MongoUri        defaults to $env:MONGO_URI, else MONGO_URI from .env in the current folder
  -BackupDir       default .\backups
  -RetentionDays   delete archives older than N days (default 14)
  -S3Uri           optional s3://bucket/prefix (copies with the AWS CLI)
  Schedule with Task Scheduler (daily). Requires MongoDB Database Tools (mongodump.exe) on PATH.
#>
param(
  [string]$MongoUri = $env:MONGO_URI,
  [string]$BackupDir = ".\backups",
  [ValidateRange(0, 3650)][int]$RetentionDays = 14,
  [string]$S3Uri = $env:BACKUP_S3_URI
)
$ErrorActionPreference = 'Stop'

if (-not $MongoUri -and (Test-Path .env)) {
  $line = Get-Content .env | Where-Object { $_ -match '^MONGO_URI=' } | Select-Object -First 1
  if ($line) { $MongoUri = ($line -replace '^MONGO_URI=', '').Trim('"') }
}
if (-not $MongoUri) { throw 'MONGO_URI is required (-MongoUri or $env:MONGO_URI)' }
if (-not (Get-Command mongodump -ErrorAction SilentlyContinue)) { throw 'mongodump not found (install MongoDB Database Tools)' }

New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null
$stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ')
$file = Join-Path $BackupDir "dexter-erp-$stamp.archive.gz"

Write-Output "[$((Get-Date).ToString('s'))] backup -> $file"
& mongodump "--uri=$MongoUri" "--archive=$file" --gzip --quiet
if ($LASTEXITCODE -ne 0) { throw "mongodump failed with exit code $LASTEXITCODE" }
$hash = (Get-FileHash -Algorithm SHA256 -Path $file).Hash.ToLower()
"$hash  $(Split-Path $file -Leaf)" | Out-File -Encoding ascii "$file.sha256"
Write-Output ("[{0}] done ({1:N1} MB, sha256 {2})" -f (Get-Date).ToString('s'), ((Get-Item $file).Length / 1MB), $hash)

if ($S3Uri) {
  if (-not (Get-Command aws -ErrorAction SilentlyContinue)) { throw 'aws CLI not found - cannot copy to S3' }
  & aws s3 cp $file "$($S3Uri.TrimEnd('/'))/$(Split-Path $file -Leaf)" --only-show-errors
  & aws s3 cp "$file.sha256" "$($S3Uri.TrimEnd('/'))/$(Split-Path $file -Leaf).sha256" --only-show-errors
  Write-Output "copied to $S3Uri"
}

$cutoff = (Get-Date).AddDays(-$RetentionDays)
$old = Get-ChildItem -Path $BackupDir -Filter 'dexter-erp-*.archive.gz' -File | Where-Object { $_.LastWriteTime -lt $cutoff }
foreach ($o in $old) {
  Remove-Item -LiteralPath $o.FullName -Force
  Remove-Item -LiteralPath "$($o.FullName).sha256" -Force -ErrorAction SilentlyContinue
}
Write-Output "retention $RetentionDays d: pruned $(@($old).Count) archive(s)"

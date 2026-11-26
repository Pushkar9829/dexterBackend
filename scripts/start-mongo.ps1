# Starts a private single-node replica set for local development (transactions need a replica set).
#   powershell -ExecutionPolicy Bypass -File scripts/start-mongo.ps1 [-Port 27081]
# Data: backend/.data/db   Log: backend/.data/mongod.log   (both gitignored)
param(
  [int]$Port = 27081,
  [string]$Mongod = 'C:\Program Files\MongoDB\Server\8.3\bin\mongod.exe'
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$dbPath = Join-Path $root '.data\db'
$logPath = Join-Path $root '.data\mongod.log'
New-Item -ItemType Directory -Force -Path $dbPath | Out-Null

if (-not (Test-Path $Mongod)) { throw "mongod not found at $Mongod (pass -Mongod <path>)" }

$busy = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if ($busy) {
  $owner = Get-Process -Id $busy[0].OwningProcess -ErrorAction SilentlyContinue
  if ($owner -and $owner.Path -eq $Mongod -and (Test-Path (Join-Path $dbPath 'mongod.lock')) -and ((Get-Item (Join-Path $dbPath 'mongod.lock')).Length -gt 0)) {
    Write-Host "mongod already running on port $Port (pid $($owner.Id))."
  } else {
    throw "Port $Port is in use by another process ($($owner.ProcessName)). Use -Port <free port> and update MONGO_URI."
  }
} else {
  $args = @('--port', "$Port", '--bind_ip', '127.0.0.1', '--replSet', 'rs0', '--dbpath', "`"$dbPath`"", '--logpath', "`"$logPath`"", '--logappend')
  $p = Start-Process -FilePath $Mongod -ArgumentList $args -WindowStyle Hidden -PassThru
  Set-Content -Path (Join-Path $root '.data\mongod.pid') -Value $p.Id
  Write-Host "Started mongod pid $($p.Id) on 127.0.0.1:$Port (replSet rs0)."
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 500
    if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) { break }
  }
}

# one-time replica set initiation (idempotent)
Push-Location $root
try {
  node scripts/init-replset.mjs $Port
} finally {
  Pop-Location
}

# Stops the local dev mongod started by start-mongo.ps1 (clean shutdown via the admin command).
param([int]$Port = 27081)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
  node -e "const {MongoClient}=require('mongodb');(async()=>{const c=new MongoClient('mongodb://127.0.0.1:$Port/?directConnection=true',{serverSelectionTimeoutMS:5000});await c.connect();try{await c.db('admin').command({shutdown:1})}catch(e){};console.log('mongod on port $Port stopped.');process.exit(0)})().catch(e=>{console.error(e.message);process.exit(1)})"
} finally {
  Pop-Location
}
$pidFile = Join-Path $root '.data\mongod.pid'
if (Test-Path $pidFile) { Remove-Item $pidFile -Force }

<#
.SYNOPSIS
  Manually deploy a committed git ref to Railway (fallback; normally merges to main deploy via GitHub).

.DESCRIPTION
  Railway builds the root Dockerfile, which compiles the Flutter web app and the Node server
  together, so this script only has to upload a clean copy of the repo at -Ref:
    1. git archive of -Ref into a temp folder (never your working tree, so uncommitted
       changes and local databases are not deployed)
    2. railway up from that folder
    3. removes the temp folder

  Requires the Railway service's Root Directory to be the repo root (empty). Service settings
  live in .railway/railway.ts (preview: `railway config plan`, apply: `railway config apply`).

.EXAMPLE
  ./scripts/deploy-railway.ps1                  # deploy origin/main
  ./scripts/deploy-railway.ps1 -Ref 3e0cb48     # deploy a specific commit (e.g. a rollback)
  ./scripts/deploy-railway.ps1 -DryRun          # stage only, no upload
#>
param(
  [string]$Ref = 'origin/main',
  [string]$Project = '3dd10394-2420-4e2e-a99f-5d407b8867d1',  # rx-savings-watch
  [string]$Environment = 'production',
  [string]$Service = 'rx-savings-server',
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$repo = (git rev-parse --show-toplevel).Trim()
Set-Location $repo

if ($Ref -like 'origin/*') { git fetch --quiet origin }
$sha = (git rev-parse --short "$Ref^{commit}").Trim()
Write-Host "Deploying $Ref ($sha) -> $Service [$Environment]"

$tmp = Join-Path ([IO.Path]::GetTempPath()) "rx-deploy-$sha-$([DateTime]::UtcNow.ToString('yyyyMMddHHmmss'))"

try {
  New-Item -ItemType Directory -Force $tmp | Out-Null
  git archive --output (Join-Path $tmp 'src.tar') $sha
  if ($LASTEXITCODE -ne 0) { throw "git archive failed" }
  tar -x -f (Join-Path $tmp 'src.tar') -C $tmp
  if ($LASTEXITCODE -ne 0) { throw "extracting archive failed" }
  Remove-Item (Join-Path $tmp 'src.tar')

  foreach ($f in 'Dockerfile', '.dockerignore') {
    if (-not (Test-Path (Join-Path $tmp $f))) { throw "$f missing at $sha; this ref predates GitHub deploys" }
  }
  Write-Host "Staged repo at $sha -> $tmp"

  if ($DryRun) {
    Write-Host 'Dry run: not uploading. Stage folder kept for inspection.'
    $tmp = $null  # keep it
    return
  }

  Push-Location $tmp
  try {
    railway up --project $Project --environment $Environment --service $Service --ci
    if ($LASTEXITCODE -ne 0) { throw "railway up failed" }
  } finally { Pop-Location }

  Write-Host "Deployed $sha. Check: https://rx.dangling-dice-studios.com/ should return 200."
} finally {
  if ($tmp -and (Test-Path $tmp)) { Remove-Item -Recurse -Force $tmp }
}

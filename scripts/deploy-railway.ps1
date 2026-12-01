<#
.SYNOPSIS
  Deploy the server AND the Flutter web app to Railway from a committed git ref.

.DESCRIPTION
  `railway up` uploads the working directory but skips gitignored files. The built web
  app (server/public/*) is gitignored, so a plain `railway up` ships an empty /app/public
  and the homepage returns 500 (ENOENT /app/public/index.html).

  This script builds from a clean checkout of -Ref (never your working tree, so
  uncommitted changes are not deployed):
    1. git worktree of -Ref in a temp folder
    2. flutter pub get + flutter build web --release in app/
    3. stages <temp>/stage/server = server/ at -Ref + app/build/web copied into server/public
       (the Railway service's root directory is `server`, so the upload must contain server/)
    4. railway up from the stage folder
    5. removes the temp folder

.EXAMPLE
  ./scripts/deploy-railway.ps1                  # deploy origin/main
  ./scripts/deploy-railway.ps1 -Ref 3e0cb48     # deploy a specific commit
  ./scripts/deploy-railway.ps1 -DryRun          # build and stage only, no upload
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
$worktree = Join-Path $tmp 'src'
$stage = Join-Path $tmp 'stage'
$stageServer = Join-Path $stage 'server'

try {
  git worktree add --quiet --detach $worktree $sha
  if ($LASTEXITCODE -ne 0) { throw "git worktree add failed" }

  Push-Location (Join-Path $worktree 'app')
  try {
    flutter pub get
    if ($LASTEXITCODE -ne 0) { throw "flutter pub get failed" }
    flutter build web --release
    if ($LASTEXITCODE -ne 0) { throw "flutter build web failed" }
  } finally { Pop-Location }

  New-Item -ItemType Directory -Force $stageServer | Out-Null
  git archive $sha server | tar -x -C $stage
  if ($LASTEXITCODE -ne 0) { throw "git archive of server/ failed" }
  Copy-Item -Recurse -Force (Join-Path $worktree 'app/build/web/*') (Join-Path $stageServer 'public')

  $index = Join-Path $stageServer 'public/index.html'
  if (-not (Test-Path $index)) { throw "web build missing: $index" }
  $files = (Get-ChildItem -Recurse -File (Join-Path $stageServer 'public')).Count
  Write-Host "Staged server/ at $sha with $files web files in public/ -> $stage"

  if ($DryRun) {
    Write-Host 'Dry run: not uploading. Stage folder kept for inspection.'
    $tmp = $null  # keep it
    return
  }

  Push-Location $stage
  try {
    railway up --project $Project --environment $Environment --service $Service --ci
    if ($LASTEXITCODE -ne 0) { throw "railway up failed" }
  } finally { Pop-Location }

  Write-Host "Deployed $sha. Check: https://rx.dangling-dice-studios.com/ should return 200."
} finally {
  if (Test-Path $worktree) { git worktree remove --force $worktree | Out-Null }
  if ($tmp -and (Test-Path $tmp)) { Remove-Item -Recurse -Force $tmp }
}

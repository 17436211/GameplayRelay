# GameplayRelay launcher. Does not change execution policy or install dependencies.
$ErrorActionPreference = 'Stop'
$bundledNode = Join-Path $PSScriptRoot 'runtime\node.exe'
$entryPoint = Join-Path $PSScriptRoot 'dist\cli.js'
if (-not (Test-Path -LiteralPath $entryPoint)) {
    throw 'GameplayRelay CLI is missing. Extract the complete portable package, or build the source checkout.'
}
if (Test-Path -LiteralPath $bundledNode) {
    $relayNode = $bundledNode
} elseif (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'manifest.json')) {
    throw 'The portable Node runtime is missing. Extract the complete package again.'
} elseif ($env:GAMEPLAY_RELAY_NODE) {
    $relayNode = $env:GAMEPLAY_RELAY_NODE
} else {
    $relayNode = (Get-Command node -ErrorAction Stop).Source
}
$nodeVersion = & $relayNode --version
if ($LASTEXITCODE -ne 0 -or $nodeVersion -notmatch '^v(\d+)\.' -or [int]$Matches[1] -lt 24) {
    throw 'GameplayRelay requires Node.js 24 or newer.'
}
# Windows PowerShell 5.1 must preserve UTF-8 JSON passed through redirected stdout.
$previousConsoleEncoding = [Console]::OutputEncoding
$previousPipelineEncoding = $OutputEncoding
try {
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
    $OutputEncoding = [Console]::OutputEncoding
    & $relayNode $entryPoint @args
    $relayExitCode = $LASTEXITCODE
} finally {
    [Console]::OutputEncoding = $previousConsoleEncoding
    $OutputEncoding = $previousPipelineEncoding
}
exit $relayExitCode

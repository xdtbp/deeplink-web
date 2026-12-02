$ErrorActionPreference = 'SilentlyContinue'

$webPort = 8080
if ($env:WEB_PORT) { $webPort = [int]$env:WEB_PORT }
if ($env:PORT) { $webPort = [int]$env:PORT }

$relayPort = 8443
if ($env:RELAY_PORT) { $relayPort = [int]$env:RELAY_PORT }

# 只关闭本项目的 node 进程（server/server.mjs、relay/src/server.mjs），
# 不误伤同一端口上的其他服务。
$pids = @()
foreach ($port in @($webPort, $relayPort)) {
  foreach ($connection in (Get-NetTCPConnection -LocalPort $port -State Listen)) {
    $ownerId = $connection.OwningProcess
    $process = Get-CimInstance Win32_Process -Filter "ProcessId = $ownerId"
    if ($process.Name -eq 'node.exe' -and $process.CommandLine -match 'server[\\/]server\.mjs|relay[\\/]src[\\/]server\.mjs') {
      $pids += $ownerId
    }
  }
}
$pids = $pids | Sort-Object -Unique

if ($pids.Count -eq 0) {
  Write-Host "No deeplink-web node service found on ports $webPort / $relayPort."
  exit 0
}

foreach ($processId in $pids) {
  Stop-Process -Id $processId -Force
  Write-Host "Stopped deeplink-web node process $processId"
}

Write-Host "deeplink-web stopped."

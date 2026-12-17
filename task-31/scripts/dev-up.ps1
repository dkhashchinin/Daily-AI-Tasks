$api = Start-Process -FilePath "node" -ArgumentList "dist/main.js" -WorkingDirectory "apps\api" -PassThru -WindowStyle Hidden -RedirectStandardOutput "$env:TEMP\api-log.txt"
$web = Start-Process -FilePath "pnpm.cmd" -ArgumentList "--filter @investai/web dev" -WorkingDirectory "." -PassThru -WindowStyle Hidden -RedirectStandardOutput "$env:TEMP\web-log.txt"
Write-Output "API PID: $($api.Id), WEB PID: $($web.Id)"
Start-Sleep -Seconds 8
try { $h = Invoke-RestMethod -Uri "http://localhost:3000/api/v1/health" -TimeoutSec 5; Write-Output ("API HEALTH: " + $h.status) } catch { Write-Output ("API FAILED: " + $_.Exception.Message) }
try { (Invoke-WebRequest -Uri "http://localhost:5173/" -TimeoutSec 10).StatusCode } catch { Write-Output ("WEB FAILED: " + $_.Exception.Message) }

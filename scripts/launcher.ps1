param([Parameter(Mandatory=$true)][ValidateSet('start','stop')][string]$Action)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$statePath = Join-Path $projectRoot '.hoyo-launcher.local'
$services = @(
    @{ Name='server'; Port=8787; Script=(Join-Path $projectRoot 'server\server.mjs'); Args='--host 127.0.0.1 --port 8787' },
    @{ Name='web'; Port=8600; Script=(Join-Path $projectRoot 'node_modules\vite\bin\vite.js'); Args='--host 127.0.0.1 --port 8600 --strictPort' }
)

function Read-State {
    if (Test-Path -LiteralPath $statePath) { return @(Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json) }
    return @()
}

function Save-State([array]$records) {
    $records = @($records | Where-Object { $_ })
    if ($records.Count -eq 0) {
        if (Test-Path -LiteralPath $statePath) { Remove-Item -LiteralPath $statePath -Force }
        return
    }
    $temp = "$statePath.tmp.local"
    ConvertTo-Json -InputObject $records | Set-Content -LiteralPath $temp -Encoding UTF8
    Move-Item -LiteralPath $temp -Destination $statePath -Force
}

function Get-ManagedProcess($record, $service) {
    if (!$record -or $record.Name -ne $service.Name) { return $null }
    $process = Get-Process -Id ([int]$record.Id) -ErrorAction SilentlyContinue
    if (!$process -or $process.ProcessName -ne 'node') { return $null }
    if ($process.StartTime.ToUniversalTime().Ticks.ToString() -ne $record.Started) { return $null }
    $details = Get-CimInstance Win32_Process -Filter "ProcessId = $($process.Id)" -ErrorAction SilentlyContinue
    if (!$details.CommandLine -or $details.CommandLine.IndexOf($service.Script, [StringComparison]::OrdinalIgnoreCase) -lt 0) { return $null }
    return $process
}

function Get-ListenerIds([int]$port) {
    # netstat does not require administrative access and yields the exact owning PID.
    return @(netstat -ano -p TCP | ForEach-Object {
        $fields = $_.Trim() -split '\s+'
        if ($fields.Count -ge 5 -and $fields[0] -eq 'TCP' -and $fields[1] -match ":$port$" -and $fields[3] -eq 'LISTENING') { [int]$fields[4] }
    } | Sort-Object -Unique)
}

$records = @((Read-State) | Where-Object { $_ })
$mutexName = 'Local\hoyo-files-' + ([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($projectRoot)).Replace('/','_').Replace('+','-'))
$mutex = [System.Threading.Mutex]::new($false, $mutexName)
$locked = $false
try {
    $locked = $mutex.WaitOne(0)
    if (!$locked) { throw 'Another launcher operation is running.' }
    $records = @((Read-State) | Where-Object { $_ })
    if ($Action -eq 'stop') {
        foreach ($service in $services) {
            $record = $records | Where-Object { $_.Name -eq $service.Name } | Select-Object -First 1
            $process = Get-ManagedProcess $record $service
            if ($process) {
                Write-Host "Stopping $($service.Name) (PID $($process.Id))"
                Stop-Process -InputObject $process -Force
                $process.WaitForExit(5000) | Out-Null
            }
        }
        Save-State @()
        Write-Host 'Hoyo Files stopped.'
        exit 0
    }

    $node = (Get-Command node.exe).Source
    foreach ($service in $services) {
        if (!(Test-Path -LiteralPath $service.Script)) { throw 'Missing dependencies. Run pnpm install first.' }
    }
    $active = @()
    foreach ($service in $services) {
        $record = $records | Where-Object { $_.Name -eq $service.Name } | Select-Object -First 1
        $process = Get-ManagedProcess $record $service
        $listeners = @(Get-ListenerIds $service.Port)
        if (@($listeners | Where-Object { !$process -or $_ -ne $process.Id }).Count -gt 0) {
            throw "Port $($service.Port) is occupied by another process. It was not stopped."
        }
        if ($process) { $active += $record }
    }
    Save-State $active
    $started = @()
    try {
        $env:VITE_API_BASE = 'http://127.0.0.1:8787'
        foreach ($service in $services) {
            if (@($active | Where-Object { $_.Name -eq $service.Name }).Count -gt 0) { continue }
            $arguments = '"' + $service.Script + '" ' + $service.Args
            $process = Start-Process -FilePath $node -ArgumentList $arguments -WorkingDirectory $projectRoot -RedirectStandardOutput (Join-Path $projectRoot ($service.Name + '.log')) -RedirectStandardError (Join-Path $projectRoot ($service.Name + '.err.log')) -WindowStyle Hidden -PassThru
            $record = [pscustomobject]@{ Name=$service.Name; Id=$process.Id; Started=$process.StartTime.ToUniversalTime().Ticks.ToString() }
            $started += $record
            $active += $record
            Save-State $active
        }
        $ready = $false
        for ($attempt = 0; $attempt -lt 60; $attempt++) {
            $ready = $true
            foreach ($service in $services) {
                $record = $active | Where-Object { $_.Name -eq $service.Name } | Select-Object -First 1
                $process = Get-ManagedProcess $record $service
                if (!$process) { throw "$($service.Name) exited during startup. Check the log." }
                if (@(Get-ListenerIds $service.Port) -notcontains $process.Id) { $ready = $false }
            }
            if ($ready) { break }
            Start-Sleep -Seconds 1
        }
        if (!$ready) { throw 'Startup timed out. Check server.err.log and web.err.log.' }
        Write-Host 'Hoyo Files is running: http://127.0.0.1:8600'
    }
    catch {
        foreach ($record in $started) {
            $service = $services | Where-Object { $_.Name -eq $record.Name } | Select-Object -First 1
            $process = Get-ManagedProcess $record $service
            if ($process) { Stop-Process -InputObject $process -Force }
        }
        Save-State @($active | Where-Object { $started.Id -notcontains $_.Id })
        throw
    }
}
catch {
    Write-Host "[ERROR] $($_.Exception.Message)"
    exit 1
}
finally {
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}

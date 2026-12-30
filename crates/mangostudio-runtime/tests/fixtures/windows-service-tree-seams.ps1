# Test-only seams for the runner tree's termination (#2776). The script under test calls the
# `Get-CimInstance` and `Stop-Process` cmdlets by name, and a function of the same name wins over
# a cmdlet, so a seam can shape what the script sees without editing it. Dot-sourced from a file
# for the same reason as windows-service-stall-report.ps1: the inlined fixture scripts sit near
# Windows' 32,767-character encoded argv limit.
# Usage: . $treeSeamsPath

# Waits until a stand-in runner (`powershell.exe` running `cmd.exe /c ping ...`) has started its
# shell and that shell's `PING.EXE`, and returns both generations.
# Usage: $tree = Wait-ServiceTestRunnerTree $runners[0]; $tree.Shell; $tree.Leaf
function Wait-ServiceTestRunnerTree {
  param([object]$Runner, [int]$TimeoutSeconds = 20)
  $limit = (Get-Date).AddSeconds($TimeoutSeconds)
  do {
    $shell = @(Find-ServiceTestChildren $Runner)
    $leaf = @($shell | ForEach-Object { Find-ServiceTestChildren $_ })
    $cmdIds = @($shell | Where-Object { $_.Name -eq 'cmd.exe' } | ForEach-Object { $_.ProcessId })
    $ready = @($leaf | Where-Object { ($_.Name -eq 'PING.EXE') -and ($cmdIds -contains $_.ParentProcessId) }).Count -gt 0
    if (-not $ready) { Start-Sleep -Milliseconds 100 }
  } while ((-not $ready) -and ((Get-Date) -lt $limit))
  if (-not $ready) {
    throw "expected the stand-in runner $($Runner.ProcessId) to start cmd.exe and its PING.EXE within $TimeoutSeconds s | received: shell=$(@($shell | ForEach-Object { $_.Name }) -join ',') leaf=$(@($leaf | ForEach-Object { $_.Name }) -join ',')"
  }
  [pscustomobject]@{ Shell = $shell; Leaf = $leaf }
}

# Makes the script's first unfiltered `Get-CimInstance Win32_Process` (its tree snapshot) return
# what the host held when it started, then starts a late child under `$ShellProcessId` before
# returning: the shell polls for `$GatePath`, and this waits until its child with `$LateMarker`
# in the command line exists. The script then kills a tree that does not contain that child,
# which is what a child spawned between a snapshot and the kill looks like. The late child's row
# is left in `$global:ServiceTestLate.child`; every later call passes straight through.
# Usage: Use-ServiceTestLateChild 4242 'C:\scratch\gate' '-n 59'
function Use-ServiceTestLateChild {
  param([uint32]$ShellProcessId, [string]$GatePath, [string]$LateMarker)
  $global:ServiceTestLate = @{ shellId = $ShellProcessId; gate = $GatePath; marker = $LateMarker; injected = $false; child = $null }
  function global:Get-CimInstance {
    $state = $global:ServiceTestLate
    $rows = @(CimCmdlets\Get-CimInstance @args)
    $isTreeSnapshot = ($args -contains 'Win32_Process') -and ($args -notcontains '-Filter')
    if ($isTreeSnapshot -and (-not $state.injected)) {
      $state.injected = $true
      New-Item -ItemType File -Path $state.gate -Force | Out-Null
      $limit = (Get-Date).AddSeconds(15)
      $late = $null
      while (($null -eq $late) -and ((Get-Date) -lt $limit)) {
        $late = @(CimCmdlets\Get-CimInstance Win32_Process -Filter "ParentProcessId = $($state.shellId)" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($state.marker) }) | Select-Object -First 1
        if ($null -eq $late) { Start-Sleep -Milliseconds 50 }
      }
      if ($null -eq $late) { throw "expected shell $($state.shellId) to start a late child with '$($state.marker)' in its command line within 15 s of the gate | received: none" }
      $state.child = $late
    }
    $rows
  }
}

# Makes `Stop-Process` an asynchronous request: the kills land just before the `$LandsOnCheck`th
# process snapshot that follows the first request, and 0 never lands them. Requests are recorded
# in `$global:ServiceTestKill.requested` (id -> first request time) either way. Use
# `Complete-ServiceTestKills` to end what a never-landing kill left.
# With `$CheckMs`, the script's own clock (`Get-Date`) stands still except for that many
# milliseconds per snapshot after the first request, so a slow poll on a loaded host cannot spend
# the grace: only the number of checks counts. Code that waits on `Get-Date` without taking
# snapshots would never end, so call `Restore-ServiceTestClock` right after the termination.
# Usage: Use-ServiceTestDelayedKill 2 500
function Use-ServiceTestDelayedKill {
  param([int]$LandsOnCheck, [int]$CheckMs = 0)
  $global:ServiceTestKill = @{ landsOn = $LandsOnCheck; checkMs = $CheckMs; checks = 0; requested = @{}; now = (Microsoft.PowerShell.Utility\Get-Date) }
  function global:Stop-Process {
    [CmdletBinding()]
    param([uint32]$Id, [switch]$Force)
    $state = $global:ServiceTestKill
    if (-not $state.requested.ContainsKey([uint32]$Id)) { $state.requested[[uint32]$Id] = Get-Date }
  }
  if ($CheckMs -gt 0) {
    function global:Get-Date { $global:ServiceTestKill.now }
  }
  function global:Get-CimInstance {
    $state = $global:ServiceTestKill
    $isTreeSnapshot = ($args -contains 'Win32_Process') -and ($args -notcontains '-Filter')
    if ($isTreeSnapshot -and ($state.requested.Count -gt 0)) {
      $state.checks++
      $state.now = $state.now.AddMilliseconds($state.checkMs)
      if ($state.checks -eq $state.landsOn) {
        $ids = @($state.requested.Keys)
        Microsoft.PowerShell.Management\Stop-Process -Id $ids -Force -ErrorAction SilentlyContinue
        # Landed means gone: the real cmdlet returns before the process has exited.
        Microsoft.PowerShell.Management\Wait-Process -Id $ids -Timeout 20 -ErrorAction SilentlyContinue
      }
    }
    CimCmdlets\Get-CimInstance @args
  }
}

# Gives the script the real clock back after `Use-ServiceTestDelayedKill` with `$CheckMs`.
# Usage: Restore-ServiceTestClock
function Restore-ServiceTestClock {
  Remove-Item -Path Function:\Get-Date -ErrorAction SilentlyContinue
}

# Makes `Stop-Process` kill nothing real: a requested id only drops out of what `Get-CimInstance`
# returns afterwards, as if it had died at once. For a fixture whose recorded root is this
# script's own process, where a real kill would end the fixture and its console host. Requests
# are recorded in `$global:ServiceTestKill.requested`, like Use-ServiceTestDelayedKill's.
# Usage: Use-ServiceTestSimulatedKill
function Use-ServiceTestSimulatedKill {
  $global:ServiceTestKill = @{ requested = @{} }
  function global:Stop-Process {
    [CmdletBinding()]
    param([uint32]$Id, [switch]$Force)
    $state = $global:ServiceTestKill
    if (-not $state.requested.ContainsKey([uint32]$Id)) { $state.requested[[uint32]$Id] = Get-Date }
  }
  function global:Get-CimInstance {
    $state = $global:ServiceTestKill
    CimCmdlets\Get-CimInstance @args | Where-Object { -not $state.requested.ContainsKey([uint32]$_.ProcessId) }
  }
}

# Makes every tree snapshot list one more child of `$ParentProcessId`, a fresh `endless.exe` row
# created at snapshot time, and turns `Stop-Process` into a recorded no-op: a tree whose members
# keep starting children faster than they are killed. The rows are synthetic, so nothing real is
# started, and nothing real is killed either; the fixture ends its own processes afterwards.
# Usage: Use-ServiceTestEndlessChildren 4242
function Use-ServiceTestEndlessChildren {
  param([uint32]$ParentProcessId)
  $global:ServiceTestEndless = @{ parent = $ParentProcessId; next = 4000000; requested = @{} }
  function global:Stop-Process {
    [CmdletBinding()]
    param([uint32]$Id, [switch]$Force)
    $global:ServiceTestEndless.requested[[uint32]$Id] = $true
  }
  function global:Get-CimInstance {
    $state = $global:ServiceTestEndless
    $rows = @(CimCmdlets\Get-CimInstance @args)
    if (($args -contains 'Win32_Process') -and ($args -notcontains '-Filter')) {
      $state.next++
      $rows += [pscustomobject]@{ ProcessId = [uint32]$state.next; ParentProcessId = [uint32]$state.parent; Name = 'endless.exe'; CreationDate = Get-Date }
    }
    $rows
  }
}

# A synthetic process row with the properties the termination reads.
# Usage: New-ServiceTestProcess 100 1 'runner.exe' (Get-Date).AddMinutes(-5)
function New-ServiceTestProcess {
  param([uint32]$ProcessId, [uint32]$ParentProcessId, [string]$Name, [datetime]$CreationDate)
  [pscustomobject]@{ ProcessId = $ProcessId; ParentProcessId = $ParentProcessId; Name = $Name; CreationDate = $CreationDate }
}

# Scripts the host's process table: the nth unfiltered `Get-CimInstance Win32_Process` runs the nth
# script block (the last one repeats) and returns its rows, minus any id `Stop-Process` was asked
# to end, as if that kill had landed at once. Nothing real is killed. Requests are recorded in
# `$global:ServiceTestScript.requested`.
# Usage: Use-ServiceTestScriptedSnapshots @({ $rows1 }, { $rows2 })
function Use-ServiceTestScriptedSnapshots {
  param([scriptblock[]]$Snapshots)
  $global:ServiceTestScript = @{ snapshots = $Snapshots; calls = 0; requested = @{} }
  function global:Stop-Process {
    [CmdletBinding()]
    param([uint32]$Id, [switch]$Force)
    $global:ServiceTestScript.requested[[uint32]$Id] = Get-Date
  }
  function global:Get-CimInstance {
    $state = $global:ServiceTestScript
    $index = [Math]::Min($state.calls, $state.snapshots.Count - 1)
    $state.calls++
    @(& $state.snapshots[$index]) | Where-Object { -not $state.requested.ContainsKey([uint32]$_.ProcessId) }
  }
}

# Ends the processes a never-landing kill left, with the real cmdlet, so a fixture leaks nothing.
# Usage: Complete-ServiceTestKills @(4242, 4243)
function Complete-ServiceTestKills {
  param([uint32[]]$Ids)
  foreach ($id in $Ids) { Microsoft.PowerShell.Management\Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }
}

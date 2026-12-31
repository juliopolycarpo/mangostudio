//! The PowerShell that drives the `MangoStudio Runtime` Scheduled Task's verbs.
//!
//! Pure text, compiled and tested on every platform so its logic stays
//! visible to Linux lint and test runs; only the Windows backend executes it.
//!
//! `Stop-ScheduledTask` ends the task's own process, the hidden
//! `powershell.exe` runner, and nothing else. The runner starts the slot's
//! `.cmd` shim, so `cmd.exe` and the runtime it launches outlive the stop and
//! keep the listen port: `stop` left the runtime serving, `restart`'s new run
//! could not bind and exited 1, and `uninstall` orphaned it. Every stopping
//! verb therefore finds the runner before stopping the task, waits for the
//! task to leave `Running`, then terminates whatever the runner started and
//! confirms it is gone before the same deadline, failing when it is not.
#![cfg_attr(not(windows), allow(dead_code))]

use std::time::Duration;

use super::super::super::ServiceAction;
use crate::powershell::ps_quote;

/// The root Scheduled Task this runtime registers for the current user.
pub(super) const TASK: &str = "MangoStudio Runtime";

/// Records the task's live runner processes in `$runners` before the task is
/// stopped: `powershell.exe` processes whose command line carries the task
/// action's own arguments, which embed this home's encoded runner script.
///
/// `$runnersMissed` is set when the task was running but no runner matched.
/// When the slot fallback finds nothing either, nothing identifies the
/// runtime to end, and [`verb_script`] fails after the stop instead of
/// reporting a success it cannot check.
fn capture_runners(name: &str) -> String {
    format!(
        "$task = Get-ScheduledTask -TaskPath '\\' -TaskName {name} -ErrorAction SilentlyContinue\n\
         $runnerArguments = if ($null -eq $task) {{ '' }} else {{ [string]@($task.Actions)[0].Arguments }}\n\
         $runners = @(if ($runnerArguments) {{ Get-CimInstance Win32_Process -Filter \"Name = 'powershell.exe'\" | Where-Object {{ $_.CommandLine -and $_.CommandLine.Contains($runnerArguments) }} }})\n\
         $runnersMissed = ($null -ne $task) -and ([string]$task.State -eq 'Running') -and ($runners.Count -eq 0)"
    )
}

/// How old a runner is before it can count as waiting. `Start-ScheduledTask` returns before the
/// hidden PowerShell has launched the shim, which took over 15 s on a hosted ARM machine.
pub(super) const RUNNER_START_ALLOWANCE: Duration = Duration::from_secs(20);

/// Sets `$waiting` when the task's runner has no runtime under it: it waits to
/// start a failed one again. The task's own state stays `Running` meanwhile.
///
/// The runner launches the slot's `.cmd` shim, so a runtime means a `cmd.exe`
/// child. The second look spares the moment between an update's exit and the
/// new start. Processes that cannot be listed leave `$waiting` false.
pub(super) fn capture_waiting(name: &str, start_allowance: Duration) -> String {
    format!(
        "$waiting = $false\n\
         try {{\n\
         {capture}\n\
         $startedBefore = (Get-Date).AddSeconds(-{allowance})\n\
         $runnerWaits = {{ @(Get-CimInstance Win32_Process -Filter \"Name = 'cmd.exe'\" | Where-Object {{ @($runners.ProcessId) -contains $_.ParentProcessId }}).Count -eq 0 }}\n\
         if ((@($runners | Where-Object {{ $_.CreationDate -lt $startedBefore }}).Count -gt 0) -and (& $runnerWaits)) {{ Start-Sleep -Seconds 1; $waiting = & $runnerWaits }}\n\
         }} catch {{ $waiting = $false }}",
        capture = capture_runners(name),
        allowance = start_allowance.as_secs(),
    )
}

/// Where this home's service runtime lives, for the orphan fallback.
///
/// Usage: `SlotProcesses { slot_dir: r"C:\Users\ada\.mango\runtime\remote", shim: r"C:\Users\ada\.mango\runtime\remote\mangostudio-runtime.cmd" }`.
pub(super) struct SlotProcesses<'a> {
    /// `<home>\runtime\remote`, holding one directory per published version.
    pub slot_dir: &'a str,
    /// `<home>\runtime\remote\mangostudio-runtime.cmd`, the task's shim.
    pub shim: &'a str,
}

/// Records in `$orphans` the current user's `serve` and `connect` processes
/// from this home's slot: a `mangostudio-runtime.exe` under the slot
/// directory, or a `cmd.exe` running the slot's shim.
///
/// The runner capture finds only what the task's current run started. A
/// runtime left behind by an earlier build's stop, one started by hand
/// through the shim, or one a re-registered task no longer names still holds
/// the port with the task already `Ready`. This runs on every stop, whatever
/// the task's state, and feeds the same tree walk and survivor check.
/// Other slot processes (`--stdio`, the `service` command running this
/// script) are left alone.
pub(super) fn capture_slot_orphans(slot: &SlotProcesses<'_>) -> String {
    let prefix = format!("{}\\", slot.slot_dir.trim_end_matches('\\'));
    "$slotPrefix = SLOT_PREFIX\n\
     $shimPath = SHIM_PATH\n\
     $currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value\n\
     $orphans = @(Get-CimInstance Win32_Process | Where-Object {\n\
       $line = [string]$_.CommandLine\n\
       $path = [string]$_.ExecutablePath\n\
       $isRuntime = $path.StartsWith($slotPrefix, [StringComparison]::OrdinalIgnoreCase) -and $path.EndsWith('\\mangostudio-runtime.exe', [StringComparison]::OrdinalIgnoreCase) -and ($line -match '^\\s*(\"[^\"]*\"|\\S+)\\s+(serve|connect)(\\s|$)')\n\
       $isShim = ($_.Name -eq 'cmd.exe') -and ($line.IndexOf($shimPath, [StringComparison]::OrdinalIgnoreCase) -ge 0) -and ($line -match '\\s(serve|connect)(\"|\\s|$)')\n\
       ($isRuntime -or $isShim) -and ((Invoke-CimMethod -InputObject $_ -MethodName GetOwnerSid -ErrorAction SilentlyContinue).Sid -eq $currentSid)\n\
     })"
        .replace("SLOT_PREFIX", &ps_quote(&prefix))
        .replace("SHIM_PATH", &ps_quote(slot.shim))
}

/// How long a kill gets to show in a fresh snapshot before the process it
/// targeted is reported as a survivor, whatever `$deadline` says.
///
/// `Stop-Process` only requests the termination, and the stop wait, the
/// snapshot and the survivor wait share one `$deadline`, so the first kill can
/// land with that budget spent. Measured on a Windows x64 host, a kill showed
/// in a fresh query within 85 to 315 ms; 2 s is six times that.
pub(super) const KILL_GRACE: Duration = Duration::from_secs(2);

/// What the script can spend past `$deadline` besides [`KILL_GRACE`]: the slot
/// orphan capture and the first pass before the first kill, and the last pass,
/// which may start just before the loop's end. A snapshot took 109 to 198 ms
/// on a host with about 210 processes, so each of the three gets 0.5 s.
pub(super) const TREE_PASS_ALLOWANCE: Duration = Duration::from_millis(1_500);

/// The least time one pass of [`terminate_runner_tree`]'s loop takes, in
/// milliseconds: a pass that already spent this long does not sleep again.
const TREE_PASS_FLOOR_MS: u64 = 250;

/// Terminates every process `$runners` or `$orphans` started, directly or
/// not, and the orphans themselves, and fails unless all of them, and any
/// runner that survived the stop, have exited by `$deadline` (or
/// [`KILL_GRACE`] after the first kill, whichever is later).
///
/// A child keeps its parent's id after the parent exits, so the tree is
/// walked from the recorded runners even once `Stop-ScheduledTask` has ended
/// them. A tree member can start a child after any snapshot, so one snapshot
/// is not enough: each pass takes a fresh one, walks it from the roots and
/// from every member recorded so far, dead ones included, adds the new
/// descendants, and kills every live member. The loop ends on the first pass
/// that finds nothing left to kill, or when `$stopBy` has passed, the later of
/// `$deadline` and [`KILL_GRACE`] after the first kill: no pass starts after
/// it, but at least one completes after the first kill, and whatever that
/// last pass saw listed is named, a late descendant included. `$stopBy` is
/// fixed at the first kill, so a tree that keeps producing children cannot
/// hold the verb past it. A kill is always requested, even when `$deadline`
/// is spent on entry.
///
/// Windows reuses process ids, so identity is the id plus its creation
/// time: a child created before its supposed parent, or after another
/// process took the parent's id, is not in the tree, and an id is terminated
/// only while the process holding it is still the one recorded. Each
/// recorded member also keeps an upper bound on its children's creation
/// times across passes: the earliest creation time seen on another process
/// holding its id, or else the moment a pass first saw it gone. A dead
/// process starts no child, and a child created before its parent died keeps
/// the parent's id, so such a child is below the bound; a child above it
/// belongs to whoever reused the id, even when that process has exited by the
/// next pass. Both times come from the system clock, like `CreationDate`. This
/// command's own ancestors are never terminated: a `service stop` issued from
/// inside the runtime it would stop reports that runtime as still running
/// instead of ending itself, and a pass whose only live members are those
/// ancestors ends at once rather than waiting out the deadline.
///
/// Usage: `format!("$deadline = ...\n{}\n{}", capture_runners(name), terminate_runner_tree())`.
pub(super) fn terminate_runner_tree() -> String {
    "$killGraceMs = KILL_GRACE_MS\n\
     function Get-RunnerTreeKey($member) { [string]$member.ProcessId + '@' + $member.CreationDate.Ticks }\n\
     $roots = @(@($runners) + @($orphans) | Where-Object { $null -ne $_ })\n\
     $tree = @{}\n\
     foreach ($root in $roots) { $tree[(Get-RunnerTreeKey $root)] = $root }\n\
     $reusedAtOf = @{}\n\
     $stopBy = $null\n\
     $checkedAfterKill = $false\n\
     while ($true) {\n\
       if (($null -ne $stopBy) -and $checkedAfterKill -and ((Get-Date) -ge $stopBy)) { break }\n\
       $passStarted = Get-Date\n\
       $processes = @(Get-CimInstance Win32_Process)\n\
       $observedAt = Get-Date\n\
       if ($null -ne $stopBy) { $checkedAfterKill = $true }\n\
       $byId = @{}\n\
       $childrenOf = @{}\n\
       foreach ($process in $processes) {\n\
         $byId[[uint32]$process.ProcessId] = $process\n\
         if (-not $childrenOf.ContainsKey([uint32]$process.ParentProcessId)) { $childrenOf[[uint32]$process.ParentProcessId] = [System.Collections.Generic.List[object]]::new() }\n\
         $childrenOf[[uint32]$process.ParentProcessId].Add($process)\n\
       }\n\
       $ancestors = @{}\n\
       $cursor = $byId[[uint32]$PID]\n\
       while (($null -ne $cursor) -and -not $ancestors.ContainsKey([uint32]$cursor.ProcessId)) { $ancestors[[uint32]$cursor.ProcessId] = $true; $cursor = $byId[[uint32]$cursor.ParentProcessId] }\n\
       $frontier = @($tree.Values)\n\
       while ($frontier.Count -gt 0) {\n\
         $next = @()\n\
         foreach ($parent in $frontier) {\n\
           $parentKey = Get-RunnerTreeKey $parent\n\
           $holder = $byId[[uint32]$parent.ProcessId]\n\
           if (($null -eq $holder) -or ($holder.CreationDate -ne $parent.CreationDate)) {\n\
             $goneAt = if ($null -ne $holder) { $holder.CreationDate } else { $observedAt }\n\
             if ((-not $reusedAtOf.ContainsKey($parentKey)) -or ($goneAt -lt $reusedAtOf[$parentKey])) { $reusedAtOf[$parentKey] = $goneAt }\n\
           }\n\
           $reusedAt = $reusedAtOf[$parentKey]\n\
           foreach ($child in @($childrenOf[[uint32]$parent.ProcessId])) {\n\
             if (($null -ne $child) -and ($child.CreationDate -ge $parent.CreationDate) -and (($null -eq $reusedAt) -or ($child.CreationDate -lt $reusedAt)) -and -not $tree.ContainsKey((Get-RunnerTreeKey $child))) { $tree[(Get-RunnerTreeKey $child)] = $child; $next += $child }\n\
           }\n\
         }\n\
         $frontier = $next\n\
       }\n\
       $alive = @($tree.Values | Where-Object { $live = $byId[[uint32]$_.ProcessId]; ($null -ne $live) -and ($live.CreationDate -eq $_.CreationDate) })\n\
       $killable = @($alive | Where-Object { -not $ancestors.ContainsKey([uint32]$_.ProcessId) })\n\
       if ($killable.Count -eq 0) { break }\n\
       if ($null -eq $stopBy) { $graceEnd = (Get-Date).AddMilliseconds($killGraceMs); $stopBy = if ($graceEnd -gt $deadline) { $graceEnd } else { $deadline } }\n\
       foreach ($member in $killable) { Stop-Process -Id $member.ProcessId -Force -ErrorAction SilentlyContinue }\n\
       $spentMs = ((Get-Date) - $passStarted).TotalMilliseconds\n\
       if ($spentMs -lt PASS_FLOOR_MS) { Start-Sleep -Milliseconds ([int](PASS_FLOOR_MS - $spentMs)) }\n\
     }\n\
     if ($alive.Count -gt 0) { throw ('Scheduled Task runtime process(es) ' + (($alive | ForEach-Object { [string]$_.ProcessId + ' ' + $_.Name }) -join ', ') + ' still running after the task stopped') }"
        .replace("KILL_GRACE_MS", &KILL_GRACE.as_millis().to_string())
        .replace("PASS_FLOOR_MS", &TREE_PASS_FLOOR_MS.to_string())
}

/// Ends a runtime of this slot that outlived its task, which someone deleted by hand while it ran.
/// Task Scheduler leaves the hidden runner alive then, and the runner starts a runtime again that
/// was ended, so it goes with it.
///
/// The runner is known by its encoded script calling this slot's shim. Comparing whole arguments
/// would put them in this script too, which then outgrows a Windows command line.
///
/// Usage: `absent_task_script(Duration::from_secs(27), &slot)`.
pub(super) fn absent_task_script(wait: Duration, slot: &SlotProcesses<'_>) -> String {
    format!(
        "$ErrorActionPreference = 'Stop'\n\
         $deadline = (Get-Date).AddMilliseconds({wait_ms})\n\
         $shimCall = {shim_call}\n\
         $runners = @(Get-CimInstance Win32_Process -Filter \"Name = 'powershell.exe'\" | Where-Object {{\n\
           if (($_.ProcessId -eq $PID) -or ([string]$_.CommandLine -notmatch '-EncodedCommand ([A-Za-z0-9+/=]+)')) {{ return $false }}\n\
           try {{ [System.Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($Matches[1])).IndexOf($shimCall, [StringComparison]::OrdinalIgnoreCase) -ge 0 }} catch {{ $false }}\n\
         }})\n\
         {orphans}\n\
         {terminate}",
        wait_ms = wait.as_millis(),
        shim_call = ps_quote(&format!("& {} ", ps_quote(slot.shim))),
        orphans = capture_slot_orphans(slot),
        terminate = terminate_runner_tree(),
    )
}

/// Builds one Scheduled Task verb; every stop, its wait, and the runner tree's
/// termination end `wait` from launch.
///
/// Usage: `verb_script(ServiceAction::Restart, Duration::from_secs(27), &slot)`.
pub(super) fn verb_script(
    action: ServiceAction,
    wait: Duration,
    slot: &SlotProcesses<'_>,
) -> String {
    let name = ps_quote(TASK);
    let start = format!("Start-ScheduledTask -TaskPath '\\' -TaskName {name}");
    let wait_ms = wait.as_millis();
    // The deadline is taken first, before any manager call, so the stop wait,
    // the tree's termination and its survivor check all end `wait` after this
    // script starts: the caller's process timeout leaves only a fixed margin.
    let stop = format!(
        "$deadline = (Get-Date).AddMilliseconds({wait_ms})\n\
         {capture}\n\
         Stop-ScheduledTask -TaskPath '\\' -TaskName {name} -ErrorAction SilentlyContinue\n\
         while (((Get-ScheduledTask -TaskPath '\\' -TaskName {name}).State -eq 'Running') -and ((Get-Date) -lt $deadline)) {{ Start-Sleep -Milliseconds 200 }}\n\
         if ((Get-ScheduledTask -TaskPath '\\' -TaskName {name}).State -eq 'Running') {{ throw 'Scheduled Task still running after {wait_ms} ms' }}\n\
         {orphans}\n\
         {terminate}\n\
         if ($runnersMissed -and ($orphans.Count -eq 0)) {{ throw 'Scheduled Task was running but neither its runner nor a runtime from this slot was found, so its runtime may still be running' }}",
        capture = capture_runners(&name),
        orphans = capture_slot_orphans(slot),
        terminate = terminate_runner_tree(),
    );
    let body = match action {
        ServiceAction::Start => start,
        ServiceAction::Stop => stop,
        ServiceAction::Restart => format!("{stop}\n{start}"),
        ServiceAction::Uninstall => format!(
            "{stop}\nUnregister-ScheduledTask -TaskPath '\\' -TaskName {name} -Confirm:$false"
        ),
        ServiceAction::Install | ServiceAction::Status => {
            unreachable!(
                "{action:?} is not a Scheduled Task verb; expected start, stop, restart, or uninstall"
            )
        }
    };
    format!("$ErrorActionPreference = 'Stop'\n{body}")
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::{ServiceAction, SlotProcesses, absent_task_script, verb_script};

    fn slot() -> SlotProcesses<'static> {
        SlotProcesses {
            slot_dir: r"C:\Users\O'Brien\.mango\runtime\remote",
            shim: r"C:\Users\O'Brien\.mango\runtime\remote\mangostudio-runtime.cmd",
        }
    }

    /// Orphans from an earlier build's stop, or of a re-registered task, sit
    /// under a task that is already `Ready`: the fallback has to run whatever
    /// the task's state, after the stop wait and before the tree walk.
    #[test]
    fn the_slot_orphan_fallback_runs_on_every_stop_even_when_the_task_is_ready() {
        for action in [
            ServiceAction::Stop,
            ServiceAction::Restart,
            ServiceAction::Uninstall,
        ] {
            let script = verb_script(action, Duration::from_secs(5), &slot());
            let wait = position(&script, "throw 'Scheduled Task still running after");
            let orphans = position(&script, "$orphans = @(Get-CimInstance Win32_Process");
            let roots = position(&script, "$roots = @(@($runners) + @($orphans)");
            let survivors = position(&script, "still running after the task stopped");
            assert!(
                wait < orphans && orphans < roots && roots < survivors,
                "expected {action:?} order: wait < orphan capture < tree roots < survivor check | \
                 received positions {wait}, {orphans}, {roots}, {survivors}"
            );
            let before_capture = &script[..orphans];
            let line_start = before_capture.rfind('\n').map_or(0, |index| index + 1);
            assert_eq!(
                line_start,
                orphans,
                "expected the orphan capture to start its own line, outside any state check | \
                 received: {:?}",
                &script[line_start..orphans]
            );
        }
    }

    #[test]
    fn the_slot_orphan_fallback_names_this_homes_slot_and_shim_quoted() {
        let script = verb_script(ServiceAction::Stop, Duration::from_secs(5), &slot());
        for needle in [
            r"$slotPrefix = 'C:\Users\O''Brien\.mango\runtime\remote\'",
            r"$shimPath = 'C:\Users\O''Brien\.mango\runtime\remote\mangostudio-runtime.cmd'",
            "(serve|connect)",
            "GetOwnerSid",
        ] {
            assert!(
                script.contains(needle),
                "expected {needle:?} in the orphan fallback | received:\n{script}"
            );
        }
    }

    #[test]
    fn a_deleted_task_still_has_its_runtime_ended_without_asking_task_scheduler() {
        let script = absent_task_script(Duration::from_secs(5), &slot());
        let shim_call = r"$shimCall = '& ''C:\Users\O''''Brien\.mango\runtime\remote\mangostudio-runtime.cmd'' '";
        assert!(
            script.contains(shim_call),
            "expected {shim_call:?} | received:\n{script}"
        );
        let orphans = position(&script, "$orphans = @(Get-CimInstance Win32_Process");
        let kill = position(&script, "Stop-Process -Id $member.ProcessId -Force");
        assert!(
            orphans < kill,
            "expected orphan capture < kill | received positions {orphans}, {kill}"
        );
        assert!(
            !script.contains("ScheduledTask "),
            "expected no Scheduled Task command | received:\n{script}"
        );
    }

    fn position(script: &str, needle: &str) -> usize {
        script
            .find(needle)
            .unwrap_or_else(|| panic!("expected {needle:?} in the verb | received:\n{script}"))
    }

    /// The regression: `Stop-ScheduledTask` alone reported success while the
    /// runner's `cmd.exe` and runtime kept serving. Each stopping verb has to
    /// find the runner first, stop, wait, then end the tree and check it.
    #[test]
    fn every_stopping_verb_terminates_the_runner_tree_after_the_task_stops() {
        for action in [
            ServiceAction::Stop,
            ServiceAction::Restart,
            ServiceAction::Uninstall,
        ] {
            let script = verb_script(action, Duration::from_millis(20_000), &slot());
            let deadline = position(&script, "$deadline = (Get-Date).AddMilliseconds(20000)");
            let capture = position(&script, "$runners = @(");
            let stop = position(&script, "Stop-ScheduledTask");
            let wait = position(
                &script,
                "while (((Get-ScheduledTask -TaskPath '\\' -TaskName 'MangoStudio Runtime').State",
            );
            let kill = position(&script, "Stop-Process -Id $member.ProcessId -Force");
            let survivors = position(&script, "still running after the task stopped");
            assert!(
                deadline < capture
                    && capture < stop
                    && stop < wait
                    && wait < kill
                    && kill < survivors,
                "expected {action:?} order: deadline < capture < stop < wait < kill < survivor \
                 check | received positions {deadline}, {capture}, {stop}, {wait}, {kill}, \
                 {survivors}"
            );
        }
    }

    /// A running task whose runner the capture cannot find, and whose slot
    /// holds no runtime the fallback could find either, must fail the verb
    /// after the stop, not report success with the runtime possibly alive.
    #[test]
    fn a_running_task_with_no_matching_runner_fails_the_verb() {
        for action in [
            ServiceAction::Stop,
            ServiceAction::Restart,
            ServiceAction::Uninstall,
        ] {
            let script = verb_script(action, Duration::from_secs(5), &slot());
            let missed = position(
                &script,
                "$runnersMissed = ($null -ne $task) -and ([string]$task.State -eq 'Running') -and ($runners.Count -eq 0)",
            );
            let stop = position(&script, "Stop-ScheduledTask");
            let refusal = position(
                &script,
                "if ($runnersMissed -and ($orphans.Count -eq 0)) { throw",
            );
            let after = ["Start-ScheduledTask", "Unregister-ScheduledTask"]
                .iter()
                .filter_map(|verb| script.find(verb))
                .min()
                .unwrap_or(script.len());
            assert!(
                missed < stop && stop < refusal && refusal < after,
                "expected {action:?} order: record miss < stop < refuse < start/unregister | \
                 received positions {missed}, {stop}, {refusal}, {after}"
            );
        }
    }

    #[test]
    fn restart_starts_and_uninstall_unregisters_only_after_the_tree_is_gone() {
        let restart = verb_script(ServiceAction::Restart, Duration::from_secs(5), &slot());
        assert!(
            position(&restart, "still running after the task stopped")
                < position(&restart, "Start-ScheduledTask"),
            "expected restart to start the task after the old tree is gone | received:\n{restart}"
        );
        let uninstall = verb_script(ServiceAction::Uninstall, Duration::from_secs(5), &slot());
        assert!(
            position(&uninstall, "still running after the task stopped")
                < position(&uninstall, "Unregister-ScheduledTask"),
            "expected uninstall to unregister after the old tree is gone | received:\n{uninstall}"
        );
    }

    #[test]
    fn start_neither_stops_nor_terminates_anything() {
        let start = verb_script(ServiceAction::Start, Duration::ZERO, &slot());
        assert!(start.contains("Start-ScheduledTask"));
        for needle in ["Stop-ScheduledTask", "Stop-Process"] {
            assert!(
                !start.contains(needle),
                "expected start without {needle:?} | received:\n{start}"
            );
        }
    }

    /// The walk must skip this command's own ancestors and never follow or kill a reused id.
    #[test]
    fn the_tree_walk_spares_this_commands_ancestors_and_reused_ids() {
        let terminate = super::terminate_runner_tree();
        for guard in [
            "-not $ancestors.ContainsKey([uint32]$_.ProcessId)",
            "$child.CreationDate -ge $parent.CreationDate",
            "$child.CreationDate -lt $reusedAt",
            "$live.CreationDate -eq $_.CreationDate",
            // A recorded dead member and a new child can share an id once Windows
            // reuses it, so the tree is keyed by id and creation time together.
            "$member.CreationDate.Ticks",
        ] {
            assert!(
                terminate.contains(guard),
                "expected the tree walk to guard with {guard:?} | received:\n{terminate}"
            );
        }
        // The kill acts on the live, non-ancestor members only.
        assert!(
            position(
                &terminate,
                "$killable = @($alive | Where-Object { -not $ancestors"
            ) < position(&terminate, "Stop-Process -Id $member.ProcessId"),
            "expected the kill list to exclude ancestors before any Stop-Process | received:\n{terminate}"
        );
    }

    /// The regression (#2776): one snapshot was walked and killed, so a child
    /// started after it survived. Each pass checks the stop bound, then
    /// snapshots again, walks from every recorded member, and only then kills;
    /// the reuse bounds outlive the passes, and there is no second query of the
    /// recorded set.
    #[test]
    fn every_pass_takes_a_fresh_snapshot_and_walks_from_every_recorded_member() {
        let terminate = super::terminate_runner_tree();
        let bounds = position(&terminate, "$reusedAtOf = @{}");
        let loop_start = position(&terminate, "while ($true) {");
        let stop = position(&terminate, "-ge $stopBy)) { break }");
        let snapshot = position(&terminate, "$processes = @(Get-CimInstance Win32_Process)");
        let walk = position(&terminate, "$frontier = @($tree.Values)");
        let set_stop = position(&terminate, "$stopBy = if (");
        let kill = position(&terminate, "Stop-Process -Id $member.ProcessId");
        assert!(
            bounds < loop_start
                && loop_start < stop
                && stop < snapshot
                && snapshot < walk
                && walk < set_stop
                && set_stop < kill,
            "expected bounds < loop < stop check < snapshot < walk < stop bound set < kill | \
             received positions {bounds}, {loop_start}, {stop}, {snapshot}, {walk}, {set_stop}, \
             {kill}"
        );
        assert_eq!(
            terminate.matches("Get-CimInstance").count(),
            1,
            "expected the one snapshot query inside the loop and no per-process re-query | \
             received:\n{terminate}"
        );
        let grace = format!("$killGraceMs = {}", super::KILL_GRACE.as_millis());
        assert!(
            terminate.contains(&grace),
            "expected {grace:?} in the termination | received:\n{terminate}"
        );
    }

    /// A pass whose snapshot already took the floor must not sleep on top.
    #[test]
    fn a_pass_sleeps_only_for_the_part_of_its_floor_the_snapshot_left() {
        let terminate = super::terminate_runner_tree();
        let spent = format!("$spentMs -lt {}", super::TREE_PASS_FLOOR_MS);
        assert!(
            terminate.contains(&spent) && !terminate.contains("Start-Sleep -Milliseconds 100"),
            "expected a sleep only while the pass is under {spent:?} and no fixed sleep | \
             received:\n{terminate}"
        );
    }
}

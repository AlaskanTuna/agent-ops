[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^[A-Za-z0-9][A-Za-z0-9_.-]*$')][string]$Distribution,
    [Parameter(Mandatory)][ValidatePattern('^[a-z_][a-z0-9_-]*$')][string]$LinuxUser,
    [ValidatePattern('^/[A-Za-z0-9_./-]+$')][string]$LinuxHome = "/home/$LinuxUser",
    [switch]$DryRun,
    [switch]$Uninstall
)
$ErrorActionPreference = 'Stop'
$owner = [Security.Principal.WindowsIdentity]::GetCurrent()
$name = "AgentOps-Maintain-$($owner.User.Value)-$Distribution-$LinuxUser"
if ($Uninstall) {
    if ($DryRun) { "Would unregister $name"; return }
    if (Get-ScheduledTask -TaskPath '\' | Where-Object TaskName -eq $name) {
        Unregister-ScheduledTask -TaskPath '\' -TaskName $name -Confirm:$false
    }
    return
}

# Keep the action independent of the checkout. Only validated literals enter the script.
$runner = @'
$wsl = [Environment]::SystemDirectory + '\wsl.exe'
$target = @('--distribution', '__DISTRO__', '--user', '__USER__', '--cd', '/', '--exec')
$uid = (& $wsl @target /usr/bin/id -u)
if ($LASTEXITCODE -ne 0 -or "$uid" -notmatch '^[0-9]+$') { exit 1 }
$target += @('/usr/bin/env', "XDG_RUNTIME_DIR=/run/user/$uid")
foreach ($attempt in 1..3) {
    & $wsl @target /usr/bin/systemctl --user cat agent-ops-maintain.service
    if ($LASTEXITCODE -eq 0) {
        & $wsl @target /usr/bin/systemctl --user start agent-ops-maintain.service
        exit $LASTEXITCODE
    }
    Start-Sleep -Seconds 3
}
# If the user manager never started, keep the same launcher, due check and lock.
$run = 'umask 077 && cd __HOME__ && exec /usr/bin/nice -n 10 /usr/bin/timeout -k 15s 300s __HOME__/.local/bin/agent-ops upkeep --due'
& $wsl @target /usr/bin/env 'HOME=__HOME__' 'PATH=__HOME__/.local/bin:__HOME__/.agents/bin:__HOME__/.bun/bin:/usr/local/bin:/usr/bin:/bin' /bin/sh -c $run
exit $LASTEXITCODE
'@
$runner = $runner.Replace('__DISTRO__', $Distribution).Replace('__USER__', $LinuxUser).Replace('__HOME__', $LinuxHome)
$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($runner))
$exe = [Environment]::SystemDirectory + '\WindowsPowerShell\v1.0\powershell.exe'
if ($DryRun) {
    "Would register $name for $($owner.Name) at sign-in and daily at 09:00 via $exe"
    $runner
    return
}

$action = New-ScheduledTaskAction -Execute $exe -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand $encoded"
$principal = New-ScheduledTaskPrincipal -UserId $owner.Name -LogonType Interactive -RunLevel Limited
$triggers = @(
    New-ScheduledTaskTrigger -AtLogOn -User $owner.Name
    New-ScheduledTaskTrigger -Daily -At '09:00'
)
$settings = New-ScheduledTaskSettingsSet -Hidden -StartWhenAvailable -MultipleInstances IgnoreNew `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 7)
Register-ScheduledTask -TaskPath '\' -TaskName $name -Action $action -Principal $principal `
    -Trigger $triggers -Settings $settings -Force

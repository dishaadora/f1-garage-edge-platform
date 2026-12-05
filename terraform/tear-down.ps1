<#
.SYNOPSIS
  Destroy every AWS resource for one circuit and delete its workspace.

.EXAMPLE
  .\tear-down.ps1 -Circuit monza
  .\tear-down.ps1 -Circuit silverstone -AutoApprove

.NOTES
  Other circuits are untouched: each has its own workspace/state and VPC.
  Written for Windows PowerShell 5.1.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^[a-z0-9-]+$')]
    [string]$Circuit,

    [switch]$AutoApprove
)

$ErrorActionPreference = 'Stop'

function Invoke-Checked {
    param([string]$Exe, [string[]]$Arguments)
    & $Exe @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$Exe $($Arguments -join ' ') failed with exit code $LASTEXITCODE"
    }
}

Push-Location $PSScriptRoot
try {
    Invoke-Checked terraform @('init', '-input=false')

    $workspaces = (& terraform workspace list) -replace '^[\s\*]+', ''
    if ($workspaces -notcontains $Circuit) {
        throw "No workspace named '$Circuit'. Existing: $($workspaces -join ', ')"
    }
    Invoke-Checked terraform @('workspace', 'select', $Circuit)

    # allowed_cidr has no default, so destroy still needs *a* value. It is not
    # used to find resources (state is), so a placeholder is fine.
    $destroyArgs = @('destroy', '-input=false', '-var=allowed_cidr=127.0.0.1/32')
    if ($AutoApprove) { $destroyArgs += '-auto-approve' }

    Write-Host "== terraform destroy ($Circuit)"
    Invoke-Checked terraform $destroyArgs

    # A workspace can only be deleted when it is not selected and its state is empty.
    Invoke-Checked terraform @('workspace', 'select', 'default')
    Invoke-Checked terraform @('workspace', 'delete', $Circuit)

    Write-Host ""
    Write-Host "== Instances still tagged Circuit=$Circuit (should be none):"
    Invoke-Checked aws @(
        'ec2', 'describe-instances',
        '--profile', 'garage', '--region', 'ap-southeast-2',
        '--filters', "Name=tag:Circuit,Values=$Circuit",
                     'Name=instance-state-name,Values=pending,running,stopping,stopped',
        '--query', 'Reservations[].Instances[].[InstanceId,State.Name]',
        '--output', 'text'
    )
}
finally {
    Pop-Location
}

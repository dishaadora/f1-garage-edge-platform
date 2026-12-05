<#
.SYNOPSIS
  Create or update the trackside node for one circuit.

.EXAMPLE
  .\bring-up.ps1 -Circuit monza -SessionId 2024-monza-R
  .\bring-up.ps1 -Circuit monza -SessionId 2024-monza-R -AutoApprove

.NOTES
  To update the firewall after your home IP changes, re-run with the SAME -SessionId.
  A different -SessionId REPLACES the instance (data lost). Always review the plan.
  Written for Windows PowerShell 5.1 (no && / ?? operators).
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^[a-z0-9-]+$')]
    [string]$Circuit,

    [Parameter(Mandatory = $true)]
    [ValidatePattern('^[A-Za-z0-9._-]+$')]
    [string]$SessionId,

    [switch]$AutoApprove
)

$ErrorActionPreference = 'Stop'

function Invoke-Checked {
    # Native exes don't throw on failure in PowerShell; check the exit code.
    param([string]$Exe, [string[]]$Arguments)
    & $Exe @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$Exe $($Arguments -join ' ') failed with exit code $LASTEXITCODE"
    }
}

foreach ($tool in @('terraform', 'aws')) {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
        throw "'$tool' not found on PATH."
    }
}

Push-Location $PSScriptRoot
try {
    Write-Host "== Checking AWS credentials (profile 'garage')"
    Invoke-Checked aws @('sts', 'get-caller-identity', '--profile', 'garage', '--output', 'text')

    Write-Host "== Detecting your public IP"
    $ip = (Invoke-RestMethod -Uri 'https://checkip.amazonaws.com' -TimeoutSec 10).Trim()
    if ($ip -notmatch '^\d{1,3}(\.\d{1,3}){3}$') {
        throw "Could not detect a valid IPv4 address (got '$ip')."
    }
    $cidr = "$ip/32"
    Write-Host "   allowed_cidr = $cidr"

    Write-Host "== terraform init"
    Invoke-Checked terraform @('init', '-input=false')

    Write-Host "== Selecting workspace '$Circuit'"
    Invoke-Checked terraform @('workspace', 'select', '-or-create', $Circuit)

    $applyArgs = @(
        'apply', '-input=false',
        "-var=allowed_cidr=$cidr",
        "-var=session_id=$SessionId"
    )
    if ($AutoApprove) { $applyArgs += '-auto-approve' }

    Write-Host "== terraform apply"
    Invoke-Checked terraform $applyArgs

    Write-Host ""
    Write-Host "== Outputs"
    Invoke-Checked terraform @('output')

    Write-Host ""
    Write-Host "Boot takes a few minutes. Follow it with the ssm_command above, then:"
    Write-Host "  sudo tail -f /var/log/garage-bootstrap.log"
    Write-Host "REMEMBER: run .\tear-down.ps1 -Circuit $Circuit when you are done."
}
finally {
    Pop-Location
}

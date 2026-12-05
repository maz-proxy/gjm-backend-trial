[CmdletBinding()]
param([int]$Port = 8080)

$ErrorActionPreference = "Stop"
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw "Jalankan PowerShell sebagai Administrator untuk mengubah Windows Firewall."
}
if ($Port -lt 1 -or $Port -gt 65535) {
  throw "Port harus berada di antara 1 dan 65535."
}

$ruleName = "Stock Opname Trial HTTPS LAN"
$existingRule = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
if ($existingRule) {
  Remove-NetFirewallRule -DisplayName $ruleName
}
New-NetFirewallRule `
  -DisplayName $ruleName `
  -Direction Inbound `
  -Action Allow `
  -Protocol TCP `
  -LocalPort $Port `
  -Profile Private `
  -RemoteAddress LocalSubnet | Out-Null

Write-Output "Firewall mengizinkan TCP $Port hanya dari LocalSubnet pada profil Private."

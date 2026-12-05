[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$IPAddress,
  [int]$Port = 8080
)

$ErrorActionPreference = "Stop"
$address = $null
if (-not [System.Net.IPAddress]::TryParse($IPAddress, [ref]$address) -or $address.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork) {
  throw "IPAddress harus berupa alamat IPv4."
}

$octets = $IPAddress.Split(".") | ForEach-Object { [int]$_ }
$isPrivateAddress = $octets[0] -eq 10 `
  -or ($octets[0] -eq 192 -and $octets[1] -eq 168) `
  -or ($octets[0] -eq 172 -and $octets[1] -ge 16 -and $octets[1] -le 31)
if (-not $isPrivateAddress) {
  throw "Gunakan alamat IP privat Wi-Fi, bukan alamat internet publik."
}
if ($Port -lt 1 -or $Port -gt 65535) {
  throw "Port harus berada di antara 1 dan 65535."
}

$root = Split-Path -Parent $PSScriptRoot
$certificateDirectory = Join-Path $root "local-backend-certs"
$pfxPath = Join-Path $certificateDirectory "stock-opname-server.pfx"
$rootCertificatePath = Join-Path $certificateDirectory "stock-opname-local-root.cer"
$serverAddressPath = Join-Path $certificateDirectory "server-ip.txt"
$environmentPath = Join-Path $root ".env"
$androidNetworkConfigDirectory = Join-Path $root "android\app\src\main\res\xml-v24"
$androidNetworkConfigPath = Join-Path $androidNetworkConfigDirectory "network_security_config.xml"
$rootCertificateStore = "Cert:\CurrentUser\Root"
$personalCertificateStore = "Cert:\CurrentUser\My"
$ca = $null
$serverCertificate = $null

New-Item -ItemType Directory -Path $certificateDirectory -Force | Out-Null
if (Test-Path -LiteralPath $rootCertificatePath) {
  $previousCertificate = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new($rootCertificatePath)
  $previousTrust = Get-ChildItem -LiteralPath $rootCertificateStore | Where-Object Thumbprint -eq $previousCertificate.Thumbprint
  if ($previousTrust) {
    Remove-Item -LiteralPath "$rootCertificateStore\$($previousTrust.Thumbprint)" -Force
  }
  $previousCertificate.Dispose()
}
if (-not (Test-Path -LiteralPath $environmentPath)) {
  Copy-Item -LiteralPath (Join-Path $root ".env.example") -Destination $environmentPath
}

try {
  $ca = New-SelfSignedCertificate `
    -Subject "CN=Stock Opname Local Root" `
    -CertStoreLocation $personalCertificateStore `
    -KeyUsage CertSign, CRLSign, DigitalSignature `
    -KeyAlgorithm RSA `
    -KeyLength 3072 `
    -KeyExportPolicy NonExportable `
    -NotAfter (Get-Date).AddYears(5) `
    -TextExtension @("2.5.29.19={critical}{text}ca=1")

  $serverCertificate = New-SelfSignedCertificate `
    -Subject "CN=$IPAddress" `
    -Signer $ca `
    -CertStoreLocation $personalCertificateStore `
    -KeyUsage DigitalSignature, KeyEncipherment `
    -KeyAlgorithm RSA `
    -KeyLength 2048 `
    -KeyExportPolicy Exportable `
    -NotAfter (Get-Date).AddDays(397) `
    -TextExtension @(
      "2.5.29.17={text}IPAddress=$IPAddress",
      "2.5.29.37={text}1.3.6.1.5.5.7.3.1"
    )

  $randomBytes = New-Object byte[] 32
  $randomGenerator = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    $randomGenerator.GetBytes($randomBytes)
  } finally {
    $randomGenerator.Dispose()
  }
  $pfxPassphrase = [Convert]::ToBase64String($randomBytes).TrimEnd("=").Replace("+", "-").Replace("/", "_")
  $securePassphrase = ConvertTo-SecureString -String $pfxPassphrase -AsPlainText -Force
  Export-PfxCertificate -Cert $serverCertificate -FilePath $pfxPath -Password $securePassphrase -Force | Out-Null
  Export-Certificate -Cert $ca -FilePath $rootCertificatePath -Type CERT -Force | Out-Null
  Import-Certificate -FilePath $rootCertificatePath -CertStoreLocation $rootCertificateStore | Out-Null
  [System.IO.File]::WriteAllText($serverAddressPath, $IPAddress, [System.Text.UTF8Encoding]::new($false))
  New-Item -ItemType Directory -Path $androidNetworkConfigDirectory -Force | Out-Null
  $androidNetworkConfig = @"
<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
    <base-config cleartextTrafficPermitted="false">
        <trust-anchors>
            <certificates src="system" />
        </trust-anchors>
    </base-config>
    <domain-config cleartextTrafficPermitted="false">
        <domain includeSubdomains="false">$IPAddress</domain>
        <trust-anchors>
            <certificates src="system" />
            <certificates src="user" />
        </trust-anchors>
    </domain-config>
</network-security-config>
"@
  [System.IO.File]::WriteAllText($androidNetworkConfigPath, $androidNetworkConfig, [System.Text.UTF8Encoding]::new($false))

  $environment = [System.IO.File]::ReadAllLines($environmentPath)
  $settings = [ordered]@{
    LOCAL_BACKEND_HOST = $IPAddress
    LOCAL_BACKEND_PORT = [string]$Port
    LOCAL_BACKEND_PFX_PATH = "local-backend-certs/stock-opname-server.pfx"
    LOCAL_BACKEND_PFX_PASSPHRASE = $pfxPassphrase
    LOCAL_BACKEND_ALLOWED_ORIGINS = "https://localhost,https://${IPAddress}:$Port"
  }
  foreach ($setting in $settings.GetEnumerator()) {
    $pattern = "^\s*" + [regex]::Escape($setting.Key) + "="
    $matchingIndex = -1
    for ($index = 0; $index -lt $environment.Length; $index++) {
      if ($environment[$index] -match $pattern) {
        $matchingIndex = $index
        break
      }
    }
    $line = "$($setting.Key)=$($setting.Value)"
    if ($matchingIndex -ge 0) {
      $environment[$matchingIndex] = $line
    } else {
      $environment += $line
    }
  }
  [System.IO.File]::WriteAllLines($environmentPath, $environment, [System.Text.UTF8Encoding]::new($false))

  Write-Output "HTTPS lokal disiapkan untuk https://$IPAddress`:$Port"
  Write-Output "Root CA sudah dipercaya oleh akun Windows ini."
  Write-Output "Sertifikat publik untuk perangkat lain: $rootCertificatePath"
  Write-Output "APK Android akan mempercayai sertifikat user hanya untuk IP $IPAddress (Android 7+)."
  Write-Output "Restart server setelah menjalankan scripts/allow-private-lan.ps1 sebagai Administrator."
} finally {
  if ($serverCertificate) {
    Remove-Item -LiteralPath "$personalCertificateStore\$($serverCertificate.Thumbprint)" -Force -ErrorAction SilentlyContinue
  }
  if ($ca) {
    Remove-Item -LiteralPath "$personalCertificateStore\$($ca.Thumbprint)" -Force -ErrorAction SilentlyContinue
  }
}

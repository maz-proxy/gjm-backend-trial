# Stock Opname — local backend trial

This trial keeps active Stock Opname data and files on the laptop running the app. Supabase is not used for login, active data, chat, or files. Completed sessions are also kept locally; an optional archive-only Supabase outbox exists but is disabled by default.

> This is a separate trial project. Do not copy its configuration into the original project, deploy it, or enable cloud sync until the local setup and archive migration have been reviewed. The old Supabase login/admin functions and setup schema have been removed; only the optional completed-archive integration remains.

## Requirements

- Node.js 24 or newer
- PowerShell on Windows

## Run locally

From this folder:

```powershell
npm.cmd ci
Copy-Item .env.example .env
npm.cmd run setup:owner
npm.cmd run start:local
```

The one-time owner setup creates the `indra` account and prints a temporary password. Save it securely, sign in at `http://127.0.0.1:8080`, and replace it when prompted. Keep the server terminal open while using the app. By default, the server binds only to `127.0.0.1`; this deliberately limits access to the laptop.

## Use on the same Wi-Fi

The server can serve laptops and phones on the same trusted Wi-Fi using HTTPS. Do not use a guest Wi-Fi network with client isolation, and do not configure router port forwarding.

1. Reserve the laptop's Wi-Fi IPv4 address in the router so it does not change. Find the current address in PowerShell:

   ```powershell
   Get-NetIPAddress -InterfaceAlias "Wi-Fi" -AddressFamily IPv4
   ```

2. From this project folder, create a local HTTPS certificate for that private address. This installs the local root certificate into the current Windows user's trust store, creates an ignored `.env`, and prepares an Android network policy scoped to that server IP:

   ```powershell
   powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\setup-local-lan.ps1 -IPAddress 192.168.1.25
   ```

   The temporary execution-policy setting applies only to that PowerShell process. Replace the example address with the laptop's actual reserved address. If that address changes later, rerun setup and reinstall the generated root certificate on connected devices.

3. Set the Wi-Fi network profile to **Private** in Windows **Settings → Network & Internet → Wi-Fi → [connected network]**. In an elevated PowerShell opened in this folder, create the firewall rule:

   ```powershell
   powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\allow-private-lan.ps1
   ```

   The rule allows TCP port 8080 only from the local subnet on the Private profile.

4. Transfer `local-backend-certs\stock-opname-local-root.cer` to each phone over a trusted method and install it as a **CA certificate** in the phone's certificate settings. This is a private local certificate authority; do not install it on devices you do not control.
5. If `data\` does not exist yet, create the Owner once with `npm.cmd run setup:owner`; save the printed temporary password securely. Then start the server with `npm.cmd run start:local`.
6. On another device connected to the same Wi-Fi, open `https://[laptop-ip]:8080` (for example `https://192.168.1.25:8080`). The Android debug APK can use the same URL in **Alamat server laptop**; its network policy trusts user-installed CA certificates only for this IP. Rebuild the APK after running the certificate setup.

Keep the server terminal open and prevent the laptop from sleeping during stock opname. A laptop restart requires starting the server again. HTTPS protects credentials and data in transit; local accounts and data still depend on securing the laptop and backing up `data\`.

## Local data and backups

The default data directory is `data\`, which is ignored by Git. It contains the SQLite database and uploaded files. Stop the server cleanly before backing up the whole directory, and store the backup somewhere access-controlled. Keep independent backup copies; this laptop is the active data host.

Completed sessions remain in the local database. The Owner can see local storage usage and the archive outbox status in **Kelola Akun → Pemakaian Storage**.

## Optional Supabase archive sync

Cloud sync is intentionally off. No Supabase connection or migration is performed by the default setup. Do not add production credentials or enable sync as part of routine local testing.

The sync code requires all of the following to be configured explicitly in the server's private `.env`:

- `ENABLE_SUPABASE_ARCHIVE_SYNC=true`
- `SUPABASE_ARCHIVE_URL` set to the intended Supabase project URL
- `SUPABASE_ARCHIVE_SERVICE_ROLE_KEY` set to that project's service-role key

The server only uploads completed-session archive payloads from its local outbox. The key must remain server-side, must never be placed in browser code or committed, and the matching archive table migration must be reviewed and applied to the intended project first. Treat each uploaded archive as sensitive operational data.

## Tests

```powershell
npm.cmd run test:local
```

The test uses a temporary SQLite directory and a loopback-only ephemeral port. Archive sync is explicitly disabled during the test.

## Android

Build the Android debug APK with `npm.cmd run android:apk` after local LAN HTTPS setup. The generated Android policy trusts user-installed certificates only for the configured laptop IP; other connections continue to use system certificates. Camera access and multi-device stock-opname flows still need a real-device acceptance test before live use or distribution.

## Publishing

This trial is not a static GitHub Pages app. Its frontend requires the local API, so publishing `index.html` alone would create a non-working deployment. The GitHub Pages deployment workflow has been removed. No repository push or deployment is part of this setup.

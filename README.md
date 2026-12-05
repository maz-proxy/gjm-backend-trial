# Stock Opname — local backend trial

This trial keeps active Stock Opname data, chat, and files on the laptop running the app. Supabase is not used for login or active data. Completed sessions remain local by default; an optional outbox can sync finished archives and workbooks, and the Owner can restore them from Supabase. Cloud sync is disabled by default.

Logged-in staff share the same active workspace and chat through the laptop backend. Shared-state writes are debounced by 100 ms, and updates stream to connected browsers. If the stream is unavailable, clients retry it and refresh shared state every second until it reconnects. Live session and chat traffic does not use Supabase egress.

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

4. Transfer only `local-backend-certs\stock-opname-local-root.cer` to each staff device over a trusted method. Never transfer the server `.pfx` file or its passphrase. Install the `.cer` as a trusted root/CA certificate on each device:
   - **Android:** Open **Settings → Security & privacy → More security settings → Encryption & credentials → Install a certificate → CA certificate**. Names vary by Android version and manufacturer. Complete the confirmation, then restart Chrome.
   - **iPhone/iPad:** Open the `.cer` profile and install it from **Settings → Profile Downloaded** or **General → VPN & Device Management**. Then enable it under **Settings → General → About → Certificate Trust Settings → Enable Full Trust for Root Certificates**.
   - **Windows:** Run `certmgr.msc`, import the `.cer` under **Current User → Trusted Root Certification Authorities → Certificates**, then restart Chrome or Edge.
   - **macOS:** Import the `.cer` into **Keychain Access**. Open the certificate, expand **Trust**, and set **When using this certificate** to **Always Trust**; restart Safari or Chrome.

   This is a private local certificate authority. Install it only on devices you control. If the certificate or server IP changes, rerun the setup and install the new root certificate on every staff device.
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

The server uploads completed-session payloads and their source workbooks from its local outbox. The private Supabase bucket and archive table are provisioned by `supabase\migrations\20261204000100_stock_opname_archives.sql`; review that migration and apply it manually to the intended Supabase project before enabling sync. The Owner can list cloud archives in **Session SO** and import one to the local server, including its workbooks, before opening or restoring it. The service-role key remains server-side and must never be placed in browser code or committed. Treat archived stock data as sensitive operational data.

## Tests

```powershell
npm.cmd run test:local
```

The test uses a temporary SQLite directory and a loopback-only ephemeral port. Archive sync does not contact a live Supabase project.

## Android

Build the Android debug APK with `npm.cmd run android:apk` after local LAN HTTPS setup. The generated Android policy trusts user-installed certificates only for the configured laptop IP; other connections continue to use system certificates. Camera access and multi-device stock-opname flows still need a real-device acceptance test before live use or distribution.

## Publishing

Vercel deploys the frontend from this GitHub repository; authentication and data still use the HTTPS local backend. The browser login page has an **Alamat server laptop** setting. Set it to the laptop's HTTPS address on every device. `gjm.is-cool.dev` redirects to the canonical Vercel origin `https://www.gjm.is-cool.dev`, which is allowlisted by the backend. Vercel hosts only the frontend; it does not host or wake the laptop backend. The laptop must be running and reachable on the same trusted Wi-Fi; browsers must trust the local certificate authority and may ask permission to access devices on the local network.

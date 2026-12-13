# Home Server & Israeli Residential VPN Setup (ASUS TUF FX504G)

Turn your **ASUS TUF FX504G** (Intel i7 `x86_64` + Gigabit Ethernet) at home in Israel into:
1. A private HTTPS server hosting this webapp (`https://fx504.<tailnet>.ts.net`), with Yad2 collection running cleanly from your residential Israeli ISP IP and Gemini API handling LLM analysis headlessly.
2. A personal **Israeli residential VPN server** (Tailscale **Exit Node**) so your phone and travel laptop appear at home in Israel when you travel abroad.

### Why Tailscale Solves Dynamic Home IPs & CGNAT
- **Constantly changing ISP IP:** `tailscaled` tracks your IP automatically and updates your MagicDNS endpoint in seconds—no DDNS client or manual IP updates needed.
- **CGNAT-proof & zero open router ports:** Works even if your Israeli ISP puts your line behind Carrier-Grade NAT, with zero port-forwarding exposed to the public internet.
- **Residential IP reputation:** Traffic exits through your own Israeli home internet (including DNS queries), avoiding datacenter VPN blocks on Israeli banks, `gov.il`, and Yad2.

---

## Choose Your Path

| Path | Hardware Needed | Difficulty & Time | Reliability |
| :--- | :--- | :--- | :--- |
| **Path A: Keep Windows** *(Start today)* | **None (zero USB drive)** | Easy (~20–30 min) | Good (watch Windows Update auto-reboots) |
| **Path B: Ubuntu Server 24.04 LTS** *(Upgrade later)* | One 8 GB+ USB flash drive | Moderate (~45 min) | Rock-solid 24/7 (~300 MB RAM, silent dGPU) |

---

## Path A: Keep Windows on the FX504G (Zero USB Drive Required)

### 1. Hardware & Windows Power Prep
1. Connect the FX504G to your home router via **Ethernet cable** (avoid Wi-Fi dropouts).
2. Open **Control Panel -> Power Options -> Choose what closing the lid does**:
   - **When I close the lid (Plugged in):** `Do nothing`
   - **Put the computer to sleep (Plugged in):** `Never`
   - *Thermal tip:* Leave the lid propped slightly ajar (2–3 cm) so the hinge exhaust stays unobstructed.
3. Cap battery charging at **60%** so the laptop doubles as a built-in mini-UPS without swelling:
   - Open **MyASUS -> Device Settings -> Battery Health Charging -> Maximum Lifespan Mode (60%)**.

### 2. Install Prerequisites & App
1. Install **Git for Windows**, **Google Chrome**, and **Node.js 24 LTS** (`x64`).
2. Clone and build the app:
   ```powershell
   git clone https://github.com/amitay140/real-estate-simulator.git C:\srv\real-estate-simulator
   cd C:\srv\real-estate-simulator
   npm ci
   npm run build
   ```
3. Copy `.env.example` to `.env` and fill in:
   - `GEMINI_API_KEY=...` *(always rotate any key previously pasted into chat or logs)*
   - `RE_SIM_ALLOWED_ORIGINS=https://<your-machine>.<your-tailnet>.ts.net`
   - `RE_SIM_AUTO_GIT_COMMIT=0`
   *(Optional: if your Gemini key uses Vertex AI Express Mode, `GEMINI_API_BACKEND=auto` detects `AQ.*` keys automatically, or set `GEMINI_API_BACKEND=vertex-express`.)*

### 3. Register Auto-Start Server & Daily SQLite Backup
Open **PowerShell as Administrator**:
```powershell
cd C:\srv\real-estate-simulator
powershell -ExecutionPolicy Bypass -File .\deploy\windows\install-task.ps1
```
This registers two Scheduled Tasks that start even before login:
- `RealEstateSimulatorServer` (runs `scripts/start-supervised.js` with auto-restart)
- `RealEstateSimulatorBackup` (runs `scripts/backup-db.js` daily at `04:15` using WAL-safe `VACUUM INTO`)

### 4. Configure Tailscale (Exit Node + Private HTTPS)
1. Install **Tailscale for Windows** and sign in.
2. Right-click the Tailscale tray icon -> **Preferences -> Run unattended** (so Tailscale runs before interactive Windows login after any reboot).
3. In an Administrator PowerShell prompt:
   ```powershell
   tailscale up --advertise-exit-node
   tailscale serve --bg http://127.0.0.1:8787
   ```
4. In the [Tailscale Admin Console](https://login.tailscale.com/admin/machines) on your FX504G node:
   - **Edit route settings -> Use as exit node** (enable it).
   - **Disable key expiry** (otherwise the server disconnects every 180 days).
   - Under **DNS**, enable **MagicDNS** and **HTTPS Certificates**.
5. Put the exact HTTPS origin (`https://<machine>.<tailnet>.ts.net`) in `.env` as `RE_SIM_ALLOWED_ORIGINS`, then restart the task:
   ```powershell
   Restart-ScheduledTask -TaskName RealEstateSimulatorServer
   ```

### 5. Remote Recovery (Recommended Before Traveling)
Enable Windows OpenSSH Server in Administrator PowerShell so you can SSH into the FX504G over Tailscale:
```powershell
Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0
Start-Service sshd
Set-Service -Name sshd -StartupType Automatic
```
*(To reduce surprise Windows Update reboots during a trip, set Active Hours to max and pause Windows Updates in Settings right before departing.)*

---

## Path B: Ubuntu Server 24.04 LTS (When You Have Any 8 GB+ USB Stick)

Ubuntu Server removes Windows Update reboots, keeps idle RAM near ~300 MB, lets you disable the discrete NVIDIA GPU so the FX504G stays cool and quiet, and uses native `systemd` services.

1. Flash **Ubuntu Server 24.04 LTS (`amd64`)** to an 8 GB+ USB stick and install onto the FX504G (Ethernet plugged in, **skip disk encryption** so power reboots do not hang waiting for a passphrase, enable OpenSSH during install).
2. **Disable sleep & lid suspend:**
   ```bash
   sudo sed -i 's/^#\?HandleLidSwitch=.*/HandleLidSwitch=ignore/; s/^#\?HandleLidSwitchExternalPower=.*/HandleLidSwitchExternalPower=ignore/; s/^#\?IdleAction=.*/IdleAction=ignore/' /etc/systemd/logind.conf
   sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target
   sudo systemctl restart systemd-logind
   ```
3. **Power-gate unused NVIDIA dGPU (saves 10–25W idle heat & fan noise):**
   ```bash
   sudo apt-get purge -y 'nvidia-*' || true
   echo 'blacklist nouveau' | sudo tee /etc/modprobe.d/blacklist-nouveau.conf
   sudo update-initramfs -u
   ```
4. **Install Node 24 LTS + official Google Chrome (`.deb`) + Tailscale:**
   ```bash
   curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
   sudo apt-get install -y nodejs git build-essential
   curl -fsSL https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb -o /tmp/chrome.deb
   sudo apt-get install -y /tmp/chrome.deb && rm -f /tmp/chrome.deb
   curl -fsSL https://tailscale.com/install.sh | sh
   ```
5. **Enable IP forwarding, Tailscale Exit Node, Tailscale SSH, and `tailscale serve`:**
   ```bash
   sudo cp deploy/linux/99-tailscale-forwarding.conf /etc/sysctl.d/99-tailscale.conf
   sudo sysctl --system
   sudo tailscale up --advertise-exit-node --ssh
   sudo tailscale serve --bg http://127.0.0.1:8787
   ```
   Approve **Use as exit node**, **Disable key expiry**, and enable **HTTPS Certificates** in the Tailscale Admin Console.
6. **Install app, `.env`, battery cap, and `systemd` services:**
   ```bash
   npm ci && npm run build
   cp .env.example .env   # Fill GEMINI_API_KEY, RE_SIM_ALLOWED_ORIGINS, RE_SIM_AUTO_GIT_COMMIT=0
   sed "s|__USER__|$USER|g; s|__REPO_DIR__|$PWD|g" deploy/linux/real-estate-simulator.service | sudo tee /etc/systemd/system/real-estate-simulator.service
   sed "s|__USER__|$USER|g; s|__REPO_DIR__|$PWD|g" deploy/linux/real-estate-backup.service | sudo tee /etc/systemd/system/real-estate-backup.service
   sudo cp deploy/linux/real-estate-backup.timer /etc/systemd/system/
   sudo cp deploy/linux/asus-battery-charge.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now asus-battery-charge.service real-estate-simulator.service real-estate-backup.timer
   ```

---

## Traveling Abroad Checklist

1. **Test before leaving Israel:** Turn off Wi-Fi on your phone (use cellular), enable Tailscale, select the FX504G as your **Exit Node**, and open `https://<machine>.<tailnet>.ts.net` + check `https://ifconfig.me` (confirm your Israeli ISP IP).
2. **Use the in-app human-gate modal:** When Yad2 triggers a challenge, solve it directly inside the app's remote viewport modal from your phone or travel laptop—no desktop GUI on the FX504G needed.
3. **Update code remotely (zero SSH required):** Push commits from your laptop to `origin/main`. Within ~60 seconds (or immediately after clicking the header **עדכונים** button), the in-app Hot Restart pill appears; click **משוך והפעל מחדש** to run `git pull --ff-only`, auto-install dependencies if `package-lock.json` changed, rebuild `dist/`, and restart cleanly. *(SSH fallback: `ssh <user>@<machine>`, `git pull && npm run build`.)*
4. **Sync backups off-box (optional):** Point `rclone` / OneDrive / Google Drive at `data/backups/` (`npm run backup:db`) so snapshots survive even a dead laptop SSD.

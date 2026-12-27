# SMEazy POS — Headless Linux Mini PC / Raspberry Pi LAN Host (`v4.2.0`)

Use this isolated deployment kit when a venue operates **exclusively with Android waiter & kitchen tablets** (no Windows counter PC) and still requires **100% offline, instant local Wi-Fi order-to-KDS sync**.

Plugging a low-power Linux Mini PC (Intel N100/Ubuntu/Debian) or **Raspberry Pi 4 / 5** directly into the venue router via Ethernet gives all Android tablets a rock-solid local `HOST_SERVER` on `0.0.0.0:8000` with persistent SQLite WAL storage and a single authoritative Supabase Cloud Sync & Backup worker.

---

## Architecture

- **Linux Mini PC / Raspberry Pi (`HOST_SERVER`):** Runs the compiled `smeazy-api` binary on `0.0.0.0:8000` with persistent `/var/lib/smeazy/smeazy.db`, handles all local Wi-Fi POS/KDS traffic with zero internet required, and runs the single Supabase Outbox Sync & Backup worker.
- **Android Waiter / Kitchen Tablets (`LAN_CLIENT`):** Pair once to `http://<STATIC-LAN-IP>:8000` via **Set Up SMEazy POS → Connect to Counter PC / Mini PC** (zero license key re-entry, zero local TCP server on Android).

---

## Option A — Native `systemd` Installation (Ubuntu / Debian / Raspberry Pi OS)

### 1. Assign a Static LAN IP & Check Wi-Fi Router Settings
1. Connect the Mini PC / Raspberry Pi to your venue router via **Ethernet** (recommended over Wi-Fi).
2. In your router DHCP reservations, bind a static private IPv4 address (e.g. `192.168.1.50`) to this device's MAC address.
3. Ensure **AP Isolation / Client Isolation** is **DISABLED** on the venue Wi-Fi SSID so Android tablets can reach `192.168.1.50:8000`.

### 2. Build or Download `smeazy-api`
On the Linux Mini PC or Raspberry Pi (with Rust stable installed):
```bash
git clone https://github.com/k-nkoroi/smeazy-pos.git
cd smeazy-pos
cargo build --release -p smeazy-api -j 1
sudo install -m 0755 target/release/smeazy-api /usr/local/bin/smeazy-api
```
*(Or download the prebuilt `smeazy-api-linux-x86_64` / `smeazy-api-linux-aarch64` release binary from your GitHub Release / Structellect Portal.)*

### 3. Configure Service User, Data Directory & Environment File
```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin smeazy || true
sudo mkdir -p /var/lib/smeazy /etc/smeazy
sudo chown -R smeazy:smeazy /var/lib/smeazy

# Copy template and generate a strong 64-hex-char JWT_SECRET
sudo cp deploy/lan-host/smeazy.env.example /etc/smeazy/smeazy.env
sudo chmod 600 /etc/smeazy/smeazy.env
sudo chown root:smeazy /etc/smeazy/smeazy.env
openssl rand -hex 32   # Paste output into JWT_SECRET inside /etc/smeazy/smeazy.env
sudo nano /etc/smeazy/smeazy.env
```

### 4. Install & Start the `systemd` Service
```bash
sudo cp deploy/lan-host/smeazy-api.service /etc/systemd/system/smeazy-api.service
sudo systemctl daemon-reload
sudo systemctl enable --now smeazy-api
sudo systemctl status smeazy-api
```

### 5. Open Firewall & Verify Health
```bash
# If UFW is active:
sudo ufw allow 8000/tcp comment "SMEazy POS LAN Host"

# Verify health from the host or any LAN tablet:
curl http://127.0.0.1:8000/health
```

### 6. Pair Your Android Tablets
1. Open **SMEazy POS** on each Android tablet.
2. Select **Connect to Counter PC / Mini PC**.
3. Enter `192.168.1.50` (port `8000`), tap **Test Connection** (confirm green latency & company name), and tap **Join**.
4. Staff sign in immediately with their 4-digit PIN or email/password.

---

## Option B — Docker / Docker Compose Deployment

```bash
cd deploy/lan-host
cp smeazy.env.example .env
# Edit .env and set a strong random JWT_SECRET (never commit .env!)
docker compose up -d --build
docker compose logs -f smeazy-api
```

Data persists across container rebuilds inside the named volume `smeazy_data` (`/var/lib/smeazy/smeazy.db`).

---

## Backups & Security Notes
- Never commit `/etc/smeazy/smeazy.env` or `.env`.
- Never place a Supabase `service_role` key inside environment files; configure authenticated Supabase Cloud Sync & private `pos-backups` snapshots via **Settings → Connection & Cloud Sync** from any paired Admin terminal.
- To take a cold local copy of the SQLite database safely while running:
  ```bash
  sqlite3 /var/lib/smeazy/smeazy.db ".backup '/var/lib/smeazy/smeazy-manual-backup.db'"
  ```

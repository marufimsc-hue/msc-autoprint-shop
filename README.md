# Self-Service QR Auto-Print System

A complete, **zero-dependency Node.js web app** for Xerox / Print shops. Customers scan your shop QR code, upload documents (photos or PDFs), crop extra borders, rotate orientation, remove mistaken files, choose a printer, pick **Black & White (₹5 default)** or **Color (₹10 default)**, set copies, pay via **UPI QR** (or Test Mode), and automatically print!

Includes a full **PIN-protected Admin Panel** with a **Master ON/OFF Approval Control Switch**, live print queue with **Allow & Print / Deny** buttons, customizable rates, printer management, and printable QR poster.

---

## Quick Start (Shop Windows PC)

### 1. Install Node.js (One-Time Setup)
Node.js is not currently installed on this PC. Install the LTS version once using either method:
- **Winget (PowerShell):**
  ```powershell
  winget install OpenJS.NodeJS.LTS
  ```
- **Or download installer:** https://nodejs.org (choose **LTS**)

*(No `npm install` is needed — this app uses zero external npm packages!)*

### 2. Start the Server
Double-click **`START.bat`** (or run `node server.js` in this folder).

It will print your URLs:
- **Customer Upload Page:** `http://<Your-LAN-IP>:3000/`
- **Printable Shop QR Poster:** `http://<Your-LAN-IP>:3000/qr`
- **Admin Panel:** `http://localhost:3000/admin`
- **Default Admin PIN:** `1234` *(change immediately in Admin Panel → Payment & Control)*

> **Windows Firewall Tip:** When Windows asks whether to allow Node.js on Private Networks, click **Allow Access** so customers on your shop Wi-Fi can open the QR page on their phones.

---

## How to Configure Your Shop

Open **Admin Panel (`/admin`)**:
1. **Print Approval Control (Top Bar ON/OFF Switch):**
   - **ON (Manual Approval):** Paid jobs appear in your live queue with **Allow & Print** and **Deny** buttons.
   - **OFF (Auto-Print):** Confirmed paid jobs print automatically without waiting.
2. **Rates & Shop Info:** Change shop name, B&W rate (default `₹5`), Color rate (default `₹10`), billing mode (`Per Page × Copies` or `Flat Per Copy`), default color mode, default copies, and max copies.
3. **Printers:** Click **Detect Windows Printers** to pull your installed printers (`EPSON M15140 Series`, `EPSON L11050 Series`, `Brother DCP-L2605DW Printer`, `Brother DCP-B7535DW series Printer`, etc.), choose your **Default Printer**, and toggle whether customers may select a different printer.
4. **Payment & Control:**
   - Enter your **UPI ID** (e.g., `yourshop@ybl`) and Payee Name to generate live dynamic UPI QR codes for PhonePe, GPay, and Paytm.
   - Toggle **Test Mode** ON while testing (adds a simulated instant-payment button), then turn it **OFF** for live customers.
   - Change your **Admin PIN**.
5. **Shop QR Code:** Open **QR Poster (`/qr`)** and click **Print QR Poster** to stick on your shop counter.

---

## PDF Silent Printing Note
- **Images (JPG, PNG, WebP)** print silently out of the box with exact **Copy Count**, **Color / B&W**, and **Auto Fit-to-Page** via Windows `System.Drawing.Printing`. (WebP images are automatically converted to JPEG by the browser.)
- **PDF files:** For best silent PDF printing with full Color/B&W & Copy control, install free **SumatraPDF** (`winget install SumatraPDF.SumatraPDF`). If SumatraPDF is not installed, the helper falls back to Windows' default PDF `PrintTo` verb.

---

## Netlify (Frontend) + Render (Backend) — Shop & Home 24/7

To access your shop's print system from **both the shop and home**:

1. **Push this project to GitHub** (`.gitignore` already protects `data/` and `firebase-service-account.json`).
2. **Deploy Backend on Render:**
   - Sign in at https://render.com → **New + → Blueprint** → pick your GitHub repo (`render.yaml` is already included!).
   - Set these env vars in Render:
     - `INITIAL_ADMIN_PIN` = your strong Admin PIN
     - `FIREBASE_SERVICE_ACCOUNT_JSON` = paste contents of `data/firebase-service-account.json`
     - `ALLOWED_ORIGINS` = your Netlify URL (e.g. `https://your-shop.netlify.app`)
     - `PUBLIC_BASE_URL` = your Netlify URL
   - Note your live Render backend URL (e.g., `https://autoprint-backend.onrender.com`).
3. **Connect Frontend to Render:**
   - Open `public/js/config.js` and set `RENDER_API_URL` to your Render URL (no trailing slash), then push to GitHub.
4. **Deploy Frontend on Netlify:**
   - Sign in at https://app.netlify.com → **Add new site → Import an existing project** → pick your GitHub repo (`netlify.toml` auto-publishes `public/` with clean `/admin` and `/qr` routes!).
   - Copy your Netlify URL and make sure it matches `ALLOWED_ORIGINS` and `PUBLIC_BASE_URL` in Render.
5. **Connect Shop Printers:**
   - On your Windows shop PC, run `START-AGENT.bat` with:
     - `SERVER_URL` = your Render backend URL
     - `AGENT_KEY` = copied from **Admin Panel → Payment & Control**
   - Now orders submitted from anywhere (shop Wi-Fi, customer mobile data, or home) print automatically on your Epson/Brother printers!

*(Note: On Render's Free tier, uploaded document files clear on server restart/sleep, while all shop settings, rates, printers, and job history stay safely persisted in Firebase Cloud Firestore.)*

---

## Hosting Online Later (Single-Server Option)

Because this is a pure Node.js app, you can deploy it directly to **Render**, **Railway**, **Fly.io**, or any **VPS** with:
- **Start Command:** `npm start`
- **Env Variables (optional):** see `.env.example`

When hosted online:
1. In **Admin Panel → Rates & Shop Info**, set **Public / QR Base URL** to your domain (e.g., `https://print.myshop.com`).
2. In **Admin Panel → Payment & Control**, set **Print Dispatch Mode** to **Cloud Print Agent** and copy the **Agent Key**.
3. On your Windows shop PC, double-click **`START-AGENT.bat`** (or run `print-agent.js` with `SERVER_URL` and `AGENT_KEY`). It will automatically sync your shop printers, pull approved/auto-printed jobs, print them silently, and update customer status screens in real time!

---

## Firebase / Cloud Firestore Integration

A zero-dependency Cloud Firestore sync module (`lib/firestore-sync.js`) is built right into the server! It backs up and syncs **shop settings, rates, printers, UPI info, and print job history** while keeping uploaded document binaries local in `data/uploads/` (since Firestore has a 1 MB per-document limit).

### Option 1: Production (Recommended — Locked Rules)
1. In **Firebase Console → Project Settings → Service accounts**, click **Generate new private key**.
2. Save the downloaded JSON file as **`data/firebase-service-account.json`** (automatically ignored by `.gitignore`) — OR paste its contents into the `FIREBASE_SERVICE_ACCOUNT_JSON` env variable when hosting online.
3. Publish the locked-down rules from **`firestore.rules`** (`allow read, write: if false;`) in Firebase Console → Firestore → Rules. Because your server authenticates with the Service Account, it has secure access while blocking public attackers!
4. Open **Admin Panel → Firebase**, turn **Enable Cloud Firestore Sync** ON, enter your **Project ID**, and click **Save → Test Connection**.

### Option 2: Quick Setup (Web API Key)
1. In **Firebase Console → Project Settings → General / Your apps**, copy your **Project ID** and **Web API Key**.
2. Paste them into **Admin Panel → Firebase**, toggle ON, click **Save Firebase Settings**, and test with **Test Connection**.
   *(In Web API Key mode without a Service Account, sensitive secrets like `adminPinHash` and `agentKey` are intentionally kept local and NOT uploaded to Firestore.)*

> **Security Warning:** Do **not** leave open Firestore rules (`allow read, write: if request.time < timestamp.date(2050, 1, 29)`) active on a live shop database. Anyone with your Project ID could read or wipe your data. Switch to Option 1 (Service Account + `firestore.rules`) for live use.

---

## Project Structure

```text
├── server.js                  # Zero-dependency Node.js backend, REST API, SSE live updates
├── lib/firestore-sync.js      # Zero-dependency Cloud Firestore sync (Service Account or Web API Key)
├── firestore.rules            # Secure locked-down Firestore rules for production
├── print-agent.js             # Standalone Windows agent for online/cloud hosting mode
├── scripts/print-windows.ps1  # Silent Windows printer listing & image/PDF printing helper
├── START.bat                  # Double-click local server launcher (Windows)
├── START-AGENT.bat            # Double-click cloud print agent launcher (Windows)
├── package.json               # Metadata & npm start/agent scripts
├── .env.example               # Optional environment configuration
└── public/
    ├── index.html             # Customer self-service upload, crop/rotate, print & pay app
    ├── admin.html             # Admin panel with live queue, ON/OFF control & settings
    ├── qr.html                # Printable Shop QR Poster stand
    ├── css/styles.css         # Responsive mobile/kiosk styling
    └── js/
        ├── qrcode.js          # 100% offline standards-compliant QR generator (SVG/Canvas)
        ├── cropper.js         # Touch-friendly HTML5 Canvas crop & rotate editor
        ├── customer.js        # Customer 4-step workflow & live SSE status
        └── admin.js           # Admin queue, live SSE alerts, printer & settings editor
```

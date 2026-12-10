# NoteJotter

**A private, zero-cloud sticky note, live clipboard, P2P file sharing, Live Type, and offline OCR bridge between Windows PC and Android.**

No accounts, no cloud databases, no ads, and no tracking. NoteJotter works completely offline as a minimalist sticky note app, and pairs your devices directly in seconds via QR code so your text, files, and voice dictation stay strictly on your own hardware.

---

## Key Features

### Sync & Connectivity (Zero Cloud Required)
- **Instant Wi-Fi Sync:** Your Windows PC runs an embedded local sync host — scan the QR code from your Android phone (or tap **Find PC on Wi-Fi**) to connect directly over your local network.
- **1-Click Direct Internet Link (Different Networks):** Need to sync over mobile data or from another Wi-Fi? Start a 1-click encrypted tunnel directly from your PC — traffic routes straight to your PC with zero third-party hosting or accounts.
- **Android ↔ Android Direct Sync:** Turn any Android phone into a local Wi-Fi host and scan its QR code from a second Android device.
- **End-to-End Encryption (AES-256-GCM) & PIN Lock:** Notes, history, and file transfers are encrypted client-side. Every session is protected by a 4-digit PIN (with automatic brute-force lockout), plus one-tap PIN/key rotation and device kick controls.

### Productivity Power Tools
- **Live Type to Cursor (Phone → MS Word / Any PC App):** Type or voice-dictate on your phone and watch it appear live wherever your cursor is blinking on Windows — **MS Word, Google Docs, Notepad, WhatsApp, Slack, VS Code, or any text box**. Uses native Win32 keystroke injection (`SendInput`) so it preserves Word formatting and never touches your clipboard.
- **Offline Scan Text (OCR):**
  - **Android:** Tap the **Scan Text** button in the bottom bar to open a full-screen camera scanner (with flashlight toggle & gallery photo picker) powered by bundled on-device ML Kit OCR.
  - **Windows PC:** Tap **Scan Text** to pick any image or screenshot and extract text offline using Windows' built-in OCR engine (0 MB added).
- **Direct P2P File Sharing & Unified Files Library:**
  - Attach files per note (images, PDFs, documents, APKs, etc.) or press **`Ctrl + V`** on PC to attach screenshots instantly.
  - Drag received files directly out of NoteJotter into chats, folders, or other apps on Windows.
  - Access every file across all notes from the **History → Files** tab and re-download anytime both devices are connected.

### Minimalist Design & Customization
- **5 Built-In Themes + Custom Color Picker:** Choose from *Notepad*, *Apple Clean*, *Midnight*, *Warm Paper*, and *Ocean*, and customize the accent/header color with an unrestricted color picker.
- **Desktop Mini Widget & Pin on Top:** Shrink NoteJotter into a compact floating sticky-note widget (`280px`) with always-on-top pinning and seamless transparent window controls.
- **Smart Note History:** Automatic local history with relative timestamps (*Today*, *Yesterday*, *2 days ago*, *Last Tuesday*), search, and instant restore.
- **In-App Windows OTA Updates:** Check for updates, download the new Windows installer directly inside the app with a live progress bar, and click **Restart & Install** to close NoteJotter and launch setup automatically.

---

## How to Use

### 1. Pair Your Phone & PC (Same Wi-Fi)
1. Open **NoteJotter** on your Windows PC.
2. Click the **IP / QR badge** in the top-left header to show the pairing QR code.
3. Open **NoteJotter** on your Android phone, tap the **Scan QR** icon in the top-right, and scan the PC's QR code.
4. Both devices are now paired — anything you type or attach syncs in real time.
   - *Tip:* You can also go to **Settings → Connection → Find PC on Wi-Fi** on Android to discover your PC automatically without scanning.

### 2. Connect Across Different Networks (Mobile Data / Remote Wi-Fi)
1. On your Windows PC, open the **QR / Pairing** modal and switch to the **Internet** tab.
2. Click **Start Direct Internet Link** — NoteJotter creates a secure `https://` tunnel straight to your PC and updates the QR code.
3. Scan the QR code (or share the invite link) with your Android phone to sync from anywhere, with everything still hosted only on your PC.

### 3. Pair Android ↔ Android Directly
1. On the host Android phone, tap the **QR Host** button in the top header to start a local room and display a QR code.
2. On the second Android phone (on the same Wi-Fi or mobile hotspot), tap **Scan QR** and scan the code.

### 4. Use Live Type to Cursor (Type on Phone → Into MS Word or Any PC App)
1. Make sure your phone and PC are paired.
2. On your Windows PC, click the **Keyboard** icon in the top-right header pill and switch **Live Type** to **ON**.
3. Click into **MS Word**, Google Docs, WhatsApp, or any writable text box on your PC.
4. Type or use voice dictation on your phone — your words appear live at your PC cursor (including Backspace, Enter, and nearby autocorrect fixes).
5. Switch **Live Type** back to **OFF** when you're done. *(It automatically pauses whenever NoteJotter itself is focused.)*

### 5. Extract Text from Images (Offline Scan Text / OCR)
- **On Android:** Tap the **Scan Text** icon in the bottom toolbar → point your camera at any page, receipt, screen, or whiteboard (use the flashlight toggle in low light, or tap the gallery icon to pick an existing photo) → tap the shutter button. The extracted text is inserted straight into your note (and streams into MS Word if **Live Type** is ON).
- **On Windows PC:** Tap the **Scan Text** icon in the bottom toolbar → choose an image file → extracted text is appended straight into your note.

### 6. Share & Drag Files
- **Attach:** Click the **Paperclip** icon in the bottom toolbar (or drag & drop files / press `Ctrl + V` with a screenshot on Windows).
- **Download & Open:** Tap any attached file pill to download and open it.
- **Drag Out (Windows):** Grab any downloaded or attached file in NoteJotter and drag it directly into a browser chat, email, or Windows folder.
- **Browse All Files:** Open the **History** sidebar (envelope icon) and switch to the **Files** tab to view every file shared across all notes.

### 7. Customize Themes & Widget Mode
- Open **Settings** (gear icon) → **Appearance** to switch themes and pick any custom color.
- On Windows, click the **Pin** icon to keep NoteJotter always on top, or the **Widget** icon to toggle compact floating sticky-note mode.

### 8. Update NoteJotter
- **Windows:** Open **Settings → About → Check for Updates** (or use the automatic update prompt). Click **Download Update** to download inside the app, then click **Restart & Install**.
- **Android:** Download the latest signed `NoteJotter-Android.apk` directly from [GitHub Releases](../../releases/latest) (or via the in-app update prompt) and install over your existing app.

---

## Downloads & App IDs

- **Windows Desktop Installer:** `NoteJotter Setup <version>.exe` on [GitHub Releases](../../releases/latest)
- **Android Direct APK:** `NoteJotter-Android.apk` on [GitHub Releases](../../releases/latest)
- **Google Play Store App Bundle (`.aab`):** Generated automatically as the `NoteJotter-PlayStore-Release-AAB` workflow artifact when signing secrets are configured.

| Field | Value |
| :--- | :--- |
| **App Name** | `NoteJotter` |
| **Android Package ID** | `com.notejotter.sync` |
| **Windows App ID** | `com.notejotter.desktop` |
| **Privacy Policy Path** | `/privacy` *(served from `public/privacy.html`)* |

---

## Security & Privacy

- **Zero Cloud Storage:** Notes, files, and encryption keys live strictly on your devices.
- **Client-Side E2EE:** AES-256-GCM encryption with key exchange via QR fragment (`#k=...`).
- **Private-Network Guard:** Unencrypted LAN connections are restricted to private RFC1918 / local hotspot IPs.
- **Production Hardening:** Installed Windows builds disable DevTools/Console, enforce context isolation and sandboxing, and verify downloaded OTA `.exe` installers from trusted GitHub Release hosts before execution.

---

## Local Development & Releasing

### Run Locally
```bash
npm install --legacy-peer-deps
npm run build
```

Run the Windows Electron desktop app:
```bash
cd electron
npm install
npm start
```

Sync Android Capacitor assets:
```bash
npx cap sync android
```

### Publishing a New Release
1. Bump `"version"` in `electron/package.json` (e.g., `1.3.0` → `1.3.1`).
2. Push to `main`.
3. GitHub Actions automatically builds and publishes the Windows `.exe` installer, signed Android `.apk`, and Play Store `.aab` artifact.

#### Required GitHub Actions Secrets (Android Signing)
Configure under **Repository → Settings → Secrets and variables → Actions → Secrets**:
- `ANDROID_KEYSTORE_BASE64` *(base64-encoded `.jks` upload keystore)*
- `ANDROID_KEY_ALIAS` *(e.g., `notejotter-upload`)*
- `ANDROID_KEYSTORE_PASSWORD`
- `ANDROID_KEY_PASSWORD`

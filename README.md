# NoteJotter

**Private sticky notes and real-time end-to-end encrypted clipboard sync between Android, Windows PC, and the web.**

No accounts, no ads, no analytics, and no tracking. Works standalone offline as a fast minimalist sticky note, and syncs live across your devices whenever you pair them via QR code or invite link.

---

## Key Features

- **Real-Time Note & Clip History Sync:** Type or paste on one device and see changes appear live on paired devices, with a quick slide-in history sidebar for saved clips.
- **End-to-End Encryption (AES-256-GCM):** Notes and saved clips are encrypted on your device before transmission. The encryption key is shared via the QR code URL fragment (`#k=...`) or manual entry and is never sent to or logged by servers.
- **PIN & Room Protection:** Every session is protected by a 4-digit PIN (with a 5-attempt / 2-minute brute-force lockout). Hosted `https://` sessions automatically generate an isolated random room ID that you can rotate anytime.
- **Host Controls:** View connected devices inside the pairing dialog and disconnect any device immediately, or rotate your PIN and encryption key with one tap.
- **Cross-Platform Pairing:** Pair Android ↔ Windows, Windows ↔ Windows (`Host` / `Join PC`), or over any `https://` / `wss://` host or tunnel.
- **Offline Ready:** Take notes locally anytime without internet. On the Windows desktop app, direct local Wi-Fi sync works with zero cloud server.
- **Built-in Update Alerts (Desktop & Direct GitHub APK):** Quietly checks GitHub Releases on launch with **Update**, **Later**, and **Skip this version** controls, plus manual **Check for Updates** in Setup. *(Automatically disabled in the Google Play `.aab` build so Play Store manages Android updates.)*

---

## Downloads & App IDs

- **Windows Desktop Installer:** Download `NoteJotter Setup <version>.exe` from [GitHub Releases](../../releases/latest)
- **Android Direct APK:** Download `NoteJotter-Android.apk` from [GitHub Releases](../../releases/latest)
- **Google Play Store App Bundle (`.aab`):** Generated automatically as the `NoteJotter-PlayStore-Release-AAB` workflow artifact when signing secrets are configured.

| Field | Value |
| :--- | :--- |
| **App Name** | `NoteJotter` |
| **Android Package ID** | `com.notejotter.sync` |
| **Windows App ID** | `com.notejotter.desktop` |
| **Privacy Policy Path** | `/privacy` *(served from `public/privacy.html`)* |

---

## Releasing a New Version

1. Bump `"version"` in `electron/package.json` (for example, `1.0.0` → `1.1.0`).
2. Push to `main`.
3. GitHub Actions automatically:
   - Publishes the Windows `.exe` and direct Android `.apk` to **GitHub Releases** (`v1.1.0`).
   - Builds the signed Play Store release bundle **`NoteJotter-PlayStore-Release.aab`** (with external APK self-updating stripped out) under the workflow run's **Artifacts**.

### Required GitHub Actions Secrets (for Play Store `.aab` only)

Add these under **Repository → Settings → Secrets and variables → Actions → Secrets** *(never commit keystore files or passwords)*:

- `ANDROID_KEY_ALIAS` (e.g., `notejotter-upload`)
- `ANDROID_KEYSTORE_PASSWORD`
- `ANDROID_KEY_PASSWORD`
- `ANDROID_KEYSTORE_BASE64` *(base64-encoded `.jks` upload keystore)*

Optional repository variable (**Variables** tab):
- `ANDROID_APP_ID` *(defaults to `com.notejotter.sync`)*

---

## Google Play Store Submission Copy (Ready to Paste)

### App Name (10 / 30 chars)
```text
NoteJotter
```

### Short Description (76 / 80 chars)
```text
Private sticky notes & instant encrypted clipboard sync across phone and PC.
```

### Full Description
```text
NoteJotter is a minimalist sticky note and live clipboard sync utility designed for speed and privacy. Jot down notes offline on your phone, or pair with your computer or another device in seconds using a QR code or private invite link.

Key Features
• Fast Offline Sticky Notes: Clean, distraction-free workspace with color themes, text size controls, quick copy/paste, link detection, and a slide-in history sidebar for saved clips.
• Instant Live Sync: Pair two devices to sync note edits and saved clips in real time over encrypted HTTPS/WSS connections.
• End-to-End Encryption (AES-256-GCM): Protect your notes with client-side encryption. Keys are shared directly between your devices via QR code fragment or manual entry and are never sent to servers.
• Private Rooms & PIN Lock: Each hosted session uses a unique random room code protected by a 4-digit PIN with automatic lockout protection after repeated wrong guesses.
• Device Control: Hosts can see paired devices, disconnect any device immediately, and rotate room codes, PINs, or encryption keys anytime.
• Privacy First: No user accounts, no advertisements, no background clipboard snooping, and no third-party analytics or tracking SDKs.

Permissions Explained
• Camera (Optional): Used solely to scan pairing QR codes on-device. No photos or videos are saved or uploaded. You can also connect manually by pasting an invite link.
• Clipboard: Accessed only when you explicitly tap Copy or Paste.
• Network Access: Used only to sync notes with the host or room you choose to pair with.
```

### Category & Tags
- **Category:** Productivity
- **Contains ads:** No
- **In-app purchases:** No
- **Requires login / account:** No

### Play Store Assets Checklist
- [x] **App Icon (`512×512` PNG):** Ready at `public/logo.png` (512×512, ~108 KB)
- [x] **Android Launcher Icon (`xxxhdpi` 192×192):** Present in `android/app/src/main/res/mipmap-xxxhdpi/ic_launcher.png`
- [x] **Privacy Policy URL:** `<your-published-app-url>/privacy` *(also viewable offline inside the app via Permissions / Setup → Privacy Policy)*
- [ ] **Feature Graphic (`1024×500` PNG/JPG):** Upload in Play Console
- [ ] **Phone Screenshots (at least 2, recommended 4–6):** Capture main note editor, History sidebar, QR scanner, and Connection/E2EE modal

---

## Google Play Data Safety Form Guide

> **Disclaimer:** Double-check each answer in Play Console if you later add accounts, ads, crash reporting, or cloud databases.

- **Does your app collect or share any of the required user data types?**
  - **Answer:** **No** *(if your server only relays encrypted session payloads ephemerally in memory and stores nothing permanently — Google Play treats data processed strictly ephemerally in memory and encrypted end-to-end as not collected, and no data is shared with third parties).*
  - *(Note: Confirm under Play Console's "Data collection" definitions at submission time — if asked about optional transit data for hosted sync: select **Messages / Other user-generated content**, processed **ephemerally**, **encrypted in transit**, **not shared**, **optional** for app functionality.)*
- **Is all of the user data collected/transmitted by your app encrypted in transit?** **Yes** *(All internet connections enforce HTTPS/WSS; local Wi-Fi LAN connections are strictly limited to private RFC1918/hotspot IPs and encrypted client-side with AES-256-GCM E2EE + WebRTC DTLS).*
- **Do you provide a way for users to request data deletion?** Notes and keys are stored only on the user's device (cloud backups disabled) and can be cleared inside the app or by uninstalling.
- **Third-party SDKs / Ads / Analytics:** None.
- **Independent security review:** Not applicable (unless completed separately).

---

## Play Console Reviewer Notes (App Access / Permissions)

```text
No login or account is required to use NoteJotter.

1. Standalone Testing: Open the app and type directly on the sticky note. Use the bottom toolbar to copy, paste, save a clip to History, switch color themes, start a new note, or clear/delete notes. All local note features work completely offline.
2. Live Sync Testing (Optional): Open the hosted web companion app or NoteJotter Windows desktop app to view a pairing QR code and invite link. In Android NoteJotter, tap Scan QR (or enter the HTTPS invite link, room ID, PIN, and optional E2EE key in Setup) to test real-time encrypted sync between the two devices.
3. Camera Permission: Requested strictly when the user opens the QR scanner to pair devices. Scanning happens on-device; no images are saved or uploaded. Users who decline camera permission can still paste an invite link manually.
4. Privacy Policy: Accessible offline inside the app under Permissions -> Privacy and Setup -> Privacy Policy, as well as online at <your-published-url>/privacy.
```

---

## Local Development

```bash
npm install
npm run dev
```

Build web bundle and sync desktop/Android assets:

```bash
npm run build
node scripts/prepare-electron.js
npx cap sync android
```

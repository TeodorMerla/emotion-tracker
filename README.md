# Emotion Tracker

A cross-platform desktop and mobile app for logging and reflecting on emotions, built with **Tauri v2**, **Rust**, **React + TypeScript**, and **Kotlin/Gradle** for Android.

## Features
- **Local-First Storage**: All entries live on your device.
- **LAN Sync (mDNS)**: Automatic peer discovery over Wi-Fi using `_emotiontracker._tcp.local.` on port `47831`.
  - Clean shutdown via `stop_lan_sync` (closes the HTTP server and unregisters mDNS when toggled off).
  - Optional shared token authentication (`X-Sync-Token` header or `?token=` query param).
  - Android `MulticastLock` enabled in `MainActivity.kt` for reliable background discovery.
- **Conflict Detection**: `src/syncUtils.ts` separates clean merges from conflicting entries (`id` edited on both devices with different content) so nothing is silently overwritten.
- **Updates & Changelog**:
  - **macOS**: Native auto-updater via `@tauri-apps/plugin-updater`.
  - **Android**: CORS-free update checks routed through Rust (`fetch_latest_release` via `ureq`).
  - **What's New**: Automatic changelog modal shown once after updating to a new version.

## Development

### Prerequisites
- Node.js & npm
- Rust (`rustup`)
- For Android builds: Android Studio / SDK / NDK and `cargo tauri android init`

### Run locally
```bash
npm install
npm run tauri dev

# LumaView

Aplikasi desktop standalone berbasis **Electron + `mpv` + `FFmpeg`** untuk langsung membuka foto iPhone, memutar video iPhone, dan memutar **Live Photo** secara native di GPU tanpa mengonversi atau menduplikasi file asli Anda.

## Fitur Utama

- **Pemutaran Langsung Tanpa Konversi:**
  - **Video (`.MOV`, `.MP4`, `.M4V`, `.MKV`, `.AVI`, `.WebM`, dll.):** Memutar HEVC (H.265) 8-bit/10-bit, Dolby Vision HDR, HLG, Apple ProRes, Slow-Mo, dan metadata rotasi QuickTime langsung via `mpv` dengan akselerasi hardware (`d3d11va` / `auto-safe`) dan *HDR tone-mapping* otomatis.
  - **Foto (`.HEIC`, `.HEIF`, `.AVIF`, `.JPG`, `.PNG`, `.WebP`, `.TIFF`, `.BMP`, `.GIF`):** Foto `.HEIC`/`.HEIF` dan `.TIFF` didecode langsung di memori (RAM LRU cache) via `FFmpeg` / `heic-convert` tanpa menulis file konversi ke folder Anda.
  - **Live Photo & Motion Photo:**
    - Otomatis memasangkan **Apple Live Photo** (`.HEIC`/`.JPG` + `.MOV` dengan nama sama atau `IMG_E1234` + `IMG_1234` serta `ContentIdentifier`).
    - Mendukung paket **Apple `.pvt`**.
    - Mendukung **Android / Google / Samsung Motion Photo** (`.JPG` dengan MP4 tertanam via streaming HTTP `Range` langsung dari file aslinya).
- **Standalone & Open With:** Mendukung pembukaan langsung via klik dua kali / *Open With* dari Windows Explorer (`process.argv` + *single instance*).
- **Kontrol Live Photo Ala iPhone:** Tahan klik langsung pada foto, aktifkan mode *Hover Auto*, atau klik tombol **Putar Live Photo**, lengkap dengan opsi *Loop* dan *Mute*.
- **Kontrol Video Lanjutan:** Seek presisi, langkah per frame (`,` / `.`), kecepatan putar (`0.25x`–`2.0x`), loop, kontrol volume, dan layar penuh (`F`).
- **Inspektur Metadata & Codec (`I`):** Menampilkan detail codec video/audio, profil HDR/Dolby Vision, color primaries, FPS, rotasi, model kamera, serta status hardware decoder `mpv`.

## Menjalankan & Mem-build

1. Pasang dependensi dan siapkan biner lokal (`mpv` & `ffmpeg`/`ffprobe`):
   ```powershell
   npm install
   npm run setup:deps
   ```
   > Folder `vendor/`, `node_modules/`, dan `dist/` diabaikan di `.gitignore` agar repositori tetap ringan saat di-push ke GitHub.

2. Jalankan dalam mode pengembangan:
   ```powershell
   npm start
   ```

3. Build aplikasi standalone Windows (`.exe` Installer & Portable di folder `dist/`):
   ```powershell
   npm run build:exe
   ```
   Atau build folder portable tanpa installer ke `dist/win-unpacked/`:
   ```powershell
   npm run build:dir
   ```

4. Jalankan pengujian otomatis:
   ```powershell
   npm run test:backend
   npm run test:e2e
   ```

## Shortcut Keyboard

| Tombol | Fungsi |
| --- | --- |
| `Ctrl+O` / `Ctrl+Shift+O` | Buka Folder / Buka File |
| `Spasi` | Play/Pause video, atau Putar/Hentikan Live Photo |
| `Panah Kiri` / `Kanan` | Seek `-5s` / `+5s` (video) atau item sebelumnya/berikutnya (foto) |
| `Panah Atas` / `Bawah` | Pindah ke item sebelumnya / berikutnya |
| `,` / `.` | Mundur / maju 1 frame (video) |
| `[` / `]` | Turunkan / naikkan kecepatan putar (video) |
| `M` | Mute / Unmute |
| `F` | Layar penuh |
| `I` | Buka/tutup Inspektur Metadata & Codec |
| `R` | Putar tampilan foto 90° |
| `+` / `-` / `0` | Zoom masuk / keluar / reset zoom (foto) |
| `Esc` | Keluar layar penuh atau kembali ke Galeri |

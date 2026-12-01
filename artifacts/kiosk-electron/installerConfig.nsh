; installerConfig.nsh — settings shared by the NSIS installer and the app.
;
; The app has three roles, chosen once by the librarian from the setup screen
; (see src/main.js MODES). This file only supplies the build-time default
; server address and the paths the installer writes.
;
; MAKING A PACKAGE FOR A NEW LIBRARY:
;   1. Change DEFAULT_SERVER_URL below to that library's server address.
;      It is only the *pre-filled* value; staff can change it in the app.
;   2. pnpm build:kiosk
;   3. Copy the .exe from artifacts/kiosk-electron/release/ to the school.
;
; Leaving it at localhost is safe: on the server PC, "localhost" is correct,
; and student PCs get the real LAN address through the app's setup screen or
; the server-ip.txt file placed next to the installer.

!define DEFAULT_SERVER_URL "http://localhost:3000"

!define KIOSK_APPDATA_DIR "$APPDATA\Aether LMS Kiosk"
!define KIOSK_CONFIG_FILE "${KIOSK_APPDATA_DIR}\config.json"
!define KIOSK_MODE_FILE "${KIOSK_APPDATA_DIR}\mode.txt"

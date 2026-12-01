; installer.nsh — Aether LMS Kiosk NSIS custom install script
;
; Included via the nsis "include" option in package.json. Electron-builder calls
; customInstall() after the app files are copied, and customUnInstall() during
; uninstall. This is the ONLY installer script that is compiled — the old
; build/installer.nsh was never referenced and has been removed.
;
; DELIBERATE DESIGN CHOICE: this script does NOT ask which role the PC has.
; Installing silently into one role used to be the only option, but it meant
; every library needed its own rebuilt .exe and a silent install could strand a
; student PC with the wrong address. Instead the app shows a one-time setup
; screen on first launch (see src/setup-window.js) where the librarian picks:
;
;     Server (this PC) | Student kiosk | Librarian only
;
; That makes this installer genuinely universal: the same file works on the
; server PC, on every student PC, and on the librarian's own PC, in any library,
; on any LAN. The installer's only job is to hand the app a starting point.
;
; server-ip.txt next to the installer still works for bulk rollout: its first
; line is used to pre-fill the address field, so a lab can be deployed without
; typing anything beyond picking "Student kiosk".

!include "installerConfig.nsh"

!define SERVER_IP_FILE "$EXEDIR\server-ip.txt"

; ─── Trim trailing CR / LF from a string ─────────────────────────────────────
; Expects the string on the stack, returns the trimmed string on the stack.
; Pure built-in NSIS — no ${TrimNewLines} macro (not always available).
!macro TrimTrailing
  Exch $0
  StrCpy $1 $0 1 -1
  StrCmp $1 "$\r" 0 +2
    StrCpy $0 $0 "" -1
  StrCpy $1 $0 1 -1
  StrCmp $1 "$\n" 0 +2
    StrCpy $0 $0 "" -1
  Exch $0
!macroend

; ─── Read an optional server-ip.txt next to the installer ────────────────────
; Pushes the override URL on the stack, or "" if the file is missing/invalid.
; Label-free so the macro can expand more than once safely.
!macro ReadServerUrl
  Push $0
  Push $1
  Push $2
  StrCpy $0 ""
  IfFileExists "${SERVER_IP_FILE}" 0 +4
    FileOpen $1 "${SERVER_IP_FILE}" "r"
    StrCmp $1 "" 0 +3
      FileRead $1 $2
      FileClose $1
      Push $2
      !insertmacro TrimTrailing
      Pop $0
  ; Reject anything that doesn't start with http:// or https://
  StrCpy $1 $0 7
  StrCmp $1 "http://" 0 +3
    Goto keep
  StrCpy $1 $0 8
  StrCmp $1 "https://" 0 +2
    Goto keep
  StrCpy $0 ""
keep:
  Pop $2
  Pop $1
  Exch $0
!macroend

; ─── Seed %APPDATA%\Aether LMS Kiosk\config.json ─────────────────────────────
; Writes an address-only config with NO "mode" key. The app treats a config
; without a mode as "not set up yet" and shows the role chooser, so the
; pre-filled address is all this needs to provide.
!macro WriteKioskConfig
  Push $0
  Push $1
  Push $2
  CreateDirectory "${KIOSK_APPDATA_DIR}"

  ; Never overwrite a config that already has a role: reinstalling or upgrading
  ; the app must not silently reset a configured PC back to the setup wizard.
  ; The app writes ${KIOSK_MODE_FILE} when setup completes, so its presence is
  ; the single, unambiguous "this PC is already configured" signal.
  IfFileExists "${KIOSK_MODE_FILE}" Skip

  !insertmacro ReadServerUrl
  Pop $0
  StrCmp $0 "" 0 +2
    StrCpy $0 "${DEFAULT_SERVER_URL}"

  FileOpen  $2 "${KIOSK_CONFIG_FILE}" "w"
  StrCmp $2 "" 0 +2
    Goto WriteDone
  FileWrite $2 '{"serverUrl":"'
  FileWrite $2 $0
  FileWrite $2 '","autoLaunch":true}'
  FileClose $2
WriteDone:
Skip:
  Pop $2
  Pop $1
  Pop $0
!macroend

; ─── Install-time hook ───────────────────────────────────────────────────────
!macro customInstall
  !insertmacro WriteKioskConfig
!macroend

; ─── Uninstall-time hook ─────────────────────────────────────────────────────
; deleteAppDataOnUninstall (set in package.json) already removes
; %APPDATA%\Aether LMS Kiosk, so config.json and the mode marker go with it.
; Kept as an explicit no-op so nobody adds cleanup here that would leave a stale
; config behind after a reinstall on a different network.
!macro customUnInstall
  ; No-op on purpose.
!macroend

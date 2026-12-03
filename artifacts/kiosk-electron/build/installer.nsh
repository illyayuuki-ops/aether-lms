; Aether LMS Kiosk - NSIS installer customisation
;
; This is the ONLY installer script electron-builder compiles. It is named in
; package.json under build.nsis.include, and because electron-builder resolves
; that path relative to buildResources (the "build" directory), the file lives
; at build/installer.nsh. There used to be a second copy at the package root
; that was never compiled - it has been deleted to remove the ambiguity.
;
; WHAT THIS SCRIPT DOES
;   Seeds %APPDATA%\Aether LMS Kiosk\config.json so the app has a starting
;   address. It deliberately does NOT write a "mode" key, so the app still
;   shows the setup screen and the librarian chooses the role.
;
; WHY THE ROLE IS NOT WRITTEN HERE
;   A single universal installer cannot know whether it is landing on a server,
;   a student PC, or the librarian's desk. Writing a guessed role would be
;   worse than asking: a wrong guess locks or unlocks the wrong machine.
;
;   For labs where the setup screen is unwanted, build a role-specific
;   installer instead:
;
;     pnpm --dir artifacts/kiosk-electron run build:student -- http://192.168.1.135:3000
;
;   That bakes mode + serverUrl into the app's own config.default.json, which
;   the app reads without ever showing the setup screen. No installer support
;   needed, and it works for per-machine installs too.
;
; BULK ROLLOUT
;   Put a file named server-ip.txt next to the .exe. Its first line pre-fills
;   the server address, so staff only pick a role instead of typing an IP.

; ── Paths ───────────────────────────────────────────────────────────────────
!define KIOSK_APPDATA_DIR "$APPDATA\Aether LMS Kiosk"
!define KIOSK_CONFIG_FILE "${KIOSK_APPDATA_DIR}\config.json"
!define KIOSK_MODE_FILE   "${KIOSK_APPDATA_DIR}\mode.txt"
!define DEFAULT_SERVER_URL "http://localhost:3000"
!define SERVER_IP_FILE "$EXEDIR\server-ip.txt"

; ── Trim one trailing CR/LF from the string on the stack ─────────────────────
; Pure built-in NSIS: ${TrimNewLines} is not available in every NSIS build.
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

; ── Read server-ip.txt, pushing the URL (or "" when absent) ─────────────────
; Label-free so the macro can be expanded more than once safely.
!macro ReadServerUrl
  Push $0
  Push $1
  Push $2
  StrCpy $0 ""
  IfFileExists "${SERVER_IP_FILE}" 0 +6
    FileOpen $1 "${SERVER_IP_FILE}" "r"
    StrCmp $1 "" 0 +4
      FileRead $1 $2
      FileClose $1
      Push $2
      !insertmacro TrimTrailing
      Pop $0
  ; Only accept an http(s) URL so a stray line cannot reach loadURL().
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

; ── Seed %APPDATA%\Aether LMS Kiosk\config.json ──────────────────────────────
; Address only, no "mode". The app treats a config without a mode as
; "not set up yet" and shows the role chooser.
!macro WriteKioskConfig
  Push $0
  Push $1
  Push $2
  CreateDirectory "${KIOSK_APPDATA_DIR}"

  ; Never overwrite a PC that is already configured. mode.txt is written by the
  ; app when setup completes, so its presence is the unambiguous signal.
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

; ── Hooks ───────────────────────────────────────────────────────────────────
!macro customInstall
  !insertmacro WriteKioskConfig
!macroend

; deleteAppDataOnUninstall (package.json) removes %APPDATA%\Aether LMS Kiosk,
; so config.json and mode.txt go with it. Explicit no-op so nobody adds cleanup
; that would leave a stale config behind after a reinstall on another network.
!macro customUnInstall
  ; No-op on purpose.
!macroend

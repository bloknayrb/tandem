; Tandem NSIS installer hook — invoked by Tauri v2's nsis bundler.
;
; Per security invariant §10 (ADR reference in docs/plans/...):
;   The uninstall scrub runs INSIDE the already-signed `tandem.exe` binary,
;   NOT from a separate `uninstall_scrub.exe`. This prevents binary-planting
;   attacks where an attacker drops a same-named exe on a PATH search path
;   before uninstall triggers.
;
; The `--uninstall-scrub` subcommand (src-tauri/src/uninstall_scrub.rs):
;   - Walks every Cowork workspace and removes the Tandem plugin entry.
;   - Deletes the Tandem Cowork firewall rules (allow + deny).
;   - Deletes cowork-meta.json (ADR-055).
;   - Removes the start-at-login registration (HKCU Run + StartupApproved).
;   - Exits 0 on clean-or-not-installed; each step is independently
;     best-effort so a partial failure never blocks removing Tandem.
;
; MCP config entries in ~/.claude.json and the bundled skill directory are NOT
; touched here — those belong to the npm CLI's `tandem --uninstall-scrub`
; (src/cli/uninstall-scrub.ts), whose bundle is not among the Tauri resources.
;
; NSIS logs but does NOT abort uninstall if the scrub returns non-zero —
; removing Tandem itself must always succeed even if workspace scrub partially
; fails (the user can re-scrub manually).

; ---------------------------------------------------------------------------
; Save, then close (TandemSaveAndClose)
;
; Running a downloaded installer while Tandem is open used to discard what was
; typed since the server's last autosave: something below always force-closed
; the server without asking it to save. The in-app updater was never affected;
; it stops the server itself first. So this asks the server to save and stop
; (POST /api/shutdown, the request the app itself makes), waits for that process
; to end, and only then closes the app.
;
; It runs at three points, and all three are needed:
;   1. Leaving the Welcome page. On an upgrade, Tauri's next page runs the OLD
;      uninstaller by default, which force-closes Tandem before `Section
;      Install`, so NSIS_HOOK_PREINSTALL alone would come too late.
;   2. NSIS_HOOK_PREINSTALL: silent and passive installs show no pages, and
;      Tandem may have been opened again since the Welcome page. A passive
;      upgrade never runs the old uninstaller first: Tauri reads the choice from
;      a page that was not drawn, which counts as "do not uninstall".
;      (Passive over an .msi install does uninstall first, without saving. Only
;      someone typing /P gets there: the in-app updater has saved by then.)
;   3. NSIS_HOOK_PREUNINSTALL: a plain uninstall, and later versions' upgrades.
;
; Rules this depends on:
;   - Wait on the server's PROCESS HANDLE, never on the name node-sidecar.exe.
;     The app takes the server's exit for a crash and starts another at once,
;     and the same executable runs MCP bridges for other apps.
;   - Close the app before node-sidecar.exe, or it starts yet another server.
;   - `nsis_tauri_utils::FindProcessCurrentUser` answers 0 for FOUND.
;   - The pid comes from whatever answers on the port, so it is only ever waited
;     on. Never terminate by it.
;   - Every step is bounded. A server that hangs or is gone delays the install
;     by under 30 seconds and never stops it.
;   - curl by absolute path in the system folder, never by bare name, which
;     would search the user-writable install directory.
;
; This file is included before Tauri names the folder that holds nsis_tauri_utils
; and before it defines ${MAINBINARYNAME} and $PassiveMode. The macros may use
; them, because they expand later. A function compiles where it stands, so one
; that calls the plugin can't stand here: makensis stops with "Plugin not found".
; NSIS_HOOK_PREFINISHPAGE is the one hook Tauri inserts outside any section after
; that point, so the functions are made there. Were Tauri to drop that hook, the
; calls below would name missing functions and the installer would not build.
; Tauri CLI 2.10.1 has no such hook; build with the pinned one (`npm run build:tauri`).
; ---------------------------------------------------------------------------

!define TANDEM_SHELL_EXE "tandem-desktop.exe"
!define TANDEM_SERVER_EXE "node-sidecar.exe"
!define TANDEM_HEALTH_URL "http://127.0.0.1:3479/health"
!define TANDEM_SHUTDOWN_URL "http://127.0.0.1:3479/api/shutdown"
; -q first: ignore any curlrc. No -L: never follow a redirect.
!define TANDEM_CURL_FLAGS '-q --silent --fail --noproxy "*" --proto =http'
; SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION
!define TANDEM_WAIT_ACCESS 0x00101000

Var TandemAsk      ; in: 1 = ask before closing. out: "cancel" if the user said no
Var TandemCurl
Var TandemServer   ; process handle, or 0
Var TandemPost     ; 1 = the server may be asked to stop

!macro TandemSaveAndCloseFunction un
Function ${un}TandemSaveAndClose
    Push $0
    Push $1
    Push $2
    Push $3

    ; Tandem closed: nothing to save, and whatever is on the port is not its.
    nsis_tauri_utils::FindProcessCurrentUser "${TANDEM_SHELL_EXE}"
    Pop $0
    ${If} $0 <> 0
        Goto done
    ${EndIf}

    ${If} $TandemAsk = 1
        MessageBox MB_OKCANCEL|MB_ICONINFORMATION "Tandem is open.$\n$\nClick OK to save your documents and close Tandem." /SD IDOK IDOK confirmed
        StrCpy $TandemAsk "cancel"
        Goto done
        confirmed:
    ${EndIf}

    StrCpy $TandemServer 0
    StrCpy $TandemPost 1

    ; $SYSDIR is SysWOW64 in this 32-bit installer; Sysnative is the real System32.
    StrCpy $TandemCurl "$SYSDIR\curl.exe"
    ${IfNot} ${FileExists} "$TandemCurl"
        StrCpy $TandemCurl "$WINDIR\Sysnative\curl.exe"
    ${EndIf}

    ; Which process is the server? `"pid":` comes early in the answer, well
    ; inside the 1024 characters NSIS keeps.
    nsExec::ExecToStack /TIMEOUT=5000 '"$TandemCurl" ${TANDEM_CURL_FLAGS} --max-time 3 ${TANDEM_HEALTH_URL}'
    Pop $0
    Pop $1
    ${If} $0 == "0"
        StrCpy $2 0
        find_pid:
            StrCpy $3 $1 6 $2
            ${If} $3 == ""
                Goto pid_read
            ${EndIf}
            IntOp $2 $2 + 1
            StrCmp $3 '"pid":' 0 find_pid
        IntOp $2 $2 + 5
        StrCpy $3 $1 10 $2
        IntOp $3 $3 + 0
        ${If} $3 > 0
            System::Call 'kernel32::OpenProcess(i ${TANDEM_WAIT_ACCESS}, i 0, i r3) p .r0'
            ${If} $0 P<> 0
                StrCpy $TandemServer $0
                ; Tandem's own server is always node-sidecar.exe. A different
                ; program (an npm Tandem) is not ours to stop. If its name can't be
                ; read, ask anyway: a Tandem that is asked saves before it stops,
                ; while a wrong "not ours" would lose the last words.
                System::Call 'kernel32::QueryFullProcessImageNameW(p r0, i 0, w .r1, *i ${NSIS_MAX_STRLEN}) i .r2'
                ${If} $2 <> 0
                    StrLen $2 "\${TANDEM_SERVER_EXE}"
                    StrCpy $1 $1 "" -$2
                    ${If} $1 != "\${TANDEM_SERVER_EXE}"
                        StrCpy $TandemPost 0
                    ${EndIf}
                ${EndIf}
            ${Else}
                ; Another user's, or one we may not touch: not this app's server.
                StrCpy $TandemPost 0
            ${EndIf}
        ${EndIf}
    ${EndIf}
    pid_read:

    ${If} $TandemPost = 1
        DetailPrint "Saving your Tandem documents..."
        nsExec::Exec /TIMEOUT=7000 '"$TandemCurl" ${TANDEM_CURL_FLAGS} --output NUL --max-time 5 --request POST ${TANDEM_SHUTDOWN_URL}'
        Pop $0
        ; Only these prove that the server never began to save: curl did not
        ; start, nobody listens (7), the server refused (22). After anything
        ; else, a timeout or a broken connection included, it may be saving.
        ${If} $0 == "error"
        ${OrIf} $0 == "7"
        ${OrIf} $0 == "22"
            DetailPrint "Tandem's server could not be asked to save ($0)."
        ${ElseIf} $TandemServer P<> 0
            System::Call 'kernel32::WaitForSingleObject(p $TandemServer, i 15000) i .r0'
            DetailPrint "Tandem's server stopped ($0)."
        ${Else}
            Sleep 6000
        ${EndIf}
    ${EndIf}
    ${If} $TandemServer P<> 0
        System::Call 'kernel32::CloseHandle(p $TandemServer)'
    ${EndIf}

    ; The app first: it would start another server.
    nsis_tauri_utils::KillProcessCurrentUser "${TANDEM_SHELL_EXE}"
    Pop $0
    nsis_tauri_utils::KillProcessCurrentUser "${TANDEM_SERVER_EXE}"
    Pop $0

    done:
    Pop $3
    Pop $2
    Pop $1
    Pop $0
FunctionEnd
!macroend

; ---------------------------------------------------------------------------
; Keep "Start Tandem at login" across an upgrade by hand
;
; On the page after Welcome, "uninstall before installing" is the default. Tauri
; then runs the OLD uninstaller, and passes it /UPDATE only when this installer
; itself runs with /UPDATE. So the old one cleans up as for a real uninstall and
; removes the start-at-login entry. Shipped uninstallers can't be changed: this
; installer remembers that the entry was on, and puts it back once installed.
;
; It looks when the window opens, because a passive run (/P) skips the Welcome
; page, and again on leaving that page. Silent runs never run the old uninstaller.
; The entry's text and its off switch are autostart.rs's: WIN_RUN_SUBKEY,
; AUTOSTART_FLAG, win_startup_approved_allows.
; ---------------------------------------------------------------------------

!define TANDEM_RUN_KEY "SOFTWARE\Microsoft\Windows\CurrentVersion\Run"
!define TANDEM_APPROVED_KEY "SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run"
!define TANDEM_RUN_NAME "Tandem"
!define TANDEM_LOGIN_FLAG "--tandem-autostart"

Var TandemLogin    ; 1 = Tandem was set to start at login

!define MUI_CUSTOMFUNCTION_GUIINIT TandemRememberLogin
Function TandemRememberLogin
    Push $0
    Push $1
    Push $2
    Push $3
    StrCpy $TandemLogin 0

    ClearErrors
    ReadRegStr $0 HKCU "${TANDEM_RUN_KEY}" "${TANDEM_RUN_NAME}"
    ${IfNot} ${Errors}
        ; Task Manager's off switch: binary, which ReadRegStr can't read. Off when
        ; any of its last 8 bytes is set. Anything unreadable counts as off, so that
        ; a doubt never switches the entry on. 0x80000001 = HKCU, 8 = binary only.
        System::Alloc 64
        Pop $1
        System::Call 'advapi32::RegGetValueW(p 0x80000001, w "${TANDEM_APPROVED_KEY}", w "${TANDEM_RUN_NAME}", i 8, p 0, p r1, *i 64 r2) i .r0'
        ${If} $0 = 2 ; no such value
            StrCpy $TandemLogin 1
        ${ElseIf} $0 = 0
            ${If} $2 < 8
                ${If} $2 > 0 ; too short to switch it off; empty counts as a doubt
                    StrCpy $TandemLogin 1
                ${EndIf}
            ${Else}
                IntOp $3 $1 + $2
                IntOp $3 $3 - 8
                System::Call '*$3(i .r0, i .r2)'
                ${If} $0 = 0
                ${AndIf} $2 = 0
                    StrCpy $TandemLogin 1
                ${EndIf}
            ${EndIf}
        ${EndIf}
        System::Free $1
    ${EndIf}
    ClearErrors

    Pop $3
    Pop $2
    Pop $1
    Pop $0
FunctionEnd

!macro NSIS_HOOK_POSTINSTALL
    ${If} $TandemLogin = 1
        Push $0
        ClearErrors
        ReadRegStr $0 HKCU "${TANDEM_RUN_KEY}" "${TANDEM_RUN_NAME}"
        ${If} ${Errors}
            WriteRegStr HKCU "${TANDEM_RUN_KEY}" "${TANDEM_RUN_NAME}" '"$INSTDIR\${MAINBINARYNAME}.exe" ${TANDEM_LOGIN_FLAG}'
            DetailPrint "Kept Start Tandem at login on."
        ${EndIf}
        ClearErrors
        Pop $0
    ${EndIf}
!macroend

; Silent, passive and update runs show no question.
!macro TandemSetAsk
    StrCpy $TandemAsk 1
    ${If} ${Silent}
    ${OrIf} $PassiveMode = 1
    ${OrIf} $UpdateMode = 1
        StrCpy $TandemAsk 0
    ${EndIf}
!macroend

!macro NSIS_HOOK_PREFINISHPAGE
    !insertmacro TandemSaveAndCloseFunction ""
    !insertmacro TandemSaveAndCloseFunction "un."

    Function TandemWelcomeLeave
        !insertmacro TandemSetAsk
        Call TandemSaveAndClose
        ${If} $TandemAsk == "cancel"
            Abort ; stay on the Welcome page
        ${EndIf}
        ; Tandem is closed now, so its answer is final. Not after the old version is
        ; gone (Back, then Next again): that would forget what was remembered.
        ${If} ${FileExists} "$INSTDIR\${TANDEM_SHELL_EXE}"
            Call TandemRememberLogin
        ${EndIf}
    FunctionEnd
!macroend

; MUI2 gives this to the next page defined, which is Tauri's Welcome page.
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE TandemWelcomeLeave

; The kill below stays for what the function leaves alone: a node-sidecar.exe
; without the app (an MCP bridge started by another program) still locks the
; file about to be replaced. Tauri's CheckIfAppIsRunning, which runs right after
; this hook, only knows about the main binary.
;
; No question here: the old version may be uninstalled already, so a Cancel would
; leave the user with no Tandem at all. It still saves before it closes.
!macro NSIS_HOOK_PREINSTALL
    StrCpy $TandemAsk 0
    Call TandemSaveAndClose
    nsis_tauri_utils::KillProcessCurrentUser "${TANDEM_SERVER_EXE}"
    Pop $R0
    Sleep 2000
!macroend

; The `$UpdateMode <> 1` guard is NOT optional (#1236).
;
; Tauri's NSIS template runs the OLD uninstaller when installing over an
; existing version (`PageLeaveReinstall` executes the stored UninstallString),
; with `/UPDATE` appended when the installer itself was started with it, and it
; inserts this hook UNCONDITIONALLY at the top of `Section Uninstall` — before
; any $UpdateMode check of its own. Without the guard, such an update would run
; the full scrub and wipe the user's start-at-login preference. (An upgrade by
; hand passes no /UPDATE and does scrub; NSIS_HOOK_POSTINSTALL above puts
; start-at-login back.)
;
; `$UpdateMode` IS populated here: the template's `un.onInit` parses `/UPDATE`
; from the command line and `FunctionEnd`s immediately before `Section
; Uninstall`, so the variable is set by the time this macro expands.
;
; `${MAINBINARYNAME}` rather than a hardcoded name: with no `mainBinaryName` in
; tauri.conf.json and no `[[bin]]` section, Tauri names the binary after the
; Cargo package (`tandem-desktop`), not `tandem`. The previous hardcoded
; `tandem.exe` matched no file on disk, which is one of two reasons this scrub
; has never actually run (the other being that nothing in the Rust binary
; parsed `--uninstall-scrub` until #1236).
!macro NSIS_HOOK_PREUNINSTALL
    !insertmacro TandemSetAsk
    Call un.TandemSaveAndClose
    ${If} $TandemAsk == "cancel"
        Abort "Tandem is still open."
    ${EndIf}
    ${If} $UpdateMode <> 1
        DetailPrint "Running Tandem uninstall scrub..."
        ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --uninstall-scrub' $0
        DetailPrint "Uninstall scrub exited with code $0"
    ${Else}
        DetailPrint "Update in progress — skipping Tandem uninstall scrub"
    ${EndIf}
!macroend

; NSIS installer hooks (bundle.windows.nsis.installerHooks).
; Windows cannot replace or delete a running executable, so a running harbor-daemon is stopped
; before files are copied or removed. This ends its terminals. `harbor-daemon stop` waits until
; the daemon has exited; the short sleep covers the release of the file lock.

!macro NSIS_HOOK_PREINSTALL
  IfFileExists "$INSTDIR\harbor-daemon.exe" 0 harbor_preinstall_done
    nsExec::Exec '"$INSTDIR\harbor-daemon.exe" stop'
    Pop $0
    Sleep 500
  harbor_preinstall_done:
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  IfFileExists "$INSTDIR\harbor-daemon.exe" 0 harbor_preuninstall_done
    nsExec::Exec '"$INSTDIR\harbor-daemon.exe" stop'
    Pop $0
    Sleep 500
  harbor_preuninstall_done:
!macroend

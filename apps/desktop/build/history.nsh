; Program files, the current user's Documents workspace, and roaming
; preferences are separate. Never derive a data deletion path from $INSTDIR.
!include "nsDialogs.nsh"
!define WA_SELECTOR "active-workspace.txt"
Var /GLOBAL waRoot
Var /GLOBAL waWorkspace

; Match resolveWritingWorkspace in run-environment.ts. Only a canonical
; directory name is allowed, never a path supplied by a file or the user.
!macro waValidateName name
  ${If} ${name} S!= "Workspace"
    StrCpy $R4 ${name} "" 10
    IntOp $R5 $R4 + 0
    ${If} ${name} S!= "Workspace-$R5"
    ${OrIf} $R5 <= 0
      StrCpy ${name} ""
    ${EndIf}
  ${EndIf}
!macroend

!macro waLocateWorkspace
  SetShellVarContext current
  StrCpy $waWorkspace ""
  StrCpy $waRoot ""
  ${If} "$DOCUMENTS" != ""
    StrCpy $waRoot "$DOCUMENTS\Writing Agent"
    StrCpy $R3 "Workspace"
    ${If} ${FileExists} "$waRoot\${WA_SELECTOR}"
      StrCpy $R3 ""
      ClearErrors
      FileOpen $R2 "$waRoot\${WA_SELECTOR}" r
      ${IfNot} ${Errors}
        FileRead $R2 $R3
        FileClose $R2
        !insertmacro waValidateName $R3
      ${EndIf}
    ${EndIf}
    ${If} $R3 != ""
      StrCpy $waWorkspace "$waRoot\$R3"
    ${EndIf}
  ${EndIf}
  ${If} $installMode == "all"
    SetShellVarContext all
  ${EndIf}
  ClearErrors
!macroend

; electron-builder recursively removes the program directory on uninstall.
; Do not let it own the Documents tree or a folder inside a workspace.
!macro waProtectWorkspace
  !insertmacro waLocateWorkspace
  GetFullPathName $R6 "$INSTDIR"
  StrLen $R7 "$R6\"
  StrCpy $R8 "$waRoot\" $R7
  StrLen $R7 "$waRoot\"
  StrCpy $R9 "$R6\" $R7
  ${If} $R8 == "$R6\"
  ${OrIf} $R9 == "$waRoot\"
  ${OrIf} ${FileExists} "$R6\.writing-agent\workspace.sqlite3"
    MessageBox MB_OK|MB_ICONSTOP "程序目录与写作资料目录重叠，操作已停止。请保留原目录，先备份工作区，再将程序安装到单独的文件夹。" /SD IDOK
    SetErrorLevel 2
    ; Abort would only skip a custom page when invoked from a page callback.
    Quit
  ${EndIf}
!macroend

!ifndef BUILD_UNINSTALLER

Var /GLOBAL waPreviousInstallDetected
Var /GLOBAL waDirectory
Var /GLOBAL waDirectoryHint
Var /GLOBAL waImport
Var /GLOBAL waStartFresh
Var /GLOBAL waProfiles
Var /GLOBAL waSelection
Var /GLOBAL waScannedRoot
!define MUI_DIRECTORYPAGE_TEXT_TOP "$waDirectoryHint"
; Keep the directory page independent of install-mode resets in electron-builder.
!define MUI_DIRECTORYPAGE_VARIABLE "$waDirectory"

!macro customWelcomePage
  Page custom waShowImport waConfirmImport

  Function waPrepareDirectory
    !insertmacro waLocateWorkspace
    StrCpy $waDirectoryHint "这里只选择程序的安装位置。对话和稿件另存于当前 Windows 账户的文档文件夹。"
    !insertmacro GetDParameter $R0
    ${If} $R0 != ""
      StrCpy $INSTDIR "$R0"
    ${ElseIf} $waPreviousInstallDetected != "1"
      StrCpy $INSTDIR "D:\Program Files (x86)\${APP_FILENAME}"
      IfFileExists "D:\*.*" +2
        StrCpy $waDirectoryHint "这台电脑没有可用的 D 盘。请点“浏览”选择其他安装位置，写作资料会单独保存。"
    ${EndIf}
    StrCpy $waDirectory "$INSTDIR"
    ClearErrors
  FunctionEnd

  Function waShowImport
    IfSilent wa_skip_import
    ${If} ${isUpdated}
      Abort
    ${EndIf}
    StrCpy $waSelection ""
    StrCpy $waScannedRoot "$waRoot"
    StrCmp $waRoot "" wa_skip_import
    nsDialogs::Create 1018
    Pop $0
    StrCmp $0 error 0 +2
      Quit
    ${NSD_CreateDropList} 8u 36u 96% 100u ""
    Pop $waProfiles
    FindFirst $R0 $R1 "$waRoot\Workspace*"
    wa_scan:
      StrCmp $R1 "" wa_scanned
      !insertmacro waValidateName $R1
      StrCmp $R1 "" wa_next
      IfFileExists "$waRoot\$R1\.writing-agent\workspace.sqlite3" 0 wa_next
      ${NSD_CB_AddString} $waProfiles "$waRoot\$R1"
      wa_next:
        FindNext $R0 $R1
        Goto wa_scan
    wa_scanned:
    FindClose $R0
    SendMessage $waProfiles ${CB_GETCOUNT} 0 0 $0
    StrCmp $0 0 wa_skip_import
    SendMessage $waProfiles ${CB_FINDSTRINGEXACT} -1 "STR:$waWorkspace" $0
    StrCmp $0 -1 0 +2
      StrCpy $0 0
    ${NSD_CB_SetSelectionIndex} $waProfiles $0
    !insertmacro MUI_HEADER_TEXT "发现历史资料，要导入吗？" "请选择安装后要打开的工作区。取消安装不会更改资料。"
    ${NSD_CreateRadioButton} 0 0u 100% 14u "导入历史资料，继续之前的写作（推荐）"
    Pop $waImport
    ${NSD_CreateLabel} 8u 16u 96% 18u "直接打开选中的工作区，保留对话、稿件、版本和运行记录，不复制文件。"
    Pop $0
    ${NSD_CreateRadioButton} 0 62u 100% 14u "暂不导入，从空白工作区开始"
    Pop $waStartFresh
    ${NSD_CreateLabel} 8u 79u 96% 28u "原资料留在原处，不会被删除或覆盖。以后重新运行安装程序，仍可选择导入。模型设置不变。"
    Pop $0
    nsDialogs::Show
    Return
    wa_skip_import:
      Abort
  FunctionEnd

  Function waConfirmImport
    ${NSD_GetState} $waImport $0
    ${If} $0 == ${BST_CHECKED}
      ${NSD_GetText} $waProfiles $1
      ${GetFileName} "$1" $waSelection
      !insertmacro waValidateName $waSelection
      StrCmp $waSelection "" wa_choose
      IfFileExists "$waRoot\$waSelection\.writing-agent\workspace.sqlite3" 0 wa_choose
      Return
    ${EndIf}
    ${NSD_GetState} $waStartFresh $0
    ${If} $0 == ${BST_CHECKED}
      StrCpy $waSelection "new"
      Return
    ${EndIf}
    wa_choose:
      MessageBox MB_OK|MB_ICONINFORMATION "请先选择要导入的工作区，或选择暂不导入。"
      Abort
  FunctionEnd

!macroend

; Commit only after the program files are installed. Back/Cancel and unattended
; upgrades must never switch the database or modify any existing workspace.
!macro customInstall
  StrCmp $waSelection "" wa_import_done
  !insertmacro waLocateWorkspace
  StrCmp $waScannedRoot $waRoot 0 wa_import_failed
  StrCmp $waSelection "new" 0 wa_reuse
    StrCpy $0 0
    wa_vacant:
      IntOp $0 $0 + 1
      StrCpy $waSelection "Workspace-$0"
      IfFileExists "$waRoot\$waSelection\*.*" wa_vacant
      IfFileExists "$waRoot\$waSelection" wa_vacant
      ClearErrors
      CreateDirectory "$waRoot\$waSelection"
      IfErrors wa_import_failed
      Goto wa_save
  wa_reuse:
    IfFileExists "$waRoot\$waSelection\.writing-agent\workspace.sqlite3" 0 wa_import_failed
    StrCmp "$waRoot\$waSelection" $waWorkspace wa_import_done
  wa_save:
    ClearErrors
    GetTempFileName $R0 "$waRoot"
    IfErrors wa_import_failed
    FileOpen $R1 "$R0" w
    IfErrors wa_cleanup
    FileWrite $R1 "$waSelection"
    FileClose $R1
    IfErrors wa_cleanup
    System::Call 'kernel32::MoveFileExW(w R0,w "$waRoot\${WA_SELECTOR}",i 9)i.r0'
    StrCmp $0 1 wa_import_done
  wa_cleanup:
    Delete "$R0"
  wa_import_failed:
    MessageBox MB_OK|MB_ICONSTOP "程序已安装，但未能打开所选工作区。历史资料未被删除。请检查文档文件夹的权限和可用空间，再重新运行安装程序。"
    SetErrorLevel 2
    Abort
  wa_import_done:
    ClearErrors
!macroend

!else

Var /GLOBAL waChoice
Var /GLOBAL waKeepRadio
Var /GLOBAL waDeleteRadio
Var /GLOBAL waShownWorkspace

; Lock the exact SQLite files before changing any of them. If a file is
; busy, a path is redirected, or a restore is pending, leave them alone.
!macro waOpenFile slot suffix
  StrCpy $0 "$waWorkspace\.writing-agent\workspace.sqlite3${suffix}"
  System::Call 'kernel32::GetFileAttributesW(w r0)i.r5 ?e'
  Pop $6
  ${If} $5 == -1
    StrCmp $6 2 0 wa_close_files
  ${Else}
    IntOp $5 $5 & 0x411 ; directory, reparse point or read-only
    StrCmp $5 0 0 wa_close_files
    ; DELETE | FILE_READ_DATA, exclusive, OPEN_EXISTING, OPEN_REPARSE_POINT
    System::Call 'kernel32::CreateFileW(w r0,i 0x10001,i 0,p 0,i 3,i 0x200000,p 0)p.r${slot}'
    StrCmp $${slot} -1 wa_close_files
  ${EndIf}
!macroend

!macro waMarkFile slot remove
  ${If} $${slot} != 0
    ; FileDispositionInfo only takes effect after the handles close.
    System::Call 'kernel32::SetFileInformationByHandle(p r${slot},i 4,*i ${remove},i 4)i.r5'
    !if ${remove} == 1
      StrCmp $5 0 wa_rollback
    !endif
  ${EndIf}
!macroend

!macro waCloseFile slot
  ${If} $${slot} != 0
  ${AndIf} $${slot} != -1
    System::Call 'kernel32::CloseHandle(p r${slot})'
  ${EndIf}
!macroend

Function un.waDeleteDatabase
  StrCpy $1 0
  StrCpy $2 0
  StrCpy $3 0
  StrCpy $4 0
  StrCpy $7 "failed"
  StrCpy $0 "$DOCUMENTS\Writing Agent"
  Call un.waSafeDirectory
  IfErrors wa_close_files
  StrCpy $0 "$waWorkspace"
  Call un.waSafeDirectory
  IfErrors wa_close_files
  StrCpy $0 "$waWorkspace\.writing-agent"
  Call un.waSafeDirectory
  IfErrors wa_close_files
  IfFileExists "$0\restore-journal.json" wa_close_files
  IfFileExists "$0\workspace.sqlite3.restore-previous-*" wa_close_files
  !insertmacro waOpenFile 1 ""
  StrCmp $1 0 wa_close_files
  !insertmacro waOpenFile 2 "-wal"
  !insertmacro waOpenFile 3 "-shm"
  !insertmacro waOpenFile 4 "-journal"
  !insertmacro waMarkFile 4 1
  !insertmacro waMarkFile 3 1
  !insertmacro waMarkFile 2 1
  !insertmacro waMarkFile 1 1
  StrCpy $7 "done"
  Goto wa_close_files
  wa_rollback:
    !insertmacro waMarkFile 2 0
    !insertmacro waMarkFile 3 0
    !insertmacro waMarkFile 4 0
  wa_close_files:
    !insertmacro waCloseFile 4
    !insertmacro waCloseFile 3
    !insertmacro waCloseFile 2
    !insertmacro waCloseFile 1
    ClearErrors
    StrCmp $7 "done" +2
      SetErrors
FunctionEnd

Function un.waSafeDirectory
  System::Call 'kernel32::GetFileAttributesW(w r0)i.r5'
  IntOp $5 $5 & 0x410
  ClearErrors
  StrCmp $5 16 +2
    SetErrors
FunctionEnd

!macro customUnWelcomePage
  !insertmacro MUI_UNPAGE_WELCOME
  UninstPage custom un.waShowHistory un.waConfirmHistory

  Function un.waShowHistory
    StrCpy $waChoice ""
    !insertmacro waLocateWorkspace
    StrCpy $waShownWorkspace "$waWorkspace"
    !insertmacro MUI_HEADER_TEXT "卸载后，保留历史资料吗？" "仅影响当前 Windows 账户。取消卸载不会改动资料。"
    nsDialogs::Create 1018
    Pop $0
    StrCmp $0 error 0 +2
      Quit
    ${NSD_CreateRadioButton} 0 0u 100% 14u "保留历史资料，仅卸载程序（推荐）"
    Pop $waKeepRadio
    ${NSD_Check} $waKeepRadio
    ${NSD_OnClick} $waKeepRadio un.waUpdateButton
    ${NSD_CreateLabel} 10u 17u 96% 20u "重装后用同一个 Windows 账户打开，即可继续查看对话、稿件、版本和运行记录。"
    Pop $0
    ${NSD_CreateRadioButton} 0 42u 100% 14u "同时永久删除当前工作区的历史资料"
    Pop $waDeleteRadio
    ${NSD_OnClick} $waDeleteRadio un.waUpdateButton
    ${NSD_CreateLabel} 10u 59u 96% 21u "清除项目数据库，包含对话、稿件、版本和运行记录。已导出的文件、备份和模型设置仍会保留。"
    Pop $0
    StrCpy $1 "历史资料位置"
    StrCmp $waWorkspace "" wa_no_history
    IfFileExists "$waWorkspace\.writing-agent\workspace.sqlite3" wa_history_label
    wa_no_history:
      EnableWindow $waDeleteRadio 0
      StrCpy $1 "未在当前账户下检测到项目数据库，只卸载程序"
    wa_history_label:
    ${NSD_CreateLabel} 0 88u 100% 12u "$1"
    Pop $0
    ${NSD_CreateText} 0 103u 100% 14u "$waShownWorkspace"
    Pop $0
    SendMessage $0 ${EM_SETREADONLY} 1 0
    GetDlgItem $0 $HWNDPARENT 1
    SendMessage $0 ${WM_SETTEXT} 0 "STR:保留并卸载"
    nsDialogs::Show
  FunctionEnd

  Function un.waUpdateButton
    Pop $0
    ${NSD_GetState} $waDeleteRadio $1
    GetDlgItem $0 $HWNDPARENT 1
    ${If} $1 == ${BST_CHECKED}
      SendMessage $0 ${WM_SETTEXT} 0 "STR:删除并卸载…"
    ${Else}
      SendMessage $0 ${WM_SETTEXT} 0 "STR:保留并卸载"
    ${EndIf}
  FunctionEnd

  Function un.waConfirmHistory
    StrCpy $waChoice "keep"
    ${NSD_GetState} $waDeleteRadio $0
    ${If} $0 == ${BST_CHECKED}
      MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON2 "永久删除下方工作区的全部项目、对话、稿件版本和运行记录？$\r$\n$\r$\n$waShownWorkspace$\r$\n$\r$\n删除后无法撤销。选择“否”返回上一步。" IDYES wa_confirm_delete
      Abort
      wa_confirm_delete:
      StrCpy $waChoice "delete"
    ${EndIf}
  FunctionEnd
!macroend

!macro customUnInstall
  !insertmacro waProtectWorkspace
  IfSilent wa_keep_data
  ${If} ${isUpdated}
    Goto wa_keep_data
  ${EndIf}
  StrCmp $waChoice "keep" wa_keep_data
  StrCmp $waChoice "delete" 0 wa_cancel_uninstall
  StrCmp $waWorkspace "" wa_cancel_uninstall
  StrCmp $waWorkspace $waShownWorkspace 0 wa_cancel_uninstall
  ClearErrors
  ${GetParameters} $R0
  ${GetOptions} $R0 "/KEEP_APP_DATA" $R1
  IfErrors 0 wa_keep_data
  ClearErrors
  SetShellVarContext current
  Call un.waDeleteDatabase
  IfErrors wa_cancel_uninstall
  ${If} $installMode == "all"
    SetShellVarContext all
  ${EndIf}
  Goto wa_keep_data
  wa_cancel_uninstall:
    MessageBox MB_OK|MB_ICONSTOP "无法安全清除历史资料，已停止卸载。请关闭 Writing Agent，检查文档目录和备份，或重新选择“保留历史资料”。"
    SetErrorLevel 2
    Abort
  wa_keep_data:
    ClearErrors
!macroend

!endif

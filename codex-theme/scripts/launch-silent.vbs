' Codex Dream Studio - Zero-Console-Flash GUI Shortcut Wrapper
' Launches scripts\launch-hidden.ps1 with WindowStyle=0 so Desktop/Start Menu/Taskbar
' shortcuts never flash a terminal window. Shows a dialog only on failure.

Option Explicit

Dim fso, shell, scriptDir, psScript, args, i, cmd, exitCode, logPath
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
psScript = fso.BuildPath(scriptDir, "launch-hidden.ps1")
logPath = fso.BuildPath(fso.GetParentFolderName(scriptDir), "cache\launcher.log")

args = ""
For i = 0 To WScript.Arguments.Count - 1
  args = args & " """ & Replace(WScript.Arguments(i), """", """""") & """"
Next

cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & psScript & """ -Silent" & args
exitCode = shell.Run(cmd, 0, True)

If exitCode <> 0 Then
  shell.Popup "Codex Dream Studio failed to start (exit code " & exitCode & ")." & vbCrLf & _
              "Check log: " & logPath, 0, "Codex Dream Studio", 16
  WScript.Quit exitCode
End If
WScript.Quit 0

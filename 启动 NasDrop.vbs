Set WshShell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)

WshShell.CurrentDirectory = scriptDir
WshShell.Run "node """ & scriptDir & "\server.mjs""", 0, False
WScript.Sleep 600

edgePath = "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
If Not fso.FileExists(edgePath) Then
  edgePath = "C:\Program Files\Microsoft\Edge\Application\msedge.exe"
End If

If fso.FileExists(edgePath) Then
  WshShell.Run """" & edgePath & """ --app=http://127.0.0.1:19527 --window-size=1280,820 --user-data-dir=""" & scriptDir & "\data\edge-profile""", 1, False
Else
  WshShell.Run "http://127.0.0.1:19527", 1, False
End If

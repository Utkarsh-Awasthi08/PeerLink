param([switch]$Installer)
$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')
if ($env:OS -ne 'Windows_NT') { throw 'Run this script on Windows with JDK 21.' }
& .\gradlew.bat :core:test test packageInput
if ($LASTEXITCODE -ne 0) { throw 'Build or tests failed.' }
$Jpackage = Join-Path $env:JAVA_HOME 'bin\jpackage.exe'
if (!(Test-Path $Jpackage)) { throw 'Set JAVA_HOME to JDK 21.' }
$Type = if ($Installer) { 'exe' } else { 'app-image' }
$Destination = Join-Path 'dist' ((Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + $Type)
& $Jpackage --type $Type --name PeerLink --app-version 0.1.0 --input build/package-input --main-jar PeerLinkWindows.jar --main-class com.peerlink.windows.MainKt --dest $Destination
if ($LASTEXITCODE -ne 0) { throw 'Packaging failed.' }

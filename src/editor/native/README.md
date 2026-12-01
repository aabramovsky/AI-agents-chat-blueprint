# Native Windows window

`EditorWindow.cs` embeds WebView2 in a WinForms window. It never launches Edge or
Chrome. OS account SSO is explicitly disabled, autofill/password storage is off,
and navigation is restricted to the exact localhost origin supplied by the host.
No external windows, downloads or site permissions are accepted. Closing the
window disposes its view and leaves the separate agent manager running.

The source is compiled with the Windows .NET Framework compiler on first launch
into the editor data directory; later launches use a content-addressed cache.
Windows x64 and .NET Framework 4.8 are the tested target. An installed Evergreen
WebView2 Runtime is required. No browser fallback is automatic.

`vendor/` contains unmodified files from Microsoft.Web.WebView2 **1.0.3650.58**:
the two net462 Core/WinForms assemblies and the win-x64 native loader, with their
original LICENSE.txt and NOTICE.txt. Upstream:
https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.3650.58
NuGet archive SHA-256:
`911a472128c82ac8baa0c486c23342cc9dd6e7dc50d754e676726642ca065c60`.

Runtime API reference:
https://learn.microsoft.com/en-us/dotnet/api/microsoft.web.webview2.core.corewebview2environmentoptions.allowsinglesignonusingosprimaryaccount

The SHA-256 of each bundled DLL is pinned in `vendor/checksums.json` and verified
before compilation or using the cached executable. Package manifests also verify
these files at installation. The locally compiled executable is unsigned.

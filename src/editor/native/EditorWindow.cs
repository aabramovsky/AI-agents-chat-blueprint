using System;
using System.Drawing;
using System.IO;
using System.Diagnostics;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal sealed class EditorWindow : Form
{
    private readonly WebView2 view = new WebView2();
    private readonly Uri entry;
    private readonly string dataDirectory;
    private readonly string readyFile;
    private readonly string clipboardDirectory;
    private readonly NotifyIcon tray = new NotifyIcon();
    private readonly ContextMenuStrip trayMenu = new ContextMenuStrip();
    private readonly HashSet<string> clipboardFiles = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    private bool pickerOpen;

    public EditorWindow(Uri url, string data, string ready, string clipboard)
    {
        entry = url;
        dataDirectory = data;
        readyFile = ready;
        clipboardDirectory = clipboard;
        Text = UiTexts.Get("native.window.title");
        ClientSize = new Size(1280, 820);
        MinimumSize = new Size(760, 560);
        StartPosition = FormStartPosition.CenterScreen;
        SetWindowBackground(this, view);
        using (var stream = typeof(EditorWindow).Assembly.GetManifestResourceStream("AgentsChat.Icon"))
            Icon = new Icon(stream);
        trayMenu.Items.Add(UiTexts.Get("native.tray.show"), null, (sender, args) => RestoreWindow());
        trayMenu.Items.Add(UiTexts.Get("native.tray.close"), null, (sender, args) => Close());
        tray.Icon = Icon;
        tray.Text = "Agents Chat";
        tray.ContextMenuStrip = trayMenu;
        tray.DoubleClick += (sender, args) => RestoreWindow();
        tray.Visible = true;
        view.Dock = DockStyle.Fill;
        Controls.Add(view);
        Shown += async (sender, args) => await InitializeView();
        FormClosed += (sender, args) => {
            foreach (var file in clipboardFiles) { try { File.Delete(file); } catch { } }
            tray.Visible = false;
            tray.Dispose();
            trayMenu.Dispose();
            view.Dispose();
            Icon.Dispose();
        };
    }

    private static void SetWindowBackground(Form window, WebView2 browser)
    {
        string hex = Environment.GetEnvironmentVariable("WEBVIEW2_DEFAULT_BACKGROUND_COLOR");
        int argb;
        if (hex == null || hex.Length != 8 || !hex.StartsWith("FF", StringComparison.Ordinal) ||
            !Int32.TryParse(hex, System.Globalization.NumberStyles.HexNumber,
                System.Globalization.CultureInfo.InvariantCulture, out argb)) return;
        Color color = Color.FromArgb(argb);
        window.BackColor = color;
        browser.BackColor = color;
        browser.DefaultBackgroundColor = color;
    }

    private void RestoreWindow()
    {
        Show();
        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
        Activate();
    }

    private async Task InitializeView()
    {
        try
        {
            // This is an embedded runtime, never a normal Edge/Chrome browser profile.
            var options = new CoreWebView2EnvironmentOptions();
            options.AllowSingleSignOnUsingOSPrimaryAccount = false;
            var environment = await CoreWebView2Environment.CreateAsync(null, dataDirectory, options);
            await view.EnsureCoreWebView2Async(environment);
            var settings = view.CoreWebView2.Settings;
            settings.IsGeneralAutofillEnabled = false;
            settings.IsPasswordAutosaveEnabled = false;
            settings.AreDefaultContextMenusEnabled = false;
            settings.AreDevToolsEnabled = false;
            settings.IsStatusBarEnabled = false;
            settings.AreBrowserAcceleratorKeysEnabled = false;
            settings.IsWebMessageEnabled = true;
            await view.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync("window.__agentsChatReveal = true; window.__agentsChatAttachments = true; window.__agentsChatFolders = true; window.__agentsChatSave = true;");
            view.CoreWebView2.WebMessageReceived += async (sender, args) => {
                Uri source;
                if (!Uri.TryCreate(args.Source, UriKind.Absolute, out source) ||
                    source.GetLeftPart(UriPartial.Authority) != entry.GetLeftPart(UriPartial.Authority)) return;
                var json = new JavaScriptSerializer();
                string id = null;
                string responseType = "reveal-result";
                try {
                    // A single formatted message can exceed the serializer's default 2 MiB.
                    var raw = args.WebMessageAsJson;
                    json.MaxJsonLength = Math.Max(json.MaxJsonLength, raw.Length);
                    var request = json.Deserialize<Dictionary<string, string>>(raw);
                    if (request == null || !request.ContainsKey("type") ||
                        !request.TryGetValue("id", out id) || id == null || id.Length > 80) return;
                    if (request["type"] == "pick-folder" || request["type"] == "save-message") {
                        var save = request["type"] == "save-message";
                        responseType = save ? "save-result" : "folder-result";
                        if (pickerOpen) throw new NativeError("picker-busy", "native.error.pickerBusy");
                        pickerOpen = true;
                        // Leave WebMessageReceived before entering a modal Windows message loop.
                        // Keep it on this UI/STA thread and use the real editor as the owner.
                        try {
                            if (save) {
                                var format = request["format"];
                                var content = request["content"];
                                BeginInvoke(new Action(() => SaveMessage(id, format, content)));
                            } else {
                                string initial;
                                request.TryGetValue("path", out initial);
                                BeginInvoke(new Action(() => PickProjectFolder(id, initial)));
                            }
                        } catch { pickerOpen = false; throw; }
                        return;
                    }
                    if (request["type"] == "clipboard-release" || request["type"] == "clipboard-keep") {
                        responseType = "attachment-result";
                        var file = request["path"];
                        ReleaseClipboardFile(clipboardFiles, file, request["type"] == "clipboard-keep");
                        view.CoreWebView2.PostWebMessageAsJson(json.Serialize(new { type = responseType, id, ok = true }));
                        return;
                    }
                    if (request["type"] == "clipboard" || request["type"] == "file-paths") {
                        responseType = "attachment-result";
                        object data;
                        if (request["type"] == "clipboard") data = ReadClipboard();
                        else {
                            var paths = new List<string>();
                            if (args.AdditionalObjects != null) foreach (var item in args.AdditionalObjects) {
                                var file = item as CoreWebView2File;
                                paths.Add(file == null ? "" : file.Path);
                                if (paths.Count > 10) throw new NativeError("too-many-files", "native.error.tooManyFiles");
                            }
                            data = new { paths };
                        }
                        view.CoreWebView2.PostWebMessageAsJson(json.Serialize(new { type = responseType, id, ok = true, data }));
                        return;
                    }
                    if (request["type"] != "reveal-file") return;
                    await DesktopLinks.Reveal(request["path"]);
                    view.CoreWebView2.PostWebMessageAsJson(json.Serialize(new { type = "reveal-result", id, ok = true }));
                } catch (Exception error) {
                    if (id != null && !IsDisposed)
                        view.CoreWebView2.PostWebMessageAsJson(json.Serialize(new { type = responseType, id, ok = false, error = error.Message, code = NativeError.CodeOf(error) }));
                }
            };
            view.CoreWebView2.NavigationStarting += (sender, args) => {
                Uri target;
                if (!Uri.TryCreate(args.Uri, UriKind.Absolute, out target) ||
                    target.Scheme != entry.Scheme || target.Host != entry.Host || target.Port != entry.Port)
                    args.Cancel = true;
            };
            view.CoreWebView2.NewWindowRequested += (sender, args) => { args.Handled = true; };
            view.CoreWebView2.PermissionRequested += (sender, args) => {
                Uri source;
                args.State = CoreWebView2PermissionState.Deny;
                if (args.PermissionKind == CoreWebView2PermissionKind.Microphone &&
                    args.IsUserInitiated && Uri.TryCreate(args.Uri, UriKind.Absolute, out source) &&
                    source.Scheme == entry.Scheme && source.Host == entry.Host && source.Port == entry.Port &&
                    source.AbsolutePath == "/" && source.UserInfo.Length == 0) {
                    args.SavesInProfile = false;
                    args.State = CoreWebView2PermissionState.Allow;
                }
            };
            view.CoreWebView2.DownloadStarting += (sender, args) => { args.Cancel = true; };
            view.CoreWebView2.NavigationCompleted += (sender, args) => {
                if (args.IsSuccess) File.WriteAllText(readyFile, "ready");
                else File.WriteAllText(readyFile, "error: " + UiTexts.Get("native.window.navigationFailed") + " " + args.WebErrorStatus);
            };
            view.CoreWebView2.Navigate(entry.AbsoluteUri);
        }
        catch (Exception error)
        {
            var message = UiTexts.Get("native.window.webview2Missing") + "\n\n" + error.Message;
            File.WriteAllText(readyFile, "error: " + message);
            MessageBox.Show(this, message, "Agents Chat", MessageBoxButtons.OK, MessageBoxIcon.Error);
            Close();
        }
    }

    private void PickProjectFolder(string id, string initial)
    {
        var json = new JavaScriptSerializer();
        try {
            using (var dialog = new FolderBrowserDialog()) {
                dialog.Description = UiTexts.Get("native.folder.description");
                dialog.ShowNewFolderButton = true;
                var selected = InitialProjectFolder(initial);
                if (selected != null) dialog.SelectedPath = selected;
                var result = dialog.ShowDialog(this);
                if (!IsDisposed)
                    view.CoreWebView2.PostWebMessageAsJson(json.Serialize(new {
                        type = "folder-result", id, ok = true,
                        path = result == DialogResult.OK ? dialog.SelectedPath : null
                    }));
            }
        } catch (Exception error) {
            if (!IsDisposed)
                view.CoreWebView2.PostWebMessageAsJson(json.Serialize(new { type = "folder-result", id, ok = false, error = error.Message, code = NativeError.CodeOf(error) }));
        } finally { pickerOpen = false; }
    }

    private async void SaveMessage(string id, string format, string content)
    {
        bool saved = false, ok = false;
        try {
            if ((format != "txt" && format != "html") || content == null) return;
            using (var dialog = new SaveFileDialog()) {
                dialog.DefaultExt = format;
                dialog.Filter = format.ToUpperInvariant() + " (*." + format + ")|*." + format;
                dialog.FileName = "message-" + DateTime.Now.ToString("yyyyMMdd-HHmmss") + "." + format;
                // Confirm the actual destination below. A file may have appeared
                // after the dialog checked a previously unused name.
                dialog.OverwritePrompt = false;
                dialog.RestoreDirectory = true;
                // The page supplies content only. The path always comes from the user.
                if (dialog.ShowDialog(this) == DialogResult.OK) {
                    var path = dialog.FileName;
                    if (!String.Equals(Path.GetExtension(path), "." + format, StringComparison.OrdinalIgnoreCase) ||
                        Path.GetFileName(path).Contains(":")) return;
                    var target = await Task.Run(() => {
                        var current = new FileInfo(path);
                        return current.Exists ? current : null;
                    });
                    if (IsDisposed) return;
                    if (target != null && MessageBox.Show(this, UiTexts.Get("native.message.replace") + "\n\n" + path,
                        Text, MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) != DialogResult.Yes) {
                        ok = true;
                        return;
                    }
                    await Task.Run(() => WriteMessage(path, content, target));
                    saved = true;
                }
                ok = true;
            }
        } catch (Exception) {
            // Report the failure without returning a local path to the page.
            ok = false;
        } finally {
            pickerOpen = false;
            if (!IsDisposed)
                view.CoreWebView2.PostWebMessageAsJson(new JavaScriptSerializer().Serialize(new {
                    type = "save-result", id, ok, saved
                }));
        }
    }

    // Do not truncate an existing document if the write runs out of space.
    private static void WriteMessage(string path, string content, FileInfo confirmed)
    {
        var temporary = Path.Combine(Path.GetDirectoryName(path), Path.GetRandomFileName());
        var stream = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None);
        try {
            using (stream)
            using (var writer = new StreamWriter(stream, new System.Text.UTF8Encoding(false)))
                writer.Write(content);
            if (confirmed == null) File.Move(temporary, path);
            else {
                var current = new FileInfo(path);
                if (!current.Exists || current.CreationTimeUtc != confirmed.CreationTimeUtc ||
                    current.LastWriteTimeUtc != confirmed.LastWriteTimeUtc || current.Length != confirmed.Length)
                    throw new IOException();
                File.Replace(temporary, path, null);
            }
        } catch {
            File.Delete(temporary);
            throw;
        }
    }

    public static string InitialProjectFolder(string value)
    {
        // This is only a hint. Invalid pasted text must never prevent opening the picker.
        try {
            if (String.IsNullOrWhiteSpace(value) || !Path.IsPathRooted(value) || !Directory.Exists(value)) return null;
            return Path.GetFullPath(value);
        } catch (ArgumentException) { return null; }
          catch (NotSupportedException) { return null; }
          catch (IOException) { return null; }
          catch (System.Security.SecurityException) { return null; }
    }

    private object ReadClipboard()
    {
        var kind = ClipboardKind(Clipboard.ContainsFileDropList(), Clipboard.ContainsText(), Clipboard.ContainsImage());
        if (kind == "files") {
            var paths = new List<string>();
            foreach (string file in Clipboard.GetFileDropList()) {
                paths.Add(file);
                if (paths.Count > 10) throw new NativeError("too-many-files", "native.error.tooManyFiles");
            }
            return new { paths };
        }
        if (kind == "text") {
            var text = Clipboard.GetText();
            if (text.Length > 1000000) throw new NativeError("text-too-large", "native.error.textTooLarge");
            return new { text };
        }
        if (kind == "image") {
            using (var image = Clipboard.GetImage()) {
                if (image == null) throw new NativeError("image-unreadable", "native.error.imageUnreadable");
                if ((long)image.Width * image.Height > 100000000) throw new NativeError("image-too-large", "native.error.imageTooLarge");
                var folder = clipboardDirectory;
                Directory.CreateDirectory(folder);
                var file = Path.Combine(folder, UiTexts.FileName("native.clipboard.screenshot", "Screenshot") + "-" + DateTime.Now.ToString("yyyyMMdd-HHmmss") + "-" + Guid.NewGuid().ToString("N") + ".png");
                image.Save(file, System.Drawing.Imaging.ImageFormat.Png);
                clipboardFiles.Add(file);
                return new { paths = new string[] { file } };
            }
        }
        return new { text = "" };
    }

    public static string ClipboardKind(bool files, bool text, bool image)
    { return files ? "files" : text ? "text" : image ? "image" : "empty"; }

    public static void ReleaseClipboardFile(HashSet<string> owned, string file, bool keep)
    {
        if (!owned.Contains(file)) return;
        if (!keep) File.Delete(file);
        owned.Remove(file);
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetFinalPathNameByHandle(Microsoft.Win32.SafeHandles.SafeFileHandle handle,
        System.Text.StringBuilder name, uint capacity, uint flags);

    // Check the drive before resolving any components. Then check the open
    // handle itself before copying bytes from that same handle to the host.
    private static bool ReadLocalSound(string path)
    {
        try
        {
            string full = Path.GetFullPath(path);
            string root = Path.GetPathRoot(full);
            if (root.Length != 3 || root[1] != ':') return false;
            DriveType type = new DriveInfo(root).DriveType;
            if (type != DriveType.Fixed && type != DriveType.Removable &&
                type != DriveType.Ram && type != DriveType.CDRom) return false;
            string current = root;
            foreach (string part in full.Substring(root.Length).Split(Path.DirectorySeparatorChar))
            {
                current = Path.Combine(current, part);
                if ((File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0) return false;
            }
            using (var file = new FileStream(full, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                var name = new System.Text.StringBuilder(32768);
                uint n = GetFinalPathNameByHandle(file.SafeFileHandle, name, (uint)name.Capacity, 0);
                if (n == 0 || n >= name.Capacity ||
                    !String.Equals(name.ToString(), @"\\?\" + full, StringComparison.OrdinalIgnoreCase)) return false;
                // Volume GUIDs are local. A mapped remote share has none.
                n = GetFinalPathNameByHandle(file.SafeFileHandle, name, (uint)name.Capacity, 1);
                if (n == 0 || n >= name.Capacity || !name.ToString().StartsWith(@"\\?\Volume{", StringComparison.OrdinalIgnoreCase))
                    return false;
                long remaining = file.Length;
                if (remaining < 12 || remaining > 2 * 1024 * 1024) return false;
                byte[] buffer = new byte[Math.Min(remaining, 65536)];
                using (var output = Console.OpenStandardOutput())
                {
                    while (remaining > 0)
                    {
                        int count = file.Read(buffer, 0, (int)Math.Min(remaining, buffer.Length));
                        if (count == 0) return false;
                        output.Write(buffer, 0, count);
                        remaining -= count;
                    }
                }
                return true;
            }
        }
        catch { return false; }
    }

    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "--dictation")
            return Dictation.Run();
        if (args.Length == 2 && args[0] == "--read-local-sound")
            return ReadLocalSound(args[1]) ? 0 : 1;
        if (args.Length == 2 && (args[0] == "--open-web" || args[0] == "--reveal"))
            return DesktopLinks.Open(args[0], args[1]);
        Uri url;
        // The fifth and sixth arguments are optional: --ui-texts <file> with this window's native.* labels.
        if (!(args.Length == 4 || (args.Length == 6 && args[4] == "--ui-texts")) || !Uri.TryCreate(args[0], UriKind.Absolute, out url) ||
            url.Scheme != "http" || url.Host != "127.0.0.1" || url.UserInfo.Length != 0) return 2;
        if (args.Length == 6) UiTexts.Load(args[5]);
        Directory.CreateDirectory(args[1]);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new EditorWindow(url, args[1], args[2], args[3]));
        return 0;
    }
}

internal static class DesktopLinks
{
    [DllImport("ole32.dll")]
    private static extern int CoInitializeEx(IntPtr reserved, uint concurrency);
    [DllImport("ole32.dll")]
    private static extern void CoUninitialize();
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern int SHParseDisplayName(string name, IntPtr bind, out IntPtr item, uint attributes, out uint found);
    [DllImport("shell32.dll")]
    private static extern int SHOpenFolderAndSelectItems(IntPtr item, uint count, IntPtr children, uint flags);
    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr window, int command);

    private static bool ValidTarget(string target)
    {
        return !String.IsNullOrEmpty(target) && target.Length <= 8192 && !Array.Exists(target.ToCharArray(), ch =>
            Char.IsControl(ch) || (ch >= '\u202a' && ch <= '\u202e') || (ch >= '\u2066' && ch <= '\u2069'));
    }

    private static void Release(object value)
    {
        if (value != null && Marshal.IsComObject(value)) Marshal.ReleaseComObject(value);
    }

    internal static async Task Reveal(string target)
    {
        // Run from the foreground editor process, not its detached HTTP manager.
        if (!ValidTarget(target)) throw new NativeError("invalid-path", "native.error.invalidPath");
        target = target.Replace('/', '\\');
        if (!Path.IsPathRooted(target) || target.StartsWith(@"\\?\") || target.StartsWith(@"\\.\") ||
            (!File.Exists(target) && !Directory.Exists(target)))
            throw new NativeError("not-found", "native.error.notFound");
        target = Path.GetFullPath(target);
        var parent = Path.GetDirectoryName(target.TrimEnd('\\'));
        var folderPath = String.IsNullOrEmpty(parent) ? target : parent;
        IntPtr item = IntPtr.Zero;
        uint attributes;
        Marshal.ThrowExceptionForHR(CoInitializeEx(IntPtr.Zero, 2));
        object shell = null, windows = null;
        try {
            Marshal.ThrowExceptionForHR(SHParseDisplayName(target, IntPtr.Zero, out item, 0, out attributes));
            Marshal.ThrowExceptionForHR(SHOpenFolderAndSelectItems(item, 0, IntPtr.Zero, 0));
            shell = Activator.CreateInstance(Type.GetTypeFromProgID("Shell.Application"));
            windows = ((dynamic)shell).Windows();
            var watch = Stopwatch.StartNew();
            bool fallbackOpened = false;
            while (watch.ElapsedMilliseconds < 7000) {
                for (int i = 0; i < (int)((dynamic)windows).Count; i++) {
                    object window = null, document = null, folder = null, self = null, selected = null;
                    try {
                        window = ((dynamic)windows).Item(i);
                        document = ((dynamic)window).Document;
                        folder = ((dynamic)document).Folder;
                        self = ((dynamic)folder).Self;
                        string openedPath = ((dynamic)self).Path;
                        if (!String.Equals(openedPath.TrimEnd('\\'), folderPath.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase)) continue;
                        if (!String.IsNullOrEmpty(parent)) {
                            selected = ((dynamic)folder).ParseName(Path.GetFileName(target.TrimEnd('\\')));
                            if (selected == null) continue;
                            // Select, deselect others, scroll into view, and focus the item.
                            ((dynamic)document).SelectItem(selected, 1 | 4 | 8 | 16);
                        }
                        IntPtr hwnd = new IntPtr((long)((dynamic)window).HWND);
                        if (IsIconic(hwnd)) ShowWindow(hwnd, 9); // SW_RESTORE only if minimized
                        SetForegroundWindow(hwnd);
                        await Task.Delay(80);
                        if (GetForegroundWindow() == hwnd) return;
                    } catch (COMException) { // An Explorer window can close during enumeration.
                    } catch (Microsoft.CSharp.RuntimeBinder.RuntimeBinderException) {
                        // A new window may not yet have Document; non-folder shell windows have no Folder.
                    } finally {
                        Release(selected); Release(self); Release(folder); Release(document); Release(window);
                    }
                }
                if (!fallbackOpened && watch.ElapsedMilliseconds >= 1800) {
                    // A successful shell request is not proof that Explorer opened a window.
                    ((dynamic)shell).Open(folderPath);
                    fallbackOpened = true;
                }
                await Task.Delay(120);
            }
            throw new NativeError("foreground-failed", "native.error.foreground");
        } finally {
            Release(windows); Release(shell);
            if (item != IntPtr.Zero) Marshal.FreeCoTaskMem(item);
            CoUninitialize();
        }
    }

    internal static int Open(string action, string target)
    {
        try
        {
            if (!ValidTarget(target)) return 2;
            if (action == "--open-web")
            {
                Uri url;
                if (!Uri.TryCreate(target, UriKind.Absolute, out url) ||
                    (url.Scheme != "http" && url.Scheme != "https") || url.Host.Length == 0 || url.UserInfo.Length != 0) return 2;
                Process.Start(new ProcessStartInfo(url.AbsoluteUri) { UseShellExecute = true });
            }
            else
            {
                // Reveal an existing filesystem item; never execute the referenced file.
                if (!Path.IsPathRooted(target) || target.StartsWith(@"\\?\") || target.StartsWith(@"\\.\") ||
                    (!File.Exists(target) && !Directory.Exists(target))) return 2;
                IntPtr item = IntPtr.Zero;
                uint attributes;
                var initialized = CoInitializeEx(IntPtr.Zero, 2);
                Marshal.ThrowExceptionForHR(initialized);
                try
                {
                    Marshal.ThrowExceptionForHR(SHParseDisplayName(Path.GetFullPath(target), IntPtr.Zero, out item, 0, out attributes));
                    Marshal.ThrowExceptionForHR(SHOpenFolderAndSelectItems(item, 0, IntPtr.Zero, 0));
                }
                finally {
                    if (item != IntPtr.Zero) Marshal.FreeCoTaskMem(item);
                    CoUninitialize();
                }
            }
            return 0;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error.Message);
            return 1;
        }
    }
}

/// The labels of this window, passed by the launcher from the shared catalog for one run (--ui-texts).
/// There is no second dictionary here: a missing label shows its key.
internal static class UiTexts
{
    private static Dictionary<string, string> values = new Dictionary<string, string>();

    internal static void Load(string path)
    {
        try {
            var parsed = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(File.ReadAllText(path, System.Text.Encoding.UTF8));
            var next = new Dictionary<string, string>();
            if (parsed != null) foreach (var item in parsed)
                if (item.Key.StartsWith("native.") && item.Value is string) next[item.Key] = (string)item.Value;
            values = next;
        } catch (Exception) { values = new Dictionary<string, string>(); }
    }

    internal static string Get(string key)
    {
        string value;
        return values.TryGetValue(key, out value) && !String.IsNullOrEmpty(value) ? value : key;
    }

    /// A label that becomes part of a file name: invalid characters and a missing label fall back to plain ASCII.
    internal static string FileName(string key, string fallback)
    {
        string value;
        if (!values.TryGetValue(key, out value) || String.IsNullOrWhiteSpace(value) || value.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0) return fallback;
        return value.Trim();
    }
}

/// An error of this window itself: the page receives its code next to the localized message.
internal sealed class NativeError : Exception
{
    internal readonly string Code;
    internal NativeError(string code, string key) : base(UiTexts.Get(key)) { Code = code; }
    internal static string CodeOf(Exception error) { var own = error as NativeError; return own == null ? null : own.Code; }
}

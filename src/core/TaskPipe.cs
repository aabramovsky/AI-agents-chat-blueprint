// Windows transport for task-channel.mjs. The host owns the connected
// streams only. It never receives the launch keys or decides task grants.
using System;
using System.IO;
using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Collections.Concurrent;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

public static class TaskPipe {
    const int Duplex = 3, Overlapped = 0x40000000, First = 0x80000, RejectRemote = 8;
    const int MaxBytes = 4 * 65536;
    static readonly SecurityIdentifier user = WindowsIdentity.GetCurrent().User;
    static readonly ConcurrentDictionary<string, NamedPipeServerStream> listeners = new ConcurrentDictionary<string, NamedPipeServerStream>();
    static readonly ConcurrentDictionary<string, NamedPipeServerStream> clients = new ConcurrentDictionary<string, NamedPipeServerStream>();
    static readonly object output = new object();

    [StructLayout(LayoutKind.Sequential)]
    struct Attributes {
        public int Size;
        public IntPtr Descriptor;
        public int Inherit;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafePipeHandle CreateNamedPipe(string name, int mode, int flags, int instances,
        int outputBuffer, int inputBuffer, int timeout, ref Attributes security);

    static NamedPipeServerStream Create(string id, bool first) {
        var security = new PipeSecurity();
        security.SetAccessRuleProtection(true, false);
        security.SetOwner(user);
        security.AddAccessRule(new PipeAccessRule(user, PipeAccessRights.FullControl, AccessControlType.Allow));
        var descriptor = GCHandle.Alloc(security.GetSecurityDescriptorBinaryForm(), GCHandleType.Pinned);
        try {
            var attr = new Attributes { Size = Marshal.SizeOf(typeof(Attributes)), Descriptor = descriptor.AddrOfPinnedObject() };
            var handle = CreateNamedPipe(@"\\.\pipe\achat-" + id, Duplex | Overlapped | (first ? First : 0),
                RejectRemote, 13, 65536, 65536, 0, ref attr);
            if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
            try { return new NamedPipeServerStream(PipeDirection.InOut, true, false, handle); }
            catch { handle.Dispose(); throw; }
        } finally { descriptor.Free(); }
    }

    static void Send(string id, string message) {
        lock (output) Console.WriteLine(id + " " + message);
    }

    static void Listen(string id, bool first) {
        var pipe = Create(id, first);
        listeners[id] = pipe;
        Wait(id, pipe);
    }

    static void Wait(string id, NamedPipeServerStream pipe) {
        pipe.BeginWaitForConnection(ar => {
            try {
                pipe.EndWaitForConnection(ar);
                lock (listeners) {
                    NamedPipeServerStream found;
                    if (!listeners.TryGetValue(id, out found) || found != pipe) { pipe.Dispose(); return; }
                    // Maintain at least one instance, so the name cannot change owners.
                    if (Count(id) >= 12) {
                        pipe.Disconnect();
                        Wait(id, pipe);
                        return;
                    }
                    Listen(id, false);
                    var connection = id + ":" + Guid.NewGuid().ToString("N");
                    clients[connection] = pipe;
                    Read(connection, pipe);
                }
            } catch { pipe.Dispose(); }
        }, null);
    }

    // The thirteenth handle is always reserved for the listener.
    static int Count(string id) {
        int n = 0;
        foreach (var key in clients.Keys) if (key.StartsWith(id + ":", StringComparison.Ordinal)) n++;
        return n;
    }


    static void Drop(string key) {
        NamedPipeServerStream pipe;
        if (!clients.TryRemove(key, out pipe)) return;
        pipe.Dispose();
        Send(key, "-");
    }

    static async void Read(string key, NamedPipeServerStream pipe) {
        try {
            using (var timer = new Timer(_ => Drop(key), null, 5000, Timeout.Infinite)) {
                var bytes = new byte[4096];
                using (var frame = new MemoryStream()) {
                    while (true) {
                        int n = await pipe.ReadAsync(bytes, 0, bytes.Length);
                        if (n == 0 || frame.Length + n > MaxBytes) break;
                        frame.Write(bytes, 0, n);
                        int lf = Array.IndexOf(bytes, (byte)10, 0, n);
                        if (lf < 0) continue;
                        if (lf != n - 1) break;
                        // RunAsClient checks the security context of the last
                        // bytes actually read. Never fall back to our process token.
                        bool same = false;
                        pipe.RunAsClient(delegate {
                            using (var peer = WindowsIdentity.GetCurrent(true))
                                same = peer != null && user.Equals(peer.User);
                        });
                        if (!same) break;
                        Send(key, Convert.ToBase64String(frame.ToArray()));
                        frame.SetLength(0);
                    }
                }
            }
        } catch { /* Failure to identify the client closes this exchange. */ }
        finally { Drop(key); }
    }

    static async void Write(string key, string data) {
        NamedPipeServerStream pipe;
        if (!clients.TryGetValue(key, out pipe)) return;
        try {
            var bytes = Convert.FromBase64String(data);
            await pipe.WriteAsync(bytes, 0, bytes.Length);
        } catch { Drop(key); }
    }

    public static void Run() {
        string line;
        while ((line = Console.ReadLine()) != null) {
            int at = line.IndexOf(' ');
            if (at <= 0) continue;
            var key = line.Substring(0, at);
            var op = line.Substring(at + 1);
            if (op == "+") {
                try { lock (listeners) Listen(key, true); Send(key, "+"); }
                catch { Send(key, "-"); }
            } else if (op == "-" && key.Length == 32) {
                lock (listeners) {
                    NamedPipeServerStream listener;
                    if (listeners.TryRemove(key, out listener)) listener.Dispose();
                    foreach (var client in clients.Keys)
                        if (client.StartsWith(key + ":", StringComparison.Ordinal)) Drop(client);
                }
            } else if (op == "-") Drop(key);
            else Write(key, op);
        }
    }
}

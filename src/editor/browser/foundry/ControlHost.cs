// Windows Native Messaging uses the same length-prefixed JSON as the broker.
// No shell commands or command line arguments from web pages are accepted.
using System;
using System.IO;
using System.IO.Pipes;
using System.Text;
using System.Threading.Tasks;

internal static class ControlHost
{
    private static int Main()
    {
        try
        {
            string[] config = File.ReadAllLines(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "host.pipe"));
            using (var channel = new NamedPipeClientStream(".", config[0], PipeDirection.InOut, PipeOptions.Asynchronous))
            {
                channel.Connect(3000);
                var key = Encoding.UTF8.GetBytes("{\"native\":\"" + config[1] + "\"}");
                channel.Write(BitConverter.GetBytes(key.Length), 0, 4);
                channel.Write(key, 0, key.Length);
                var input = Console.OpenStandardInput();
                var output = Console.OpenStandardOutput();
                // Console streams can block synchronously on Windows.
                Task.WaitAny(Task.Run(() => input.CopyTo(channel)), Task.Run(() => channel.CopyTo(output)));
            }
            return 0;
        }
        catch (Exception) { return 1; }
    }
}

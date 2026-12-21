using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;

// Windows x64 worker. Only the Manager has the pipe handles. The first frame
// configures the installed backend. Subsequent frames are mono PCM16 at 16 kHz.
// EOF on Manager exit releases the model even if the idle timeout is disabled.
internal static class Dictation
{
    // C layout of whisper.h in the pinned whisper.cpp 1.9.1 package.
    // Keep C bool as one byte and get defaults from the same library.
    [StructLayout(LayoutKind.Sequential)]
    struct Context {
        public byte gpu, flash;
        public int device;
        public byte dtw;
        public int preset, top;
        public UIntPtr count;
        public IntPtr heads;
        public UIntPtr memory;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Parameters {
        public int strategy, threads, context, offset, duration;
        public byte translate, noContext, noTimestamps, single, special, progress, realtime, timestamps, tokenTimes;
        public float threshold, sum;
        public int maxLen;
        public byte split;
        public int maxTokens;
        public byte debug;
        public int audioCtx;
        public byte diarize;
        public IntPtr regex, prompt;
        public byte carry;
        public IntPtr tokens;
        public int tokenCount;
        public IntPtr language;
        public byte detect, blank, suppress;
        public float temperature, initial, penalty, increment, entropy, logProb, noSpeech;
        public int best, beam;
        public float patience;
        public IntPtr segmentFn, segmentData, progressFn, progressData, encoderFn, encoderData;
        public IntPtr abortFn, abortData, logitsFn, logitsData, rules;
        public UIntPtr ruleCount, startRule;
        public float grammarPenalty;
        public byte vad;
        public IntPtr vadFile;
        public float vadThreshold;
        public int minSpeech, minSilence;
        public float maxSpeech;
        public int pad;
        public float overlap;
    }
    const string Library = "whisper.dll";
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool SetDllDirectory(string directory);
    [DllImport("ggml.dll")] static extern void ggml_backend_load_all_from_path(string directory);
    [DllImport(Library)] static extern IntPtr whisper_version();
    [DllImport(Library)] static extern Context whisper_context_default_params();
    [DllImport(Library)] static extern Parameters whisper_full_default_params(int strategy);
    [DllImport(Library)] static extern IntPtr whisper_init_from_file_with_params(string file, Context config);
    [DllImport(Library)] static extern void whisper_free(IntPtr ctx);
    [DllImport(Library)] static extern int whisper_full(IntPtr ctx, Parameters parameters, float[] data, int size);
    [DllImport(Library)] static extern int whisper_full_n_segments(IntPtr ctx);
    [DllImport(Library)] static extern IntPtr whisper_full_get_segment_text(IntPtr ctx, int segment);

    private static IntPtr Utf8(string text) {
        var bytes = Encoding.UTF8.GetBytes(text + "\0");
        var result = Marshal.AllocHGlobal(bytes.Length);
        Marshal.Copy(bytes, 0, result, bytes.Length);
        return result;
    }

    private static byte[] Read(BinaryReader input, int max) {
        int length = input.ReadInt32();
        if (length <= 0 || length > max) throw new InvalidDataException();
        var bytes = input.ReadBytes(length);
        if (bytes.Length != length) throw new EndOfStreamException();
        return bytes;
    }

    private static string Recognize(IntPtr ctx, Parameters options, byte[] pcm) {
        if (pcm.Length % 2 != 0) throw new InvalidDataException();
        var audio = new float[pcm.Length / 2];
        for (int i = 0; i < audio.Length; i++) audio[i] = BitConverter.ToInt16(pcm, 2 * i) / 32768f;
        if (whisper_full(ctx, options, audio, audio.Length) != 0) throw new InvalidDataException();
        var text = new StringBuilder();
        int count = whisper_full_n_segments(ctx);
        for (int i = 0; i < count; i++) {
            var pointer = whisper_full_get_segment_text(ctx, i);
            int n = 0;
            while (n < 16384 && Marshal.ReadByte(pointer, n) != 0) n++;
            var bytes = new byte[n];
            Marshal.Copy(pointer, bytes, 0, n);
            text.Append(Encoding.UTF8.GetString(bytes));
        }
        return text.ToString().Trim();
    }

    public static int Run() {
        try {
            var input = new BinaryReader(Console.OpenStandardInput());
            var output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };
            var json = new JavaScriptSerializer();
            dynamic config = json.DeserializeObject(Encoding.UTF8.GetString(Read(input, 32768)));
            string directory = Path.GetDirectoryName((string)config["executable"]);
            if (!SetDllDirectory(directory) || Marshal.PtrToStringAnsi(whisper_version()) != "1.9.1") return 2;
            // Only use plugins adjacent to the installed CLI. Relative ASCII
            // paths avoid the system code page for non-ASCII installation roots.
            Directory.SetCurrentDirectory(directory);
            ggml_backend_load_all_from_path(".");
            var context = whisper_context_default_params();
            context.gpu = (string)config["device"] == "cpu" ? (byte)0 : (byte)1;
            string model = (string)config["model"];
            Directory.SetCurrentDirectory(Path.GetDirectoryName(model));
            var ctx = whisper_init_from_file_with_params(Path.GetFileName(model), context);
            if (ctx == IntPtr.Zero) return 3;
            var options = whisper_full_default_params(1);
            options.threads = (int)config["threads"];
            options.noContext = options.suppress = options.vad = 1;
            options.progress = options.realtime = options.timestamps = 0;
            options.language = Utf8((string)config["language"]);
            options.prompt = Utf8((string)config["glossary"]);
            string vad = (string)config["vadModel"];
            Directory.SetCurrentDirectory(Path.GetDirectoryName(vad));
            options.vadFile = Utf8(Path.GetFileName(vad));
            try {
                output.WriteLine("{}");
                while (true) {
                    string text = Recognize(ctx, options, Read(input, 32000 * 15));
                    output.WriteLine(json.Serialize(new { text }));
                }
            } finally {
                Marshal.FreeHGlobal(options.vadFile);
                Marshal.FreeHGlobal(options.prompt);
                Marshal.FreeHGlobal(options.language);
                whisper_free(ctx);
            }
        } catch (EndOfStreamException) { return 0; }
        catch { return 1; }
    }
}

// MALO Commute for Windows: starts the bundled Node.js server and shows the map in its own window (WebView2).
// Built by scripts/build-win.js with the C# 5 compiler that ships with .NET Framework 4.x (no C# 6+ syntax here).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: AssemblyTitle("Де жити: доїзд до MALO CLINIC")]
[assembly: AssemblyProduct("MALO Commute")]
[assembly: AssemblyDescription("Мапа доїзду до MALO CLINIC Prague громадським транспортом PID")]
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyFileVersion("1.0.0.0")]

static class Program
{
    public const string Title = "Де жити: доїзд до MALO CLINIC";

    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int cmd);

    [STAThread]
    static void Main(string[] args)
    {
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); }  // per-monitor v2: sharp text on scaled displays
        catch (EntryPointNotFoundException) { SetProcessDPIAware(); }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        string baseDir = AppDomain.CurrentDomain.BaseDirectory;
        bool first;
        using (new Mutex(true, "MaloCommute-" + baseDir.ToLowerInvariant().GetHashCode().ToString("x8"), out first))
        {
            if (!first) { ActivateRunning(); return; }
            try { Application.Run(new MainForm(baseDir, Array.IndexOf(args, "--debug") >= 0)); }
            catch (Exception ex) { MessageBox.Show(ex.ToString(), Title, MessageBoxButtons.OK, MessageBoxIcon.Error); }
        }
    }

    // A second launch from the same folder brings the open window to the front instead of starting another server.
    static void ActivateRunning()
    {
        Process me = Process.GetCurrentProcess();
        foreach (Process p in Process.GetProcessesByName(me.ProcessName))
        {
            if (p.Id == me.Id || p.MainWindowHandle == IntPtr.Zero) continue;
            ShowWindow(p.MainWindowHandle, 9);
            SetForegroundWindow(p.MainWindowHandle);
            return;
        }
    }
}

sealed class MainForm : Form
{
    const int PreferredPort = 47318;
    readonly string baseDir, dataDir;
    readonly bool debug;
    readonly WebView2 web = new WebView2();
    readonly object logLock = new object();
    readonly Queue<string> tail = new Queue<string>();
    StreamWriter log;
    Process server;
    string url;
    volatile bool ready, closing;

    public MainForm(string baseDir, bool debug)
    {
        this.baseDir = baseDir;
        this.debug = debug;
        dataDir = DataDir(baseDir);
        Text = Program.Title;
        Icon = AppIcon();
        Rectangle area = Screen.PrimaryScreen.WorkingArea;
        Size = new Size(area.Width * 4 / 5, area.Height * 17 / 20);
        StartPosition = FormStartPosition.CenterScreen;
        // On small or strongly scaled screens 80% of the width would drop the page into its phone layout (≤ 900 CSS px).
        float scale;
        using (Graphics g = Graphics.FromHwnd(IntPtr.Zero)) scale = g.DpiX / 96f;
        if (area.Width / scale < 1600) WindowState = FormWindowState.Maximized;
        MinimumSize = new Size(640, 480);
        BackColor = Color.White;
        web.Dock = DockStyle.Fill;
        web.CreationProperties = new CoreWebView2CreationProperties { UserDataFolder = Path.Combine(dataDir, "webview") };
        Controls.Add(web);
        Load += OnLoad;
        FormClosing += delegate { StopServer(); };
    }

    // The embedded .ico holds every size, so the title bar and taskbar stay sharp at any display scaling
    // (ExtractAssociatedIcon gives only 32 × 32, which Windows blurs when it upscales it).
    static Icon AppIcon()
    {
        try
        {
            using (Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream("MaloCommute.ico"))
                if (s != null) return new Icon(s);
        }
        catch (Exception) { }
        return Icon.ExtractAssociatedIcon(Application.ExecutablePath);
    }

    // Portable by default: data lives next to the program; a read-only folder (e.g. Program Files) falls back to %LOCALAPPDATA%.
    static string DataDir(string baseDir)
    {
        string env = Environment.GetEnvironmentVariable("MALO_DATA_DIR");
        if (!string.IsNullOrEmpty(env)) return Path.GetFullPath(env);
        string local = Path.Combine(baseDir, "data");
        try
        {
            Directory.CreateDirectory(local);
            string probe = Path.Combine(local, ".write-test");
            File.WriteAllText(probe, "");
            File.Delete(probe);
            return local;
        }
        catch (Exception)
        {
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "MaloCommute", "data");
        }
    }

    async void OnLoad(object sender, EventArgs e)
    {
        try
        {
            Directory.CreateDirectory(dataDir);
            string logPath = Path.Combine(dataDir, "app.log");
            if (File.Exists(logPath) && new FileInfo(logPath).Length > 1000000)
            {
                File.Delete(logPath + ".1");
                File.Move(logPath, logPath + ".1");
            }
            log = new StreamWriter(logPath, true, new UTF8Encoding(false));
            log.AutoFlush = true;
        }
        catch (Exception ex) { Fail("Не вдалося відкрити папку даних\n" + dataDir + "\n\n" + ex.Message); return; }
        Log("=== " + DateTime.Now.ToString("s") + " start; data: " + dataDir);

        bool webOk = true;
        try
        {
            await web.EnsureCoreWebView2Async(null);
            CoreWebView2 core = web.CoreWebView2;
            core.Settings.AreDevToolsEnabled = debug;
            core.Settings.IsStatusBarEnabled = false;
            core.NewWindowRequested += (s, a) => { a.Handled = true; OpenExternal(a.Uri); };
            core.NavigationStarting += (s, a) =>
            {
                if (url == null || a.Uri.StartsWith(url, StringComparison.OrdinalIgnoreCase)
                    || a.Uri.StartsWith("data:", StringComparison.Ordinal) || a.Uri == "about:blank") return;
                a.Cancel = true;
                OpenExternal(a.Uri);
            };
            core.DocumentTitleChanged += (s, a) => { if (ready && !string.IsNullOrEmpty(core.DocumentTitle)) Text = core.DocumentTitle; };
            core.NavigateToString(Page("Запускаю програму…"));
        }
        catch (Exception ex)
        {
            webOk = false;
            Log("WebView2 unavailable: " + ex.Message);
        }

        try { url = await Task.Run(() => StartServer()); }
        catch (Exception ex) { Fail(ex.Message); return; }
        ready = true;
        if (webOk) web.CoreWebView2.Navigate(url);
        else ShowBrowserFallback();
    }

    string StartServer()
    {
        string node = Path.Combine(baseDir, "runtime", "node.exe");
        string app = Path.Combine(baseDir, "app");
        string script = Path.Combine(app, "scripts", "start.js");
        if (!File.Exists(node) || !File.Exists(script))
            throw new Exception("Не знайдено " + (File.Exists(node) ? script : node)
                + ".\nРозпакуйте архів програми повністю й запускайте MaloCommute.exe з тієї ж папки.");
        int port = FreePort(PreferredPort);
        var psi = new ProcessStartInfo(node, "\"" + script + "\" --host 127.0.0.1 --port " + port);
        psi.WorkingDirectory = app;
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
        psi.RedirectStandardOutput = true;
        psi.RedirectStandardError = true;
        psi.StandardOutputEncoding = Encoding.UTF8;
        psi.StandardErrorEncoding = Encoding.UTF8;
        psi.EnvironmentVariables["MALO_DATA_DIR"] = dataDir;
        psi.EnvironmentVariables.Remove("NODE_OPTIONS");
        psi.EnvironmentVariables.Remove("PORT");
        psi.EnvironmentVariables.Remove("HOST");
        server = new Process();
        server.StartInfo = psi;
        server.EnableRaisingEvents = true;
        server.OutputDataReceived += (s, a) => { if (a.Data != null) Log(a.Data); };
        server.ErrorDataReceived += (s, a) => { if (a.Data != null) Log(a.Data); };
        server.Exited += (s, a) => OnServerExited();
        server.Start();
        Job.Add(server);
        server.BeginOutputReadLine();
        server.BeginErrorReadLine();
        string address = "http://127.0.0.1:" + port + "/";
        Stopwatch clock = Stopwatch.StartNew();
        while (clock.Elapsed.TotalSeconds < 90)
        {
            if (server.HasExited) throw new Exception("Сервер програми не запустився (код " + server.ExitCode + ").\n\n" + Tail());
            if (Ping(address + "api/status")) return address;
            Thread.Sleep(250);
        }
        throw new Exception("Сервер програми не відповідає.\n\n" + Tail());
    }

    void OnServerExited()
    {
        if (!ready || closing) return;
        int code = -1;
        try { code = server.ExitCode; } catch (Exception) { }
        string message = "Сервер програми несподівано зупинився (код " + code + ").\n\n" + Tail();
        try { BeginInvoke(new Action(() => Fail(message))); } catch (InvalidOperationException) { }
    }

    void StopServer()
    {
        closing = true;
        try { if (server != null && !server.HasExited) server.Kill(); } catch (Exception) { }
        Log("=== stop");
    }

    void Fail(string message)
    {
        Log("ERROR: " + message);
        if (closing) return;
        MessageBox.Show(this, message, Program.Title, MessageBoxButtons.OK, MessageBoxIcon.Error);
        BeginInvoke(new Action(Close));
    }

    // Without the WebView2 runtime the map opens in the default browser; this small window keeps the server running.
    void ShowBrowserFallback()
    {
        Controls.Remove(web);
        web.Dispose();
        float k;
        using (Graphics g = CreateGraphics()) k = g.DpiX / 96f;
        var text = new Label();
        text.Text = "Карта відкрилася у вашому браузері, бо в системі немає Microsoft Edge WebView2 Runtime "
            + "(встановіть його, щоб карта відкривалася в цьому вікні).\n\nНе закривайте це вікно, поки користуєтеся картою: "
            + "коли ви його закриєте, програма зупиниться.";
        text.Dock = DockStyle.Fill;
        text.Padding = new Padding((int)(16 * k));
        text.Font = new Font("Segoe UI", 10f);
        var open = new Button();
        open.Text = "Відкрити карту";
        open.AutoSize = true;
        open.Click += delegate { OpenExternal(url); };
        var bar = new FlowLayoutPanel();
        bar.Dock = DockStyle.Bottom;
        bar.AutoSize = true;
        bar.Padding = new Padding((int)(12 * k));
        bar.Controls.Add(open);
        Controls.Add(text);
        Controls.Add(bar);
        MinimumSize = Size.Empty;
        Size = new Size((int)(560 * k), (int)(260 * k));
        CenterToScreen();
        OpenExternal(url);
    }

    void Log(string line)
    {
        lock (logLock)
        {
            tail.Enqueue(line);
            while (tail.Count > 15) tail.Dequeue();
            try { if (log != null) log.WriteLine(line); } catch (Exception) { }
        }
    }

    string Tail()
    {
        lock (logLock) return string.Join("\n", tail.ToArray());
    }

    static int FreePort(int preferred)
    {
        try
        {
            var probe = new TcpListener(IPAddress.Loopback, preferred);
            probe.Start();
            probe.Stop();
            return preferred;
        }
        catch (SocketException) { }
        var any = new TcpListener(IPAddress.Loopback, 0);
        any.Start();
        int port = ((IPEndPoint)any.LocalEndpoint).Port;
        any.Stop();
        return port;
    }

    static bool Ping(string address)
    {
        try
        {
            var req = (HttpWebRequest)WebRequest.Create(address);
            req.Timeout = 3000;
            req.Proxy = null;
            using (var resp = (HttpWebResponse)req.GetResponse()) return resp.StatusCode == HttpStatusCode.OK;
        }
        catch (Exception) { return false; }
    }

    // Links to IDOS, OpenStreetMap and data sources open in the user's browser; only web links are allowed.
    static void OpenExternal(string target)
    {
        Uri uri;
        if (!Uri.TryCreate(target, UriKind.Absolute, out uri) || (uri.Scheme != "http" && uri.Scheme != "https")) return;
        try { Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true }); } catch (Exception) { }
    }

    static string Page(string text)
    {
        return "<!doctype html><html lang=uk><meta charset=utf-8><title>" + Program.Title + "</title>"
            + "<body style=\"margin:0;height:100vh;display:grid;place-items:center;background:#fff;color:#465163;"
            + "font:15px 'Segoe UI',system-ui,sans-serif\"><p>" + text + "</p></body></html>";
    }
}

// Every process in the job (the server and its update child) ends together with this program, even after a crash.
static class Job
{
#pragma warning disable 0649
    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits
    {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits
    {
        public BasicLimits Basic;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }
#pragma warning restore 0649

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimits info, int length);
    [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    static IntPtr handle;

    public static void Add(Process p)
    {
        try
        {
            if (handle == IntPtr.Zero)
            {
                handle = CreateJobObject(IntPtr.Zero, null);
                var info = new ExtendedLimits();
                info.Basic.LimitFlags = 0x2000;  // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
                SetInformationJobObject(handle, 9, ref info, Marshal.SizeOf(typeof(ExtendedLimits)));
            }
            AssignProcessToJobObject(handle, p.Handle);
        }
        catch (Exception) { }
    }
}

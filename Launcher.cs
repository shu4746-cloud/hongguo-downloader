using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Management;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

[assembly: AssemblyTitle("红果下载器")]
[assembly: AssemblyDescription("红果短剧下载器 · 单文件免安装版")]
[assembly: AssemblyProduct("红果下载器")]
[assembly: AssemblyCompany("")]
[assembly: AssemblyVersion("2.0.1.0")]
[assembly: AssemblyFileVersion("2.0.1.0")]

internal static class Launcher
{
    private const string AppId = "HongguoDownloader.Desktop";
    private static string dataDir;
    private static string reportPath;
    private static string readyFile;
    private static Icon appIcon;
    private static Form splash;
    private static Label splashStatus;
    private static Process node;
    private static Process browser;
    private static IntPtr job = IntPtr.Zero;
    private static readonly object logLock = new object();
    private static bool selfTest;

    [STAThread]
    private static int Main(string[] args)
    {
        selfTest = Array.IndexOf(args, "--self-test") >= 0;
        string root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "HongguoDownloader");
        for (int i = 0; i + 1 < args.Length; i++)
            if (args[i] == "--data-dir") root = Path.GetFullPath(args[++i]);
        dataDir = Path.Combine(root, "data");
        Directory.CreateDirectory(dataDir);
        reportPath = Path.Combine(dataDir, "self-test-report.json");
        string key = HashText(root.ToLowerInvariant()).Substring(0, 16);
        bool ownsMutex;
        using (Mutex mutex = new Mutex(true, "Local\\HongguoDownloader-" + key, out ownsMutex))
        using (EventWaitHandle activate = new EventWaitHandle(false, EventResetMode.AutoReset, "Local\\HongguoDownloader-Activate-" + key))
        {
            if (!ownsMutex) { activate.Set(); return 0; }
            try
            {
                SetCurrentProcessExplicitAppUserModelID(AppId);
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                using (Stream iconStream = Assembly.GetExecutingAssembly().GetManifestResourceStream("app.ico"))
                    appIcon = new Icon(iconStream);
                if (!selfTest) ShowSplash();
                Log("Starting " + BuildInfo.Version + " from " + Application.ExecutablePath);
                string appDir = ExtractPayload(root);
                CreateProcessJob();
                int port = StartBackend(appDir);
                string address = "http://127.0.0.1:" + port + "/";
                string health = Fetch(address + "api/health");
                if (health.IndexOf("hongguo", StringComparison.OrdinalIgnoreCase) < 0)
                    throw new InvalidOperationException("本地服务返回了无法识别的响应。");
                string page = Fetch(address);
                if (page.IndexOf("<html", StringComparison.OrdinalIgnoreCase) < 0)
                    throw new InvalidOperationException("界面资源加载失败。");
                if (selfTest)
                {
                    var report = new Dictionary<string, object>();
                    report["ok"] = true;
                    report["version"] = BuildInfo.Version;
                    report["payloadHash"] = BuildInfo.PayloadHash;
                    report["appDir"] = appDir;
                    report["dataDir"] = dataDir;
                    report["port"] = port;
                    report["health"] = new JavaScriptSerializer().DeserializeObject(health);
                    report["pageLoaded"] = true;
                    report["browser"] = FindBrowser();
                    File.WriteAllText(reportPath, new JavaScriptSerializer().Serialize(report), new UTF8Encoding(false));
                    Log("Self-test passed.");
                    return 0;
                }
                SetStatus("正在打开界面…");
                string browserPath = FindBrowser();
                if (browserPath == null)
                    throw new InvalidOperationException("未找到 Microsoft Edge 或 Google Chrome。请使用带有 Edge 的 Windows 10/11，或安装这两个浏览器之一。");
                string profile = Path.Combine(root, "browser-profile");
                var start = new ProcessStartInfo(browserPath);
                start.Arguments = "--app=" + Quote(address) + " --user-data-dir=" + Quote(profile) +
                    " --no-first-run --no-default-browser-check --disable-background-mode --disable-session-crashed-bubble";
                start.UseShellExecute = false;
                start.WorkingDirectory = root;
                browser = Process.Start(start);
                AttachToJob(browser);
                Log("Browser PID=" + browser.Id);
                Process actualBrowser;
                IntPtr window = WaitForWindow(browser, profile, 45000, out actualBrowser);
                if (window == IntPtr.Zero) throw new InvalidOperationException("浏览器窗口未能打开，请重试。详细信息已记录在启动日志中。");
                if (actualBrowser != null && actualBrowser.Id != browser.Id)
                {
                    browser.Dispose(); browser = actualBrowser;
                    Log("Browser handed off to PID=" + browser.Id);
                }
                ApplyWindowIdentity(window);
                CloseSplash();
                ShowWindow(window, 9);
                SetForegroundWindow(window);
                while (IsWindow(window))
                {
                    if (activate.WaitOne(500))
                    {
                        ShowWindow(window, 9);
                        SetForegroundWindow(window);
                    }
                    ApplyWindowIdentity(window);
                    if (node.HasExited) throw new InvalidOperationException("本地服务意外退出，请重新打开应用。日志位置：" + Path.Combine(dataDir, "launcher.log"));
                }
                Log("Window closed.");
                return 0;
            }
            catch (Exception ex)
            {
                Log(ex.ToString());
                CloseSplash();
                if (selfTest)
                {
                    var report = new Dictionary<string, object>();
                    report["ok"] = false; report["error"] = ex.ToString();
                    File.WriteAllText(reportPath, new JavaScriptSerializer().Serialize(report), new UTF8Encoding(false));
                }
                else MessageBox.Show(ex.Message, "红果下载器", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
            finally
            {
                CloseSplash();
                if (job != IntPtr.Zero) { CloseHandle(job); job = IntPtr.Zero; }
                StopOwnProcess(node);
                StopOwnProcess(browser);
                if (readyFile != null) try { File.Delete(readyFile); } catch { }
                if (appIcon != null) appIcon.Dispose();
                mutex.ReleaseMutex();
            }
        }
    }

    private static string ExtractPayload(string root)
    {
        string appDir = Path.Combine(root, "app-" + BuildInfo.PayloadHash.Substring(0, 12));
        string marker = Path.Combine(appDir, ".complete");
        if (File.Exists(marker) && File.ReadAllText(marker).Trim() == BuildInfo.PayloadHash && CacheIsComplete(appDir))
            return appDir;
        SetStatus("首次启动，正在准备运行文件…");
        string staging = Path.Combine(root, ".extract-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(staging);
        try
        {
            using (Stream payload = Assembly.GetExecutingAssembly().GetManifestResourceStream("payload.zip"))
            using (var zip = new ZipArchive(payload, ZipArchiveMode.Read))
            {
                foreach (ZipArchiveEntry entry in zip.Entries)
                {
                    string dest = Path.GetFullPath(Path.Combine(staging, entry.FullName.Replace('/', Path.DirectorySeparatorChar)));
                    if (!dest.StartsWith(staging + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
                        throw new InvalidDataException("无效的内嵌资源路径。");
                    if (entry.FullName.EndsWith("/")) { Directory.CreateDirectory(dest); continue; }
                    Directory.CreateDirectory(Path.GetDirectoryName(dest));
                    using (Stream input = entry.Open())
                    using (FileStream output = File.Create(dest)) input.CopyTo(output);
                }
            }
            File.WriteAllText(Path.Combine(staging, ".complete"), BuildInfo.PayloadHash);
            if (Directory.Exists(appDir))
            {
                // Retain an incomplete cache for diagnosis instead of deleting user files.
                Directory.Move(appDir, appDir + ".incomplete-" + DateTime.UtcNow.Ticks);
            }
            Directory.Move(staging, appDir);
            Log("Extracted resources to " + appDir);
            return appDir;
        }
        catch
        {
            Log("Incomplete extraction retained at " + staging);
            throw;
        }
    }

    private static bool CacheIsComplete(string appDir)
    {
        try
        {
            using (Stream payload = Assembly.GetExecutingAssembly().GetManifestResourceStream("payload.zip"))
            using (var zip = new ZipArchive(payload, ZipArchiveMode.Read))
            {
                foreach (ZipArchiveEntry entry in zip.Entries)
                {
                    string dest = Path.GetFullPath(Path.Combine(appDir, entry.FullName.Replace('/', Path.DirectorySeparatorChar)));
                    if (!dest.StartsWith(appDir + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) return false;
                    if (entry.FullName.EndsWith("/")) { if (!Directory.Exists(dest)) return false; continue; }
                    var file = new FileInfo(dest);
                    if (!file.Exists || file.Length != entry.Length) return false;
                }
                return true;
            }
        }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }

    private static int StartBackend(string appDir)
    {
        SetStatus("正在启动本地服务…");
        readyFile = Path.Combine(dataDir, "ready-" + Process.GetCurrentProcess().Id + ".json");
        if (File.Exists(readyFile)) File.Delete(readyFile);
        var start = new ProcessStartInfo(Path.Combine(appDir, "node.exe"), Quote(Path.Combine(appDir, "gui.mjs")));
        start.UseShellExecute = false;
        start.CreateNoWindow = true;
        start.WindowStyle = ProcessWindowStyle.Hidden;
        start.RedirectStandardOutput = true;
        start.RedirectStandardError = true;
        start.StandardOutputEncoding = Encoding.UTF8;
        start.StandardErrorEncoding = Encoding.UTF8;
        start.WorkingDirectory = dataDir;
        start.EnvironmentVariables["HG_DATA_DIR"] = dataDir;
        start.EnvironmentVariables["HG_DEFAULT_SAVE_DIR"] = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.MyVideos), "红果下载器");
        start.EnvironmentVariables["HG_READY_FILE"] = readyFile;
        start.EnvironmentVariables["HG_PARENT_PID"] = Process.GetCurrentProcess().Id.ToString();
        start.EnvironmentVariables["PORT"] = "0";
        node = new Process(); node.StartInfo = start;
        node.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e) { if (e.Data != null) Log("node: " + e.Data); };
        node.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e) { if (e.Data != null) Log("node stderr: " + e.Data); };
        node.Start(); AttachToJob(node);
        node.BeginOutputReadLine(); node.BeginErrorReadLine();
        Log("Node PID=" + node.Id);
        Stopwatch watch = Stopwatch.StartNew();
        while (watch.ElapsedMilliseconds < 30000)
        {
            if (node.HasExited) throw new InvalidOperationException("本地服务启动失败。请查看 " + Path.Combine(dataDir, "launcher.log"));
            if (File.Exists(readyFile))
            {
                try
                {
                    var info = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(File.ReadAllText(readyFile));
                    int port = Convert.ToInt32(info["port"]);
                    if (port > 0 && port < 65536) return port;
                }
                catch (IOException) { }
                catch (ArgumentException) { }
            }
            Application.DoEvents(); Thread.Sleep(100);
        }
        throw new TimeoutException("本地服务启动超时，请重新打开应用。");
    }

    private static string Fetch(string address)
    {
        var request = (HttpWebRequest)WebRequest.Create(address);
        request.Proxy = null; request.Timeout = 5000; request.ReadWriteTimeout = 5000;
        using (WebResponse response = request.GetResponse())
        using (var reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8)) return reader.ReadToEnd();
    }

    private static string FindBrowser()
    {
        string[] roots = { Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData) };
        string[] relative = { "Microsoft\\Edge\\Application\\msedge.exe", "Google\\Chrome\\Application\\chrome.exe" };
        foreach (string name in relative) foreach (string folder in roots)
        {
            string candidate = Path.Combine(folder, name);
            if (File.Exists(candidate)) return candidate;
        }
        return null;
    }

    private static IntPtr WaitForWindow(Process process, string profile, int timeout, out Process actualBrowser)
    {
        actualBrowser = null;
        Stopwatch watch = Stopwatch.StartNew();
        long nextProfileScan = 0;
        while (watch.ElapsedMilliseconds < timeout)
        {
            HashSet<int> ownedPids = JobProcessIds();
            ownedPids.Add(process.Id);
            if (watch.ElapsedMilliseconds >= nextProfileScan)
            {
                // Edge can relaunch its browser process during first-run profile setup.
                // Match the exact private profile before adopting that new process.
                AdoptProfileProcesses(profile, ownedPids);
                nextProfileScan = watch.ElapsedMilliseconds + 1000;
            }
            IntPtr found = IntPtr.Zero;
            uint foundPid = 0;
            EnumWindows(delegate(IntPtr window, IntPtr parameter)
            {
                uint pid; GetWindowThreadProcessId(window, out pid);
                if (ownedPids.Contains((int)pid) && IsWindowVisible(window) && GetWindow(window, 4) == IntPtr.Zero)
                {
                    var className = new StringBuilder(256); GetClassName(window, className, className.Capacity);
                    if (className.ToString().StartsWith("Chrome_WidgetWin", StringComparison.Ordinal)) { found = window; foundPid = pid; return false; }
                }
                return true;
            }, IntPtr.Zero);
            if (found != IntPtr.Zero)
            {
                try { actualBrowser = Process.GetProcessById((int)foundPid); }
                catch (ArgumentException) { continue; }
                return found;
            }
            Application.DoEvents(); Thread.Sleep(100);
        }
        return IntPtr.Zero;
    }

    private static HashSet<int> JobProcessIds()
    {
        var ids = new HashSet<int>();
        int capacity = 256;
        IntPtr buffer = Marshal.AllocHGlobal(8 + capacity * IntPtr.Size);
        try
        {
            uint length;
            if (QueryInformationJobObject(job, 3, buffer, (uint)(8 + capacity * IntPtr.Size), out length))
            {
                int count = Math.Min(capacity, Marshal.ReadInt32(buffer, 4));
                for (int i = 0; i < count; i++) ids.Add(Marshal.ReadIntPtr(buffer, 8 + i * IntPtr.Size).ToInt32());
            }
        }
        finally { Marshal.FreeHGlobal(buffer); }
        return ids;
    }

    private static void AdoptProfileProcesses(string profile, HashSet<int> ownedPids)
    {
        try
        {
            var candidates = new List<BrowserProcess>();
            using (var search = new ManagementObjectSearcher("SELECT ProcessId, ParentProcessId, CommandLine FROM Win32_Process WHERE Name='msedge.exe' OR Name='chrome.exe'"))
            using (ManagementObjectCollection results = search.Get())
            {
                foreach (ManagementObject item in results)
                {
                    candidates.Add(new BrowserProcess { Id = Convert.ToInt32(item["ProcessId"]), ParentId = Convert.ToInt32(item["ParentProcessId"]), MatchesProfile = HasProfileArgument(item["CommandLine"] as string, profile) });
                    item.Dispose();
                }
            }
            bool changed;
            do
            {
                changed = false;
                foreach (BrowserProcess candidate in candidates)
                {
                    if (ownedPids.Contains(candidate.Id)) continue;
                    if (!candidate.MatchesProfile && !ownedPids.Contains(candidate.ParentId)) continue;
                    try
                    {
                        using (Process child = Process.GetProcessById(candidate.Id))
                        {
                            bool isMember;
                            if ((IsProcessInJob(child.Handle, job, out isMember) && isMember) || AssignProcessToJobObject(job, child.Handle))
                            {
                                ownedPids.Add(candidate.Id); changed = true;
                                Log("Adopted private-profile browser PID=" + candidate.Id);
                            }
                        }
                    }
                    catch (ArgumentException) { }
                    catch (System.ComponentModel.Win32Exception) { }
                }
            } while (changed);
        }
        catch (ManagementException ex) { Log("Browser profile scan: " + ex.Message); }
    }

    private static bool HasProfileArgument(string commandLine, string profile)
    {
        if (String.IsNullOrEmpty(commandLine)) return false;
        int count; IntPtr args = CommandLineToArgvW(commandLine, out count);
        if (args == IntPtr.Zero) return false;
        try
        {
            for (int i = 0; i < count; i++)
            {
                string argument = Marshal.PtrToStringUni(Marshal.ReadIntPtr(args, i * IntPtr.Size));
                string value = null;
                if (argument.StartsWith("--user-data-dir=", StringComparison.Ordinal)) value = argument.Substring(16);
                else if (argument == "--user-data-dir" && i + 1 < count) value = Marshal.PtrToStringUni(Marshal.ReadIntPtr(args, ++i * IntPtr.Size));
                if (value != null && String.Equals(Path.GetFullPath(value).TrimEnd('\\'), Path.GetFullPath(profile).TrimEnd('\\'), StringComparison.OrdinalIgnoreCase)) return true;
            }
            return false;
        }
        finally { LocalFree(args); }
    }

    private sealed class BrowserProcess { public int Id; public int ParentId; public bool MatchesProfile; }

    private static void ApplyWindowIdentity(IntPtr window)
    {
        if (!IsWindow(window)) return;
        IntPtr ignored;
        SendMessageTimeout(window, 0x0080, new IntPtr(0), appIcon.Handle, 2, 200, out ignored);
        SendMessageTimeout(window, 0x0080, new IntPtr(1), appIcon.Handle, 2, 200, out ignored);
        SetWindowText(window, "红果下载器");
        try
        {
            IPropertyStore properties;
            Guid iid = typeof(IPropertyStore).GUID;
            if (SHGetPropertyStoreForWindow(window, ref iid, out properties) == 0)
            {
                SetProperty(properties, 5, AppId);
                SetProperty(properties, 2, Quote(Application.ExecutablePath));
                SetProperty(properties, 3, Application.ExecutablePath + ",0");
                properties.Commit(); Marshal.ReleaseComObject(properties);
            }
        }
        catch { }
    }

    private static void SetProperty(IPropertyStore store, uint id, string text)
    {
        var key = new PropertyKey { formatId = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), propertyId = id };
        var value = new PropVariant { type = 31, pointer = Marshal.StringToCoTaskMemUni(text) };
        try { store.SetValue(ref key, ref value); } finally { Marshal.FreeCoTaskMem(value.pointer); }
    }

    private static void CreateProcessJob()
    {
        job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new System.ComponentModel.Win32Exception();
        var info = new JobObjectExtendedLimitInformation();
        info.BasicLimitInformation.LimitFlags = 0x2000;
        int length = Marshal.SizeOf(typeof(JobObjectExtendedLimitInformation));
        IntPtr buffer = Marshal.AllocHGlobal(length);
        try
        {
            Marshal.StructureToPtr(info, buffer, false);
            if (!SetInformationJobObject(job, 9, buffer, (uint)length)) throw new System.ComponentModel.Win32Exception();
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    private static void AttachToJob(Process process)
    {
        if (!AssignProcessToJobObject(job, process.Handle))
        {
            int error = Marshal.GetLastWin32Error();
            StopOwnProcess(process);
            throw new System.ComponentModel.Win32Exception(error, "无法建立应用进程管理，请重试。");
        }
    }

    private static void StopOwnProcess(Process process)
    {
        if (process == null) return;
        try { if (!process.HasExited) { process.Kill(); process.WaitForExit(3000); } } catch { }
        process.Dispose();
    }

    private static void ShowSplash()
    {
        splash = new Form(); splash.Text = "红果下载器"; splash.Icon = appIcon;
        splash.ClientSize = new Size(380, 126); splash.StartPosition = FormStartPosition.CenterScreen;
        splash.FormBorderStyle = FormBorderStyle.FixedSingle; splash.ControlBox = false;
        splash.BackColor = Color.FromArgb(24, 26, 32); splash.ForeColor = Color.White;
        var picture = new PictureBox { Location = new Point(25, 27), Size = new Size(64, 64), Image = appIcon.ToBitmap(), SizeMode = PictureBoxSizeMode.Zoom };
        var title = new Label { Text = "红果下载器", Location = new Point(108, 27), AutoSize = true, Font = new Font("Microsoft YaHei UI", 17, FontStyle.Bold) };
        splashStatus = new Label { Text = "正在启动…", Location = new Point(110, 70), AutoSize = true, ForeColor = Color.FromArgb(186, 191, 203), Font = new Font("Microsoft YaHei UI", 9) };
        splash.Controls.Add(picture); splash.Controls.Add(title); splash.Controls.Add(splashStatus);
        splash.Show(); Application.DoEvents();
    }

    private static void SetStatus(string status) { if (splashStatus != null) { splashStatus.Text = status; Application.DoEvents(); } }
    private static void CloseSplash() { if (splash != null) { splash.Close(); splash.Dispose(); splash = null; splashStatus = null; } }
    private static void Log(string message)
    {
        lock (logLock)
        {
            try
            {
                string file = Path.Combine(dataDir, "launcher.log");
                if (File.Exists(file) && new FileInfo(file).Length > 1024 * 1024) File.Move(file, file + "." + DateTime.UtcNow.Ticks);
                File.AppendAllText(file, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + " " + message + Environment.NewLine, new UTF8Encoding(false));
            }
            catch { }
        }
    }
    private static string HashText(string text) { using (var sha = SHA256.Create()) return BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(text))).Replace("-", "").ToLowerInvariant(); }
    private static string Quote(string argument) { return "\"" + argument.Replace("\"", "\\\"") + "\""; }

    [StructLayout(LayoutKind.Sequential)] private struct PropertyKey { public Guid formatId; public uint propertyId; }
    [StructLayout(LayoutKind.Explicit)] private struct PropVariant { [FieldOffset(0)] public ushort type; [FieldOffset(8)] public IntPtr pointer; [FieldOffset(16)] public int padding; }
    [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IPropertyStore
    {
        [PreserveSig] int GetCount(out uint count);
        [PreserveSig] int GetAt(uint index, out PropertyKey key);
        [PreserveSig] int GetValue(ref PropertyKey key, out PropVariant value);
        [PreserveSig] int SetValue(ref PropertyKey key, ref PropVariant value);
        [PreserveSig] int Commit();
    }
    [StructLayout(LayoutKind.Sequential)] private struct JobObjectBasicLimitInformation { public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass, SchedulingClass; }
    [StructLayout(LayoutKind.Sequential)] private struct IoCounters { public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount; }
    [StructLayout(LayoutKind.Sequential)] private struct JobObjectExtendedLimitInformation { public JobObjectBasicLimitInformation BasicLimitInformation; public IoCounters IoInfo; public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed; }
    private delegate bool EnumWindowsProc(IntPtr window, IntPtr parameter);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool SetInformationJobObject(IntPtr job, int informationClass, IntPtr information, uint length);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool QueryInformationJobObject(IntPtr job, int informationClass, IntPtr information, uint length, out uint returnLength);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
    [DllImport("kernel32.dll")] private static extern IntPtr LocalFree(IntPtr memory);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr parameter);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr window);
    [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr window, uint command);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr window, StringBuilder name, int maximum);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern bool SetWindowText(IntPtr window, string text);
    [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr window, int command);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] private static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out IntPtr result);
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)] private static extern int SetCurrentProcessExplicitAppUserModelID(string appId);
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr CommandLineToArgvW(string commandLine, out int count);
    [DllImport("shell32.dll")] private static extern int SHGetPropertyStoreForWindow(IntPtr window, ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out IPropertyStore propertyStore);
}

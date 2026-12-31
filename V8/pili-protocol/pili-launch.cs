// pili:// 原生启动器：替代 wscript + VBS + PowerShell，减少拉起播放器的固定等待。
// 编译：build-launcher.cmd（调用系统自带 csc.exe），产物 pili-launch.exe 与本文件放在一起。
// 只依赖 .NET Framework 4.x，无需额外运行时。

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal static class Program
{
    private const string AppName = "Bili 4K Play";
    private const string MutexName = "Local\\Bili4kPlayLaunch";

    private static string _logDir;
    private static string _logFile;
    private static string _mpvLog;
    private static string _mpvConfig;
    private static Mutex _mutex;
    private static bool _lockHeld;

    [STAThread]
    private static int Main(string[] args)
    {
        _logDir = Environment.GetEnvironmentVariable("BILI4K_LOG_DIR");
        if (string.IsNullOrEmpty(_logDir))
        {
            _logDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "pili4k");
        }
        try { Directory.CreateDirectory(_logDir); } catch { }
        _logFile = Path.Combine(_logDir, "play.log");
        _mpvLog = Path.Combine(_logDir, "mpv.log");
        _mpvConfig = Path.Combine(_logDir, "mpv-path.txt");

        try
        {
            if (args.Length == 0)
            {
                ShowError("缺少 pili:// 参数。");
                return 2;
            }

            string uri = args[0];
            Log("==================== invoke ====================");
            Log("RAW URI: " + uri);

            // 安装器自检入口
            if (uri.StartsWith("pili://check", StringComparison.OrdinalIgnoreCase))
            {
                string probe = FindMpv();
                Log("CHECK: handler ok; mpv=" + (probe == null ? "<not found>" : probe));
                return 0;
            }

            Dictionary<string, string> q = ParseQuery(uri);
            string mode = Get(q, "mode", "potplayer").Trim().ToLowerInvariant();
            string title = CleanTitle(Get(q, "title", ""));
            double startSeconds = ParseStartSeconds(Get(q, "start", ""));
            Log("PARSE: mode=" + mode + " start=" + startSeconds + " keys=" + JoinKeys(q));

            if (mode == "mpv")
            {
                return RunMpv(q, title, startSeconds);
            }
            return RunProxy(q);
        }
        catch (Exception ex)
        {
            Log("FATAL: " + ex);
            ShowError("启动器异常：" + ex.Message + "\r\n日志：" + _logFile);
            return 99;
        }
    }

    // ------------------------------------------------------------------ mpv

    private static int RunMpv(Dictionary<string, string> q, string title, double startSeconds)
    {
        string endpoint = Get(q, "launch", "");
        if (endpoint.Length == 0)
        {
            // 兼容旧版后端 / 手动测试
            endpoint = Get(q, "api", "");
        }
        if (!IsHttp(endpoint))
        {
            ShowError("缺少或非法的 launch/api 参数（应以 http:// 或 https:// 开头）。");
            return 1;
        }

        string mpv = FindMpv();
        if (string.IsNullOrEmpty(mpv))
        {
            ShowError(
                "未找到 mpv，无法直连播放。\r\n\r\n" +
                "安装：winget install mpv\r\n" +
                "或设置环境变量 BILI4K_MPV 指向 mpv.exe，\r\n" +
                "也可把路径写入：" + _mpvConfig);
            return 2;
        }

        Stopwatch sw = Stopwatch.StartNew();
        string body;
        try
        {
            body = HttpGet(endpoint);
        }
        catch (Exception ex)
        {
            Log("BACKEND FAIL: " + ex.Message);
            ShowError("无法访问后端。\r\n" + ex.Message + "\r\n\r\nAPI: " + endpoint);
            return 3;
        }
        sw.Stop();
        Log("BACKEND OK: " + sw.ElapsedMilliseconds + "ms");

        Dictionary<string, object> root;
        try
        {
            JavaScriptSerializer serializer = new JavaScriptSerializer();
            root = serializer.Deserialize<Dictionary<string, object>>(body);
        }
        catch (Exception ex)
        {
            Log("BACKEND JSON FAIL: " + ex.Message);
            ShowError("后端返回的不是合法 JSON。\r\n" + ex.Message);
            return 4;
        }

        if (!ToBool(root, "ok", false))
        {
            Dictionary<string, object> err = Obj(root, "error");
            string code = err == null ? "" : Str(err, "code");
            string msg = err == null ? "后端拒绝生成直链" : Str(err, "message");
            Log("BACKEND REFUSED: code=" + code + " msg=" + msg);
            ShowError(msg + "\r\n\r\ncode=" + code + "\r\nAPI: " + endpoint);
            return 4;
        }

        Dictionary<string, object> data = Obj(root, "data");
        Dictionary<string, object> direct = data == null ? null : Obj(data, "direct");
        Dictionary<string, object> selected = data == null ? null : Obj(data, "selected");
        if (direct == null || !ToBool(direct, "ok", true))
        {
            string notice = data == null ? "" : Str(data, "notice");
            Log("BACKEND DIRECT FAIL: " + notice);
            ShowError("该档位无法直连播放。\r\n" + notice);
            return 5;
        }

        string qn = selected == null ? "" : Str(selected, "qn");
        string bvid = "";
        Dictionary<string, object> video = data == null ? null : Obj(data, "video");
        if (video != null) bvid = Str(video, "bvid");
        string sig = "mpv|" + bvid + "|" + qn;

        List<string> argList = BuildArgs(data, direct, title, startSeconds);
        string line = JoinQuoted(argList);
        if (line.Length > 30000)
        {
            Log("WARN: command line too long: " + line.Length);
            ShowError("命令行过长（" + line.Length + " 字符），超过 Windows 上限。\r\n请改用代理模式。");
            return 6;
        }
        Log("CMD(" + argList.Count + " args, " + line.Length + " chars): " + line);

        Process proc;
        if (!EnterLock())
        {
            return 0;
        }
        try
        {
            if (IsRecentMark(sig))
            {
                Log("DEDUPE: 同一目标 5 秒内已启动，忽略本次调用");
                return 0;
            }

            try
            {
                ProcessStartInfo psi = new ProcessStartInfo(mpv, line);
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                string workDir = Path.GetDirectoryName(mpv);
                if (!string.IsNullOrEmpty(workDir)) psi.WorkingDirectory = workDir;
                proc = Process.Start(psi);
            }
            catch (Exception ex)
            {
                Log("START FAIL: " + ex.Message);
                ShowError("启动 mpv 失败：" + ex.Message + "\r\n\r\nmpv: " + mpv + "\r\n命令: " + line);
                return 7;
            }

            Log("STARTED: pid=" + proc.Id + " qn=" + qn);
            SaveMark(sig);
        }
        finally
        {
            // 拉起并写入冷却标记后立即释放锁，避免退出检测阻塞用户切换下一个视频
            ExitLock();
        }

        // 启动后立即退出是最常见的失败形态；WaitForExit 只在异常早退时立刻返回
        if (proc.WaitForExit(1500))
        {
            int code = proc.ExitCode;
            string tail = "";
            try
            {
                if (File.Exists(_mpvLog))
                {
                    string[] lines = File.ReadAllLines(_mpvLog);
                    int start = Math.Max(0, lines.Length - 15);
                    tail = string.Join("\r\n", lines, start, lines.Length - start);
                }
            }
            catch { }
            Log("EXITED within 1.5s: code=" + code);
            if (code != 0)
            {
                ClearMark();
                ShowError("mpv 启动后立即退出（退出码 " + code + "）。\r\n\r\n--- mpv.log 尾部 ---\r\n" + tail);
                return 8;
            }
        }
        else
        {
            Log("mpv 运行中（1.5 秒后仍未退出）");
        }
        return 0;
    }

    private static List<string> BuildArgs(
        Dictionary<string, object> data,
        Dictionary<string, object> direct,
        string title,
        double startSeconds)
    {
        List<string> args = new List<string>();
        Dictionary<string, object> mpv = data == null ? null : Obj(data, "mpv");
        object[] preset = mpv == null ? null : Arr(mpv, "args");

        if (preset != null && preset.Length > 0)
        {
            for (int i = 0; i < preset.Length; i++)
            {
                args.Add(Convert.ToString(preset[i]));
            }
        }
        else
        {
            string referer = Str(direct, "referer");
            if (!string.IsNullOrEmpty(referer)) args.Add("--referrer=" + referer);
            args.Add("--user-agent=" + Str(direct, "user_agent"));
            args.Add("--cache=yes");
            args.Add("--demuxer-max-bytes=512MiB");
            args.Add("--audio-file-auto=no");

            string edl = mpv == null ? "" : Str(mpv, "edl");
            if (!string.IsNullOrEmpty(edl))
            {
                args.Add(edl);
            }
            else
            {
                string videoUrl = Str(direct, "video_url");
                string audioUrl = Str(direct, "audio_url");
                if (!string.IsNullOrEmpty(videoUrl)) args.Add(videoUrl);
                if (!string.IsNullOrEmpty(audioUrl)) args.Add("--audio-file=" + audioUrl);
            }
        }

        if (!HasPrefix(args, "--log-file="))
        {
            args.Insert(0, "--log-file=" + _mpvLog);
        }
        if (startSeconds > 0 && !HasPrefix(args, "--start="))
        {
            args.Insert(0, "--start=" + startSeconds.ToString("0.###", System.Globalization.CultureInfo.InvariantCulture));
        }
        if (!string.IsNullOrEmpty(title) && !HasPrefix(args, "--force-media-title="))
        {
            args.Insert(0, "--force-media-title=" + title);
        }
        return args;
    }

    // ------------------------------------------------------------- PotPlayer

    private static int RunProxy(Dictionary<string, string> q)
    {
        string target = Get(q, "url", "");
        if (!IsHttp(target))
        {
            ShowError("缺少或非法的 url 参数（应以 http:// 或 https:// 开头）。");
            return 1;
        }

        string exe;
        List<string> args = new List<string>();
        string pot = FindPotPlayer();
        if (!string.IsNullOrEmpty(pot))
        {
            exe = pot;
            args.Add(target);
        }
        else
        {
            string mpv = FindMpv();
            if (string.IsNullOrEmpty(mpv))
            {
                ShowError("未找到 PotPlayer，也未找到 mpv。\r\n\r\n播放地址：" + target);
                return 2;
            }
            exe = mpv;
            args.Add("--demuxer-lavf-o=protocol_whitelist=file,http,https,tcp,tls");
            args.Add(target);
        }

        string sig = "potplayer|" + target;
        if (!EnterLock())
        {
            return 0;
        }
        try
        {
            if (IsRecentMark(sig))
            {
                Log("DEDUPE: 同一目标 5 秒内已启动，忽略本次调用");
                return 0;
            }
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo(exe, JoinQuoted(args));
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                string workDir = Path.GetDirectoryName(exe);
                if (!string.IsNullOrEmpty(workDir)) psi.WorkingDirectory = workDir;
                Process proc = Process.Start(psi);
                Log("STARTED " + Path.GetFileName(exe) + ": pid=" + proc.Id);
                SaveMark(sig);
                return 0;
            }
            catch (Exception ex)
            {
                Log("START FAIL " + Path.GetFileName(exe) + ": " + ex.Message);
                ShowError("启动播放器失败：" + ex.Message + "\r\n" + exe);
                return 7;
            }
        }
        finally
        {
            ExitLock();
        }
    }

    // ---------------------------------------------------------------- 参数解析

    private static Dictionary<string, string> ParseQuery(string uri)
    {
        Dictionary<string, string> result =
            new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        int idx = uri.IndexOf('?');
        if (idx < 0) return result;

        string query = uri.Substring(idx + 1);
        while (query.EndsWith("/", StringComparison.Ordinal))
        {
            query = query.Substring(0, query.Length - 1);
        }

        string[] pairs = query.Split('&');
        for (int i = 0; i < pairs.Length; i++)
        {
            string pair = pairs[i];
            if (pair.Length == 0) continue;
            int eq = pair.IndexOf('=');
            string key = eq < 0 ? pair : pair.Substring(0, eq);
            string value = eq < 0 ? "" : pair.Substring(eq + 1);
            if (!result.ContainsKey(key))
            {
                result[key] = Decode(value);
            }
        }
        return result;
    }

    private static string Decode(string text)
    {
        try { return Uri.UnescapeDataString(text); }
        catch { return text; }
    }

    private static string Get(Dictionary<string, string> q, string key, string fallback)
    {
        string value;
        if (q.TryGetValue(key, out value) && !string.IsNullOrEmpty(value))
        {
            return value;
        }
        return fallback;
    }

    private static string JoinKeys(Dictionary<string, string> q)
    {
        string[] keys = new string[q.Count];
        q.Keys.CopyTo(keys, 0);
        Array.Sort(keys, StringComparer.Ordinal);
        return string.Join(",", keys);
    }

    private static bool IsHttp(string url)
    {
        return url.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
               url.StartsWith("https://", StringComparison.OrdinalIgnoreCase);
    }

    private static double ParseStartSeconds(string raw)
    {
        if (string.IsNullOrEmpty(raw)) return 0;
        double value;
        if (!double.TryParse(
                raw,
                System.Globalization.NumberStyles.Float,
                System.Globalization.CultureInfo.InvariantCulture,
                out value))
        {
            return 0;
        }
        if (double.IsNaN(value) || double.IsInfinity(value) || value <= 0) return 0;
        return value;
    }

    private static string CleanTitle(string text)
    {
        if (string.IsNullOrEmpty(text)) return "";
        StringBuilder sb = new StringBuilder(text.Length);
        for (int i = 0; i < text.Length; i++)
        {
            char c = text[i];
            if (char.IsControl(c)) sb.Append(' ');
            else if (c == '"') sb.Append('\'');
            else sb.Append(c);
        }
        return sb.ToString().Trim().TrimEnd('\\');
    }

    // ------------------------------------------------------------------ HTTP

    private static string HttpGet(string url)
    {
        try
        {
            ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
        }
        catch { }

        HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
        req.Method = "GET";
        req.Timeout = 30000;
        req.ReadWriteTimeout = 30000;
        req.UserAgent = "pili4k-launcher/1.0";
        req.Accept = "application/json";
        // 关键：不走上游代理自动探测，否则局域网请求会平白多 200-500ms
        req.Proxy = null;

        try
        {
            using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
            using (Stream stream = resp.GetResponseStream())
            using (StreamReader reader = new StreamReader(stream, Encoding.UTF8))
            {
                return reader.ReadToEnd();
            }
        }
        catch (WebException ex)
        {
            string status = "?";
            string detail = "";
            try
            {
                HttpWebResponse resp = ex.Response as HttpWebResponse;
                if (resp != null)
                {
                    status = ((int)resp.StatusCode).ToString();
                    using (Stream stream = resp.GetResponseStream())
                    using (StreamReader reader = new StreamReader(stream, Encoding.UTF8))
                    {
                        detail = reader.ReadToEnd();
                    }
                }
            }
            catch { }
            throw new Exception("HTTP " + status + " " + ex.Message +
                                (detail.Length > 0 ? " | " + detail : ""));
        }
    }

    // ------------------------------------------------------------------ 查找

    private static string FindMpv()
    {
        string env = Environment.GetEnvironmentVariable("BILI4K_MPV");
        if (Exists(env)) return env;

        try
        {
            if (File.Exists(_mpvConfig))
            {
                string saved = File.ReadAllText(_mpvConfig).Trim();
                if (Exists(saved)) return saved;
            }
        }
        catch { }

        string path = Environment.GetEnvironmentVariable("PATH");
        if (!string.IsNullOrEmpty(path))
        {
            string[] dirs = path.Split(';');
            for (int i = 0; i < dirs.Length; i++)
            {
                string dir = dirs[i].Trim();
                if (dir.Length == 0) continue;
                string[] names = { "mpv.exe", "mpv.com" };
                for (int j = 0; j < names.Length; j++)
                {
                    string full = Combine(dir, names[j]);
                    if (Exists(full)) return full;
                }
            }
        }

        string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        string pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
        string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        string user = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        string[] fixedPaths = new string[]
        {
            Combine(Combine(pf, "mpv"), "mpv.exe"),
            Combine(Combine(pf86, "mpv"), "mpv.exe"),
            Combine(Combine(Combine(local, "Programs"), "mpv"), "mpv.exe"),
            Combine(Combine(user, "scoop"), "shims\\mpv.exe"),
            Combine(Combine(Combine(local, "Microsoft"), "WinGet"), "Links\\mpv.exe")
        };
        for (int i = 0; i < fixedPaths.Length; i++)
        {
            if (Exists(fixedPaths[i])) return fixedPaths[i];
        }
        return null;
    }

    private static string FindPotPlayer()
    {
        string env = Environment.GetEnvironmentVariable("BILI4K_POTPLAYER");
        if (Exists(env)) return env;

        string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        string pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
        string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        string[] fixedPaths = new string[]
        {
            Combine(Combine(Combine(pf, "DAUM"), "PotPlayer"), "PotPlayerMini64.exe"),
            Combine(Combine(Combine(pf86, "DAUM"), "PotPlayer"), "PotPlayerMini.exe"),
            Combine(Combine(Combine(local, "Programs"), "DAUM\\PotPlayer"), "PotPlayerMini64.exe")
        };
        for (int i = 0; i < fixedPaths.Length; i++)
        {
            if (Exists(fixedPaths[i])) return fixedPaths[i];
        }
        return null;
    }

    private static string Combine(string dir, string name)
    {
        if (string.IsNullOrEmpty(dir) || string.IsNullOrEmpty(name)) return "";
        try { return Path.Combine(dir, name); }
        catch { return ""; }
    }

    private static bool Exists(string path)
    {
        try { return !string.IsNullOrEmpty(path) && File.Exists(path); }
        catch { return false; }
    }

    // ------------------------------------------------------------------ 去重

    private static bool EnterLock()
    {
        try
        {
            _mutex = new Mutex(false, MutexName);
            try
            {
                _lockHeld = _mutex.WaitOne(0);
            }
            catch (AbandonedMutexException)
            {
                _lockHeld = true;
            }
        }
        catch
        {
            _lockHeld = true;
        }
        if (!_lockHeld)
        {
            Log("DEDUPE: 另一个启动过程正在进行，忽略本次调用");
        }
        return _lockHeld;
    }

    private static void ExitLock()
    {
        if (_lockHeld && _mutex != null)
        {
            try { _mutex.ReleaseMutex(); } catch { }
            _lockHeld = false;
        }
    }

    private static string GuardFile
    {
        get { return Path.Combine(_logDir, "launch-guard.txt"); }
    }

    private static bool IsRecentMark(string sig)
    {
        try
        {
            if (!File.Exists(GuardFile)) return false;
            string raw = File.ReadAllText(GuardFile).Trim();
            int idx = raw.IndexOf('|');
            if (idx <= 0) return false;
            long oldTs;
            if (!long.TryParse(raw.Substring(0, idx), out oldTs)) return false;
            if (raw.Substring(idx + 1) != sig) return false;
            long now = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalSeconds;
            return (now - oldTs) < 5;
        }
        catch
        {
            return false;
        }
    }

    private static void SaveMark(string sig)
    {
        try
        {
            long ts = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalSeconds;
            File.WriteAllText(GuardFile, ts + "|" + sig, new UTF8Encoding(false));
        }
        catch (Exception ex)
        {
            Log("DEDUPE: 写冷却标记失败: " + ex.Message);
        }
    }

    private static void ClearMark()
    {
        try
        {
            if (File.Exists(GuardFile)) File.Delete(GuardFile);
        }
        catch { }
    }

    // ------------------------------------------------------------------ 工具

    private static string JoinQuoted(List<string> args)
    {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < args.Count; i++)
        {
            if (i > 0) sb.Append(' ');
            sb.Append(QuoteArg(args[i]));
        }
        return sb.ToString();
    }

    // 按 Windows CommandLineToArgvW 规则转义参数，避免末尾反斜杠或内嵌引号被误解析
    private static string QuoteArg(string arg)
    {
        if (arg == null) return "\"\"";
        StringBuilder sb = new StringBuilder(arg.Length + 2);
        sb.Append('"');
        int backslashes = 0;
        for (int i = 0; i < arg.Length; i++)
        {
            char c = arg[i];
            if (c == '\\')
            {
                backslashes++;
            }
            else if (c == '"')
            {
                sb.Append('\\', backslashes * 2 + 1);
                sb.Append('"');
                backslashes = 0;
            }
            else
            {
                if (backslashes > 0)
                {
                    sb.Append('\\', backslashes);
                    backslashes = 0;
                }
                sb.Append(c);
            }
        }
        if (backslashes > 0)
        {
            sb.Append('\\', backslashes * 2);
        }
        sb.Append('"');
        return sb.ToString();
    }

    private static bool HasPrefix(List<string> args, string prefix)
    {
        for (int i = 0; i < args.Count; i++)
        {
            if (args[i].StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) return true;
        }
        return false;
    }

    private static Dictionary<string, object> Obj(Dictionary<string, object> parent, string key)
    {
        if (parent == null) return null;
        object value;
        if (!parent.TryGetValue(key, out value)) return null;
        return value as Dictionary<string, object>;
    }

    private static object[] Arr(Dictionary<string, object> parent, string key)
    {
        if (parent == null) return null;
        object value;
        if (!parent.TryGetValue(key, out value)) return null;
        return value as object[];
    }

    private static string Str(Dictionary<string, object> parent, string key)
    {
        if (parent == null) return "";
        object value;
        if (!parent.TryGetValue(key, out value) || value == null) return "";
        return Convert.ToString(value);
    }

    private static bool ToBool(Dictionary<string, object> parent, string key, bool fallback)
    {
        if (parent == null) return fallback;
        object value;
        if (!parent.TryGetValue(key, out value) || value == null) return fallback;
        try { return Convert.ToBoolean(value); }
        catch { return fallback; }
    }

    private static void Log(string message)
    {
        try
        {
            if (File.Exists(_logFile) && new FileInfo(_logFile).Length > 1024 * 1024)
            {
                string old = _logFile + ".1";
                try
                {
                    if (File.Exists(old)) File.Delete(old);
                    File.Move(_logFile, old);
                }
                catch { }
            }
            File.AppendAllText(
                _logFile,
                DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + " " + message + "\r\n",
                new UTF8Encoding(false));
        }
        catch { }
    }

    private static void ShowError(string message)
    {
        Log("ERROR: " + message.Replace("\r", " ").Replace("\n", " | "));
        try
        {
            MessageBox.Show(message, AppName, MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
        catch { }
    }
}

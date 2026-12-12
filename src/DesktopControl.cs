using System;
using System.Diagnostics;
using System.Net;
using System.Globalization;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

internal sealed class DesktopControl : IDisposable
{
    private const string Origin = "chrome-extension://nphopjbohdkdjapgjmgnpbpmmcgmdimo";
    private readonly HttpListener listener = new HttpListener();
    private static readonly byte[] Stopped = Encoding.UTF8.GetBytes("{\"enabled\":false}");
    private volatile SettingsSnapshot settings = new SettingsSnapshot(Stopped, false);
    private long lastPoll;
    private volatile string statistics = "";
    private volatile string playerStatus = "";
    private volatile bool legacy;
    internal bool Legacy { get { return legacy; } }
    internal bool IsListening { get { return listener.IsListening; } }
    internal string Statistics { get { return statistics; } }
    internal string PlayerStatus { get { return playerStatus; } }
    internal bool Connected
    {
        get
        {
            long poll = Interlocked.Read(ref lastPoll);
            return poll != 0 && Stopwatch.GetTimestamp() - poll < 2 * Stopwatch.Frequency;
        }
    }

    internal DesktopControl()
    {
        listener.Prefixes.Add("http://127.0.0.1:17435/");
        try { listener.Start(); }
        catch (HttpListenerException) { return; }
        catch (InvalidOperationException) { return; }
        Listen();
    }

    internal void Publish(bool enabled, Preferences p)
    {
        var snapshot = new
        {
            enabled = enabled && !p.SameLanguage, chineseOnly = p.ChineseOnly, model = p.Model,
            sourceLanguage = p.SourceLanguageCode, targetLanguage = p.TargetLanguageCode,
            font = p.Font, color = p.Color, size = p.Size, bottom = p.Bottom, stroke = p.Stroke,
            background = p.Opacity, context = p.Context, followSubtitle = p.FollowSubtitle,
            fallbackOnError = p.FallbackOnError
        };
        settings = new SettingsSnapshot(Encoding.UTF8.GetBytes(new JavaScriptSerializer().Serialize(snapshot)),
            snapshot.enabled && (p.SourceLanguageCode != SubtitleLanguage.DefaultSource ||
                p.TargetLanguageCode != SubtitleLanguage.DefaultTarget));
    }

    private sealed class SettingsSnapshot
    {
        internal readonly byte[] Data;
        internal readonly bool RequiresLanguageSupport;

        internal SettingsSnapshot(byte[] data, bool requiresLanguageSupport)
        {
            Data = data;
            RequiresLanguageSupport = requiresLanguageSupport;
        }
    }

    private async void Listen()
    {
        while (listener.IsListening)
        {
            HttpListenerContext context;
            try { context = await listener.GetContextAsync().ConfigureAwait(false); }
            catch (HttpListenerException) { return; }
            catch (ObjectDisposedException) { return; }
            try
            {
                using (var response = context.Response)
                {
                    var request = context.Request;
                    string origin = request.Headers["Origin"];
                    if (!request.IsLocal || request.HttpMethod != "GET" || request.Url.AbsolutePath != "/settings" ||
                        request.Headers["X-Netflix-Subtitle-Control"] != "1" || (origin != null && origin != Origin))
                    {
                        response.StatusCode = 404;
                        response.ContentLength64 = 0;
                        continue;
                    }
                    SettingsSnapshot snapshot = settings;
                    bool needsUpdate = snapshot.RequiresLanguageSupport && request.Headers["X-Netflix-Subtitle-Languages"] != "1";
                    // A settings probe is not evidence of a connected playback page.
                    string phase = request.Headers["X-Netflix-Subtitle-State"];
                    if (phase == "stopped" || PlayerStatusText(phase).Length > 0)
                    {
                        legacy = request.Headers["X-Netflix-Subtitle-Protocol"] != "3";
                        statistics = FormatStatistics(request.Headers["X-Netflix-Subtitle-Stats"],
                            request.Headers["X-Netflix-Subtitle-Timing"]);
                        playerStatus = needsUpdate ? "请重新加载新版字幕扩展" : PlayerStatusText(phase);
                        Interlocked.Exchange(ref lastPoll, Stopwatch.GetTimestamp());
                    }
                    response.ContentType = "application/json; charset=utf-8";
                    response.Headers["Cache-Control"] = "no-store";
                    response.Close(needsUpdate ? Stopped : snapshot.Data, true);
                }
            }
            catch (System.IO.IOException) {}
            catch (HttpListenerException) {}
            catch (ObjectDisposedException) {}
        }
    }

    private static bool ParseCount(string text, out int value)
    {
        return Int32.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out value) && value >= 0;
    }

    internal static string FormatStatistics(string counts, string timings)
    {
        var parts = (counts ?? "").Split(',');
        int read, shown, hits, average;
        if (parts.Length != 4 || !ParseCount(parts[0], out read) || !ParseCount(parts[1], out shown) ||
            !ParseCount(parts[2], out hits) || !ParseCount(parts[3], out average) || hits > shown || shown > read)
            return "";
        string summary = String.Format("已读 {0} 条   ·   显示 {1} 条   ·   缓存 {2} 条", read, shown, hits);
        var detail = (timings ?? "").Split(',');
        int last, p95, failures;
        if (detail.Length != 3 || !ParseCount(detail[0], out last) || !ParseCount(detail[1], out p95) ||
            !ParseCount(detail[2], out failures))
            return summary + (shown > 0 ? String.Format("   ·   平均 {0} ms", average) : "");
        if (failures > 0) summary += String.Format("   ·   出错 {0} 条", failures);
        if (shown == 0) return summary;
        return summary + String.Format("\n最近 {0}   ·   平均 {1} ms   ·   P95 {2} ms",
            last == 0 ? "<1 ms" : last + " ms", average, p95);
    }

    private static string PlayerStatusText(string state)
    {
        switch (state)
        {
            case "loading": return "正在等待播放器";
            case "waiting": return "等待 Netflix 原字幕";
            case "seeking": return "正在跳转，等待新字幕";
            case "paused": return "已暂停";
            case "native": return "视频独占全屏，已恢复原字幕";
            case "translating": return "正在翻译当前台词";
            case "error": return "本句翻译失败 · 请检查本地模型";
            case "displaying": return "正在显示译文";
            default: return "";
        }
    }

    public void Dispose() { listener.Close(); }
}

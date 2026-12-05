using System.Net;
using System.Text.Json;

namespace TuluWidgets;

/// <summary>Talks to the tulu daemon on 127.0.0.1. See daemon/README.md for the API.</summary>
internal sealed class Daemon
{
    private static readonly int Port =
        int.TryParse(Environment.GetEnvironmentVariable("TULU_DAEMON_PORT"), out var p) ? p : 7341;

    private readonly HttpClient http = new(new HttpClientHandler { UseProxy = false })
    {
        BaseAddress = new Uri($"http://127.0.0.1:{Port}/api/"),
        // Starting ComfyUI can take a couple of minutes; the daemon answers when it's up.
        Timeout = TimeSpan.FromMinutes(3),
    };

    public record PostResult(HttpStatusCode Status, bool NeedsConfirm, string? Error);

    /// <summary>The Adaptive Card template, or null when the daemon can't be reached.</summary>
    public Task<string?> GetTemplate() => GetString("widgets/template");

    /// <summary>One group's card data, or null when the daemon can't be reached.</summary>
    public Task<string?> GetView(string group, string size, string? confirm, string? note, string? noteColor)
    {
        var q = new List<string> { $"size={size}" };
        if (confirm != null) q.Add($"confirm={Uri.EscapeDataString(confirm)}");
        if (note != null) q.Add($"note={Uri.EscapeDataString(note)}");
        if (noteColor != null) q.Add($"noteColor={noteColor}");
        return GetString($"widgets/{Uri.EscapeDataString(group)}?{string.Join('&', q)}");
    }

    /// <summary>start, stop or restart a service.</summary>
    public Task<PostResult> Control(string id, string op, bool force) =>
        Post($"services/{Uri.EscapeDataString(id)}/{Uri.EscapeDataString(op)}{(force ? "?force=1" : "")}");

    /// <summary>Run one of a service's actions from services.yaml.</summary>
    public Task<PostResult> Action(string id, string action, bool force) =>
        Post($"services/{Uri.EscapeDataString(id)}/actions/{Uri.EscapeDataString(action)}{(force ? "?force=1" : "")}");

    private async Task<PostResult> Post(string path)
    {
        using var req = new HttpRequestMessage(HttpMethod.Post, path);
        req.Headers.Add("X-Tulu-Daemon", "1");
        try
        {
            using var res = await http.SendAsync(req);
            if (res.IsSuccessStatusCode) return new(res.StatusCode, false, null);
            var body = await res.Content.ReadAsStringAsync();
            try
            {
                using var doc = JsonDocument.Parse(body);
                var root = doc.RootElement;
                var confirm = root.TryGetProperty("needs_confirm", out var nc) && nc.ValueKind == JsonValueKind.True;
                // Failed actions answer { ok: false, output } instead of { error }.
                var error = root.TryGetProperty("error", out var e) ? e.GetString()
                    : root.TryGetProperty("output", out var o) ? o.GetString() : null;
                return new(res.StatusCode, confirm, string.IsNullOrWhiteSpace(error) ? $"HTTP {(int)res.StatusCode}" : error);
            }
            catch (JsonException)
            {
                return new(res.StatusCode, false, body);
            }
        }
        catch (Exception e)
        {
            return new(0, false, e is TaskCanceledException ? "timed out" : "the tulu daemon isn't answering");
        }
    }

    /// <summary>A captured secret (e.g. the tunnel token). Fetched only when a copy button is pressed and never stored.</summary>
    public async Task<(string? Label, string? Value)> GetSecret(string id, string key)
    {
        var body = await GetString($"services/{Uri.EscapeDataString(id)}/secrets");
        if (body == null) return (null, null);
        using var doc = JsonDocument.Parse(body);
        foreach (var s in doc.RootElement.GetProperty("secrets").EnumerateArray())
        {
            if (s.GetProperty("key").GetString() != key) continue;
            var value = s.TryGetProperty("value", out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
            return (s.GetProperty("label").GetString(), value);
        }
        return (null, null);
    }

    /// <summary>A plain-text report on one service (full error, command, last log lines) for pasting to Claude.</summary>
    public async Task<string?> GetReport(string id)
    {
        var body = await GetString($"services/{Uri.EscapeDataString(id)}/report");
        if (body == null) return null;
        using var doc = JsonDocument.Parse(body);
        return doc.RootElement.TryGetProperty("text", out var t) ? t.GetString() : null;
    }

    private async Task<string?> GetString(string path)
    {
        try
        {
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(4));
            using var res = await http.GetAsync(path, cts.Token);
            return res.IsSuccessStatusCode ? await res.Content.ReadAsStringAsync(cts.Token) : null;
        }
        catch
        {
            return null;
        }
    }
}

using System.Collections.Concurrent;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Windows.Widgets;
using Microsoft.Windows.Widgets.Providers;

namespace TuluWidgets;

/// <summary>
/// The Widgets board calls into this. Each widget is one group from config/services.yaml
/// (the widget definition id in Package.appxmanifest is the group id).
///
/// It's deliberately thin: the daemon serves the card template (GET /api/widgets/template)
/// and each card's data (GET /api/widgets/:group), and buttons become daemon API calls.
/// What this class keeps is per-widget UI state: a pending "stop anyway?" and a short note.
/// </summary>
[ComVisible(true)]
[ComDefaultInterface(typeof(IWidgetProvider))]
[Guid("715fc333-1a5e-428d-9b2b-71103a730495")] // = the CLSID in Package.appxmanifest
public sealed class WidgetProvider : IWidgetProvider, IWidgetProviderErrors
{
    public static readonly ManualResetEvent EmptyWidgetListEvent = new(false);

    /// <summary>Names to show when the daemon is down and can't tell us.</summary>
    private static readonly Dictionary<string, string> FallbackTitles = new()
    {
        ["imagegen"] = "imagegen",
        ["familiar"] = "The Household Familiar",
        ["theater"] = "Tulu's Theater",
    };

    private static readonly TimeSpan PollEvery = TimeSpan.FromSeconds(5);
    /// <summary>
    /// Faster polling while something changes: a button was just pressed, a service is starting or
    /// stopping, or the daemon didn't answer the last time.
    /// </summary>
    private static readonly TimeSpan FastPollEvery = TimeSpan.FromSeconds(1);
    private static readonly TimeSpan FastAfterPress = TimeSpan.FromSeconds(20);
    private static readonly TimeSpan NoteFor = TimeSpan.FromSeconds(20);
    /// <summary>How long the daemon may time out before the card stops showing its last data.</summary>
    private static readonly TimeSpan StaleFor = TimeSpan.FromSeconds(60);

    private sealed class State(string id, string group)
    {
        public readonly string Id = id;
        public readonly string Group = group;
        public WidgetSize Size = WidgetSize.Medium;
        public bool Active;
        public string? Confirm; // "serviceId:op" waiting for "do it anyway"
        public string? Note;
        public string? NoteColor;
        public DateTime NoteUntil;
        public string? SentTemplate;
        /// <summary>The last data the daemon sent, shown with a warning while it doesn't answer.</summary>
        public string? LastData;
        public DateTime LastDataAt;
        /// <summary>When the daemon stopped answering, or null while it answers.</summary>
        public DateTime? FailingSince;
        public DateTime NextDue;
        public DateTime FastUntil;
        public readonly SemaphoreSlim Gate = new(1, 1);
    }

    private readonly ConcurrentDictionary<string, State> widgets = new();
    private readonly Daemon daemon = new();
    private readonly Timer timer;
    private readonly string fallbackTemplate;

    public WidgetProvider()
    {
        fallbackTemplate = File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "Templates", "group.json"));

        // Widgets that were already pinned before this process started.
        foreach (var info in WidgetManager.GetDefault().GetWidgetInfos())
        {
            var ctx = info.WidgetContext;
            widgets[ctx.Id] = new State(ctx.Id, ctx.DefinitionId) { Size = ctx.Size, Active = ctx.IsActive };
        }
        Log.Write($"provider up, {widgets.Count} existing widget(s)");

        // Ticks every second; each widget decides whether it's due (see Refresh).
        timer = new Timer(_ => RefreshActive(), null, TimeSpan.FromSeconds(1), FastPollEvery);
    }

    // ---------------------------------------------------------------- IWidgetProvider

    public void CreateWidget(WidgetContext ctx)
    {
        var s = new State(ctx.Id, ctx.DefinitionId) { Size = ctx.Size, Active = true };
        widgets[ctx.Id] = s;
        EmptyWidgetListEvent.Reset();
        Log.Write($"create {ctx.DefinitionId} ({ctx.Size})");
        _ = Refresh(s);
    }

    public void DeleteWidget(string widgetId, string customState)
    {
        widgets.TryRemove(widgetId, out _);
        Log.Write($"delete {widgetId}");
        if (widgets.IsEmpty) EmptyWidgetListEvent.Set();
    }

    public void Activate(WidgetContext ctx)
    {
        var s = Get(ctx);
        s.Active = true;
        s.Size = ctx.Size;
        _ = Refresh(s);
    }

    public void Deactivate(string widgetId)
    {
        if (widgets.TryGetValue(widgetId, out var s)) s.Active = false;
    }

    public void OnWidgetContextChanged(WidgetContextChangedArgs args)
    {
        var s = Get(args.WidgetContext);
        s.Size = args.WidgetContext.Size;
        _ = Refresh(s);
    }

    public void OnActionInvoked(WidgetActionInvokedArgs args)
    {
        var s = Get(args.WidgetContext);
        _ = HandleAction(s, args.Verb, args.Data);
    }

    // The board reports template or data problems here: the first place to look when a card is blank.
    public void OnErrorInfoReported(WidgetErrorInfoReportedArgs args) =>
        Log.Write($"board error for {args.WidgetContext?.DefinitionId}: {args.ErrorJson}");

    // ---------------------------------------------------------------- actions

    private async Task HandleAction(State s, string verb, string data)
    {
        try
        {
            var d = string.IsNullOrEmpty(data) ? new JsonObject() : JsonNode.Parse(data) as JsonObject ?? new JsonObject();
            var id = d["id"]?.GetValue<string>();

            switch (verb)
            {
                case "svc" when id != null:
                {
                    var op = d["op"]?.GetValue<string>() ?? "";
                    var force = d["force"]?.GetValue<bool>() ?? false;
                    s.Confirm = null;
                    s.FastUntil = DateTime.UtcNow + FastAfterPress;
                    // start can block for a minute or two; show the "Starting…" state meanwhile.
                    var call = daemon.Control(id, op, force);
                    await Task.Delay(300);
                    await Refresh(s);
                    var r = await call;
                    if (r.NeedsConfirm) s.Confirm = $"{id}:{op}";
                    else if (r.Error != null) SetNote(s, $"Couldn't {op}: {r.Error}", "attention");
                    Log.Write($"{op} {id}{(force ? " (force)" : "")}: {(int)r.Status} {r.Error}");
                    break;
                }
                case "dismiss":
                    s.Confirm = null;
                    break;
                case "report" when id != null:
                {
                    // Widget text can't be selected, so this is how an error gets to Claude.
                    var text = await daemon.GetReport(id);
                    if (text == null) SetNote(s, "Couldn't get the report from the tulu daemon", "attention");
                    else if (await Clipboard.SetText(text)) SetNote(s, "Copied the error report. Paste it to Claude.", "good");
                    else SetNote(s, "Couldn't reach the clipboard", "attention");
                    break;
                }
                case "copy" when id != null:
                {
                    var key = d["key"]?.GetValue<string>() ?? "";
                    var (label, value) = await daemon.GetSecret(id, key);
                    if (value == null) SetNote(s, "Nothing to copy yet. Is the tunnel up?", "warning");
                    else if (await Clipboard.SetText(value)) SetNote(s, $"Copied {label?.ToLowerInvariant() ?? key}", "good");
                    else SetNote(s, "Couldn't reach the clipboard", "attention");
                    break;
                }
                default:
                    Log.Write($"unknown action {verb} {data}");
                    break;
            }
        }
        catch (Exception e)
        {
            Log.Write($"action {verb} failed: {e}");
            SetNote(s, "Something went wrong; see widgets.log", "attention");
        }
        await Refresh(s);
    }

    private static void SetNote(State s, string text, string color)
    {
        s.Note = text;
        s.NoteColor = color;
        s.NoteUntil = DateTime.UtcNow + NoteFor;
    }

    // ---------------------------------------------------------------- updates

    private void RefreshActive()
    {
        var now = DateTime.UtcNow;
        foreach (var s in widgets.Values)
            if (s.Active && now >= s.NextDue) _ = Refresh(s, skipIfBusy: true);
    }

    /// <param name="skipIfBusy">The timer skips a tick when a refresh is already running; everything else waits its turn.</param>
    private async Task Refresh(State s, bool skipIfBusy = false)
    {
        if (skipIfBusy) { if (!await s.Gate.WaitAsync(0)) return; }
        else await s.Gate.WaitAsync();
        try
        {
            if (s.Note != null && DateTime.UtcNow > s.NoteUntil) s.Note = s.NoteColor = null;
            var size = s.Size switch { WidgetSize.Small => "small", WidgetSize.Large => "large", _ => "medium" };

            var t = await daemon.GetTemplate();
            var asked = s.Confirm;
            var v = t.Body == null ? t : await daemon.GetView(s.Group, size, asked, s.Note, s.NoteColor);
            var template = t.Body;
            var data = v.Body;
            var now = DateTime.UtcNow;
            if (data == null || template == null)
            {
                if (s.FailingSince == null) Log.Write($"refresh {s.Group}: daemon didn't answer: {v.Detail}");
                s.FailingSince ??= now;
                template = s.SentTemplate ?? fallbackTemplate;
                // Refused: nothing listens, so it's down. Timeouts and errors: it's there but struggling,
                // so keep the last card with a warning for a while instead of calling it down.
                data = v.Problem != Daemon.Problem.Refused && s.LastData != null && now - s.FailingSince < StaleFor
                    ? Stale(s, v)
                    : DaemonDown(s, size, v);
            }
            else
            {
                if (s.FailingSince != null) Log.Write($"refresh {s.Group}: daemon answering again after {(now - s.FailingSince.Value).TotalSeconds:0} s");
                s.FailingSince = null;
                // The job ended, so the question is moot. Forget it, or it comes back with the next job.
                if (asked != null && s.Confirm == asked && !Flag(data, "hasConfirm")) s.Confirm = null;
                s.LastData = data;
                s.LastDataAt = now;
            }
            // A daemon that's been gone a while goes back to the normal pace.
            var failingFresh = s.FailingSince != null && now - s.FailingSince < StaleFor;
            s.NextDue = now + (failingFresh || now < s.FastUntil || Flag(data, "settling") ? FastPollEvery : PollEvery);

            var update = new WidgetUpdateRequestOptions(s.Id) { Data = data, CustomState = s.Group };
            // Resending an unchanged template makes the card flicker.
            if (template != s.SentTemplate) update.Template = template;
            WidgetManager.GetDefault().UpdateWidget(update);
            s.SentTemplate = template;
        }
        catch (Exception e)
        {
            Log.Write($"refresh {s.Group} failed: {e.Message}");
        }
        finally
        {
            s.Gate.Release();
        }
    }

    /// <summary>The last card the daemon sent, with a warning line on top.</summary>
    private static string Stale(State s, Daemon.Fetched f)
    {
        var data = JsonNode.Parse(s.LastData!)!.AsObject();
        data["hasProblem"] = true;
        data["problem"] = $"The tulu daemon isn't answering ({f.Reason}). Showing what it said at {s.LastDataAt.ToLocalTime():HH:mm:ss}.";
        return data.ToJsonString();
    }

    /// <summary>
    /// A true/false field of the card data: "settling" while a service is starting or stopping (so the
    /// change shows quickly), "hasConfirm" while the card asks "stop anyway?".
    /// </summary>
    private static bool Flag(string data, string name)
    {
        try { return JsonNode.Parse(data)?[name]?.GetValue<bool>() ?? false; }
        catch { return false; }
    }

    private static string DaemonDown(State s, string size, Daemon.Fetched f) => JsonSerializer.Serialize(new
    {
        daemonUp = false,
        size,
        isSmall = size == "small",
        title = FallbackTitles.GetValueOrDefault(s.Group, s.Group),
        downTitle = f.Problem == Daemon.Problem.Refused ? "The tulu daemon isn't running." : "The tulu daemon isn't answering.",
        downReason = f.Problem switch
        {
            Daemon.Problem.Refused => "Nothing is listening on its port.",
            Daemon.Problem.Timeout => $"It's running but hasn't answered since {s.FailingSince?.ToLocalTime():HH:mm:ss}.",
            Daemon.Problem.HttpError => $"It answered with an error ({f.Reason}).",
            _ => $"Couldn't talk to it: {f.Reason}",
        },
        downHint = f.Problem == Daemon.Problem.Refused
            ? "Run npm run daemon:restart in daemon\\, or check %LOCALAPPDATA%\\tulu-daemon\\logs."
            : "Check daemon.log and widgets.log in %LOCALAPPDATA%\\tulu-daemon\\logs.",
        updated = DateTime.Now.ToString("HH:mm:ss"),
    });

    private State Get(WidgetContext ctx) =>
        widgets.GetOrAdd(ctx.Id, _ => new State(ctx.Id, ctx.DefinitionId) { Size = ctx.Size });
}

namespace TuluWidgets;

/// <summary>Appends to %LOCALAPPDATA%\tulu-daemon\logs\widgets.log, next to the daemon's logs.</summary>
internal static class Log
{
    private static readonly object Gate = new();
    private static readonly string PathName = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "tulu-daemon", "logs", "widgets.log");

    public static void Write(string message)
    {
        try
        {
            lock (Gate)
            {
                Directory.CreateDirectory(Path.GetDirectoryName(PathName)!);
                var info = new FileInfo(PathName);
                if (info.Exists && info.Length > 2_000_000) File.Move(PathName, PathName + ".1", overwrite: true);
                File.AppendAllText(PathName, $"{DateTime.Now:yyyy-MM-dd HH:mm:ss} {message}{Environment.NewLine}");
            }
        }
        catch
        {
            // Logging must never take the provider down.
        }
    }
}

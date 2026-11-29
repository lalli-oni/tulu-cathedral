using System.Diagnostics;

namespace TuluWidgets;

internal static class Clipboard
{
    /// <summary>
    /// Puts text on the clipboard through clip.exe. The provider is a background COM server with no
    /// window, and the Win32 clipboard wants an owner window; clip.exe already does that properly.
    /// The text goes over a pipe, never to disk or a command line.
    /// </summary>
    public static async Task<bool> SetText(string text)
    {
        try
        {
            var psi = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "clip.exe"))
            {
                RedirectStandardInput = true,
                UseShellExecute = false,
                CreateNoWindow = true,
            };
            using var p = Process.Start(psi);
            if (p == null) return false;
            await p.StandardInput.WriteAsync(text);
            p.StandardInput.Close();
            await p.WaitForExitAsync(new CancellationTokenSource(TimeSpan.FromSeconds(5)).Token);
            return p.ExitCode == 0;
        }
        catch (Exception e)
        {
            Log.Write($"clipboard: {e.Message}");
            return false;
        }
    }
}

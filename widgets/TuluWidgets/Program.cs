using System.Runtime.InteropServices;
using Microsoft.Windows.Widgets.Providers;

namespace TuluWidgets;

public static class Program
{
    [DllImport("ole32.dll")]
    private static extern int CoRegisterClassObject(
        [MarshalAs(UnmanagedType.LPStruct)] Guid rclsid,
        [MarshalAs(UnmanagedType.IUnknown)] object pUnk,
        uint dwClsContext,
        uint flags,
        out uint lpdwRegister);

    [DllImport("ole32.dll")]
    private static extern int CoRevokeClassObject(uint dwRegister);

    private const uint CLSCTX_LOCAL_SERVER = 0x4;
    private const uint REGCLS_MULTIPLEUSE = 0x1;

    [MTAThread]
    public static int Main(string[] args)
    {
        WinRT.ComWrappersSupport.InitializeComWrappers();

        // The Widgets board starts us with this argument (see Package.appxmanifest).
        if (args.Length == 0 || args[0] != "-RegisterProcessAsComServer")
        {
            Log.Write($"started without -RegisterProcessAsComServer ({string.Join(' ', args)}), nothing to do");
            return 0;
        }

        Log.Write("provider starting");
        var hr = CoRegisterClassObject(
            typeof(WidgetProvider).GUID,
            new WidgetProviderFactory<WidgetProvider>(),
            CLSCTX_LOCAL_SERVER,
            REGCLS_MULTIPLEUSE,
            out var cookie);
        if (hr != 0)
        {
            Log.Write($"CoRegisterClassObject failed: 0x{hr:X8}");
            return hr;
        }

        // Stay alive until the last widget is removed from the board.
        WidgetProvider.EmptyWidgetListEvent.WaitOne();
        CoRevokeClassObject(cookie);
        Log.Write("no widgets left, provider exiting");
        return 0;
    }
}

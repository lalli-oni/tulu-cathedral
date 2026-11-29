using System.Runtime.InteropServices;
using Microsoft.Windows.Widgets.Providers;
using WinRT;

namespace TuluWidgets;

// The plumbing that lets the Widgets board create our provider over COM.
// Straight from Microsoft's "Implement a widget provider in a C# Windows App" guide.

[ComImport, ComVisible(false), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
[Guid("00000001-0000-0000-C000-000000000046")]
internal interface IClassFactory
{
    [PreserveSig]
    int CreateInstance(IntPtr pUnkOuter, ref Guid riid, out IntPtr ppvObject);

    [PreserveSig]
    int LockServer(bool fLock);
}

[ComVisible(true)]
internal sealed class WidgetProviderFactory<T> : IClassFactory where T : IWidgetProvider, new()
{
    private const int CLASS_E_NOAGGREGATION = -2147221232;
    private const int E_NOINTERFACE = -2147467262;
    private static readonly Guid IID_IUnknown = new("00000000-0000-0000-C000-000000000046");

    // One provider for the whole process, so every widget shares the same state and timer.
    private static readonly Lazy<T> Instance = new(() => new T());

    public int CreateInstance(IntPtr pUnkOuter, ref Guid riid, out IntPtr ppvObject)
    {
        ppvObject = IntPtr.Zero;
        if (pUnkOuter != IntPtr.Zero) return CLASS_E_NOAGGREGATION;
        if (riid != typeof(T).GUID && riid != IID_IUnknown) return E_NOINTERFACE;
        ppvObject = MarshalInspectable<IWidgetProvider>.FromManaged(Instance.Value);
        return 0;
    }

    int IClassFactory.LockServer(bool fLock) => 0;
}

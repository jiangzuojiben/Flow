// A console launcher for packaged Windows builds. Never round-trip prompts,
// inline JSON or pipe input through cmd.exe. Uses the same Node as Flow.
using System;
using System.Runtime.InteropServices;
using System.IO;
using System.Text;

internal static class FlowLauncher
{
    private static string FindNode()
    {
        string configured = Environment.GetEnvironmentVariable("FLOW_NODE_BINARY");
        if (!String.IsNullOrEmpty(configured) && Path.IsPathRooted(configured))
            return configured;

        foreach (string part in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';'))
        {
            string dir = part.Trim().Trim('"');
            // Ignore relative entries, including the current working directory.
            if (dir.Length < 3 || !(dir[1] == ':' && (dir[2] == '\\' || dir[2] == '/') || dir.StartsWith(@"\\")))
                continue;
            try
            {
                string file = Path.Combine(dir, "node.exe");
                if (File.Exists(file)) return file;
            }
            catch (ArgumentException) { }
        }
        return null;
    }

    // Windows' argv format doubles backslashes before a quote or the end delimiter.
    private static void Append(StringBuilder args, string value)
    {
        if (args.Length > 0) args.Append(' ');
        args.Append('"');
        int slashes = 0;
        foreach (char ch in value)
        {
            if (ch == '\\') { slashes++; continue; }
            args.Append('\\', ch == '"' ? 2 * slashes + 1 : slashes).Append(ch);
            slashes = 0;
        }
        args.Append('\\', 2 * slashes).Append('"');
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfoEx
    {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public int X, Y, Width, Height, XChars, YChars, Attr, Flags;
        public short Show, ReservedSize;
        public IntPtr Reserved2, In, Out, Err;
        public IntPtr Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo
    {
        public IntPtr Process, Thread;
        public int ProcessId, ThreadId;
    }

    private const string Kernel = "kernel32.dll";
    [DllImport(Kernel)] private static extern IntPtr GetStdHandle(int type);
    [DllImport(Kernel)] private static extern IntPtr GetCurrentProcess();
    [DllImport(Kernel)] private static extern bool CloseHandle(IntPtr handle);
    [DllImport(Kernel, SetLastError = true)] private static extern bool DuplicateHandle(IntPtr process, IntPtr source,
        IntPtr target, out IntPtr duplicate, int access, bool inherit, int options);
    [DllImport(Kernel, SetLastError = true)] private static extern bool InitializeProcThreadAttributeList(
        IntPtr list, int count, int flags, ref IntPtr length);
    [DllImport(Kernel)] private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport(Kernel, SetLastError = true)] private static extern bool UpdateProcThreadAttribute(
        IntPtr list, int flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport(Kernel, SetLastError = true, CharSet = CharSet.Unicode)] private static extern bool CreateProcess(
        string app, StringBuilder args, IntPtr processAttrs, IntPtr threadAttrs, bool inherit, int flags,
        IntPtr environment, string directory, ref StartupInfoEx startup, out ProcessInfo process);
    [DllImport(Kernel, SetLastError = true)] private static extern uint WaitForSingleObject(IntPtr handle, uint ms);
    [DllImport(Kernel, SetLastError = true)] private static extern bool GetExitCodeProcess(IntPtr handle, out int code);

    private static void Require(bool success)
    {
        if (!success) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    }

    private const int UseStdHandles = 0x100;
    private const int ExtendedStartupInfo = 0x80000;
    private const int AttributeHandleList = 0x20002;
    private const int DuplicateSameAccess = 2;

    // .NET Framework Process.Start passes additional inheritable copies of pipe
    // handles to Node. A detached desktop then keeps a calling shell waiting for
    // EOF until its window closes. Pass only stdin, stdout and stderr to Node.
    private static int Run(string node, StringBuilder args)
    {
        var info = new StartupInfoEx { Size = Marshal.SizeOf(typeof(StartupInfoEx)), Flags = UseStdHandles };
        var process = new ProcessInfo();
        var std = new IntPtr[3];
        var current = GetCurrentProcess();
        IntPtr length = IntPtr.Zero, handles = IntPtr.Zero;
        bool initialized = false;
        try
        {
            int count = 0;
            handles = Marshal.AllocHGlobal(3 * IntPtr.Size);
            for (int i = 0; i < 3; ++i)
            {
                var original = GetStdHandle(-10 - i);
                if (original == IntPtr.Zero || original == new IntPtr(-1)) continue;
                Require(DuplicateHandle(current, original, current, out std[i], 0, true, DuplicateSameAccess));
                Marshal.WriteIntPtr(handles, IntPtr.Size * count++, std[i]);
            }
            info.In = std[0]; info.Out = std[1]; info.Err = std[2];
            InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref length);
            info.Attributes = Marshal.AllocHGlobal(length);
            Require(InitializeProcThreadAttributeList(info.Attributes, 1, 0, ref length));
            initialized = true;
            if (count > 0) Require(UpdateProcThreadAttribute(info.Attributes, 0, new IntPtr(AttributeHandleList),
                handles, new IntPtr(count * IntPtr.Size), IntPtr.Zero, IntPtr.Zero));
            Require(CreateProcess(node, args, IntPtr.Zero, IntPtr.Zero, count > 0, ExtendedStartupInfo,
                IntPtr.Zero, null, ref info, out process));
            Require(WaitForSingleObject(process.Process, uint.MaxValue) == 0);
            int exit;
            Require(GetExitCodeProcess(process.Process, out exit));
            return exit;
        }
        finally
        {
            if (process.Process != IntPtr.Zero) CloseHandle(process.Process);
            if (process.Thread != IntPtr.Zero) CloseHandle(process.Thread);
            if (initialized) DeleteProcThreadAttributeList(info.Attributes);
            Marshal.FreeHGlobal(info.Attributes);
            Marshal.FreeHGlobal(handles);
            foreach (var h in std) if (h != IntPtr.Zero) CloseHandle(h);
        }
    }

    private static int Main(string[] argv)
    {
        try
        {
            string node = FindNode();
            if (node == null || !File.Exists(node)) throw new FileNotFoundException("Node.js 24+");
            var args = new StringBuilder();
            Append(args, node);
            Append(args, Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "flow.mjs"));
            foreach (var arg in argv) Append(args, arg);
            Console.CancelKeyPress += delegate(object sender, ConsoleCancelEventArgs e) { e.Cancel = true; };
            return Run(node, args);
        }
        catch (Exception ex)
        {
            if (Array.Exists(argv, s => s == "--json" || s == "-j" || s == "--json=true"))
                Console.WriteLine("{\"ok\":false,\"error\":{\"code\":\"launcher_failed\",\"message\":\"Cannot start Flow CLI. Check Node.js 24+ and FLOW_NODE_BINARY.\"}}");
            else Console.Error.WriteLine("Cannot start Flow CLI. Check Node.js 24+ and FLOW_NODE_BINARY. " + ex.Message);
            return 1;
        }
    }
}

// Platform job supervisor (Windows).
//
// Creates the worker target SUSPENDED, assigns it to a Job Object, resumes it and then reports the
// job's live process accounting. The only proof this helper emits is an OS statement: the job's
// ActiveProcesses reached zero. Parent close, an empty local map or a "the child exited" signal are
// NOT domain evidence.
//
// Usage:
//   platform-job-supervisor.exe --control <control.ndjson> --terminate-file <marker> -- <exe> [args...]
//
// Control file records (one JSON object per line, UTF-8):
//   {"type":"started","pid":<pid>,"supervisorPid":<pid>,"at":"<iso>"}
//   {"type":"accounting","activeProcesses":<n>,"at":"<iso>"}
//   {"type":"drained","pid":<pid>,"activeProcesses":0,"exitCode":<code>,"at":"<iso>"}
//   {"type":"terminate-requested","activeProcesses":<n>,"at":"<iso>"}
//   {"type":"error","phase":"<phase>","error":"<text>","uncertain":<bool>,"at":"<iso>"}
//
// The accounting record is written at least every ~2s while the job runs, so a RESTARTED control
// process can read the live accounting from this file (no OS handle needed) and either see the
// domain still alive or its drained/exit proof. Restart control of a live domain goes through the
// terminate file: writing it asks THIS supervisor to TerminateJobObject and record the drain.
//
// The helper writes nothing to stdout/stderr: those handles belong to the target, which inherits
// them so the platform speaks NDJSON to the worker process itself.
//
// "uncertain":true means the helper can no longer prove whether the target ran. The caller must
// treat that as UNKNOWN, never as "not started" and never as "stopped".
using System;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static class Program
{
    private const uint CREATE_SUSPENDED = 0x00000004;
    private const uint CREATE_NO_WINDOW = 0x08000000;
    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
    private const int JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS = 9;
    private const int JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION_CLASS = 1;
    private const uint STARTF_USESTDHANDLES = 0x00000100;
    private const uint DUPLICATE_SAME_ACCESS = 0x00000002;
    private const uint INFINITE = 0xFFFFFFFF;
    private const uint WAIT_OBJECT_0 = 0x00000000;
    private const uint WAIT_TIMEOUT = 0x00000102;
    private const int STD_INPUT_HANDLE = -10;
    private const int STD_OUTPUT_HANDLE = -11;
    private const int STD_ERROR_HANDLE = -12;

    [StructLayout(LayoutKind.Sequential)]
    private struct SECURITY_ATTRIBUTES
    {
        public int nLength;
        public IntPtr lpSecurityDescriptor;
        public int bInheritHandle;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO
    {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX;
        public int dwY;
        public int dwXSize;
        public int dwYSize;
        public int dwXCountChars;
        public int dwYCountChars;
        public int dwFillAttribute;
        public int dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
    {
        public long TotalUserTime;
        public long TotalKernelTime;
        public long ThisPeriodTotalUserTime;
        public long ThisPeriodTotalKernelTime;
        public uint TotalPageFaultCount;
        public uint TotalProcesses;
        public uint ActiveProcesses;
        public uint TotalTerminatedProcesses;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr info, uint length);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(IntPtr hJob, int infoClass, IntPtr info, uint length, out uint returned);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(IntPtr hJob, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint TerminateProcess(IntPtr hProcess, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CreateProcess(
        string applicationName,
        StringBuilder commandLine,
        IntPtr processAttributes,
        IntPtr threadAttributes,
        bool inheritHandles,
        uint creationFlags,
        IntPtr environment,
        string currentDirectory,
        ref STARTUPINFO startupInfo,
        out PROCESS_INFORMATION processInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr hThread);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int which);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool DuplicateHandle(
        IntPtr sourceProcess,
        IntPtr sourceHandle,
        IntPtr targetProcess,
        out IntPtr targetHandle,
        uint desiredAccess,
        bool inheritHandle,
        uint options);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll")]
    private static extern int GetCurrentProcessId();

    // Control records are written with Win32 handles, NOT a managed FileStream: the .NET Framework
    // legacy path handling rejects both `\\?\` prefixes (ArgumentException) and paths longer than
    // MAX_PATH (PathTooLongException) unless the host app opts into the 4.6.2 switches. A run-home
    // isolated job directory is ~290 chars, so the managed API silently failed before any receipt
    // (field D-002). CreateFileW + `\\?\` is self-contained and does not depend on an exe.config.
    private const uint GENERIC_WRITE = 0x40000000;
    private const uint FILE_SHARE_READ = 0x00000001;
    private const uint FILE_SHARE_WRITE = 0x00000002;
    private const uint FILE_SHARE_DELETE = 0x00000004;
    private const uint CREATE_ALWAYS = 2;
    private const uint FILE_ATTRIBUTE_NORMAL = 0x80;
    private const uint INVALID_FILE_ATTRIBUTES = 0xFFFFFFFF;

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateFileW(
        string name,
        uint access,
        uint share,
        IntPtr security,
        uint disposition,
        uint flags,
        IntPtr template);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool WriteFile(
        IntPtr handle, byte[] buffer, uint bytes, out uint written, IntPtr overlapped);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern uint GetFileAttributesW(string name);

    private static IntPtr controlHandle = new IntPtr(-1);
    private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false);

    private static string LongPath(string path)
    {
        if (string.IsNullOrEmpty(path)) { return path; }
        if (path.StartsWith(@"\\?\")) { return path; }
        if (!Path.IsPathRooted(path)) { path = Path.GetFullPath(path); }
        if (path.StartsWith(@"\\")) { return @"\\?\UNC\" + path.Substring(2); }
        return @"\\?\" + path;
    }

    private static bool FileExists(string path)
    {
        return GetFileAttributesW(LongPath(path)) != INVALID_FILE_ATTRIBUTES;
    }

    private static void Diagnostic(string line)
    {
        // stdout/stderr 的句柄属于目标进程；目标尚未创建时这两行只会进入父进程的诊断管道，
        // 让「拒绝启动」带可读原因，而不是一个没有阶段的 UNKNOWN。
        try { Console.Error.WriteLine(line); } catch { }
    }

    private static int Main(string[] args)
    {
        string controlPath = null;
        string terminatePath = null;
        bool probe = false;
        int index = 0;
        for (; index < args.Length; index++)
        {
            if (args[index] == "--control")
            {
                if (index + 1 >= args.Length) { return 64; }
                controlPath = args[++index];
            }
            else if (args[index] == "--terminate-file")
            {
                if (index + 1 >= args.Length) { return 64; }
                terminatePath = args[++index];
            }
            else if (args[index] == "--probe")
            {
                probe = true;
            }
            else if (args[index] == "--")
            {
                index++;
                break;
            }
            else
            {
                return 64;
            }
        }
        if (controlPath == null || index >= args.Length) { return 64; }

        controlHandle = CreateFileW(
            LongPath(controlPath),
            GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            IntPtr.Zero,
            CREATE_ALWAYS,
            FILE_ATTRIBUTE_NORMAL,
            IntPtr.Zero);
        if (controlHandle == new IntPtr(-1))
        {
            // 控制文件是启动收据的唯一通道；打不开就必须让父进程看到阶段与 Win32 错误码。
            Diagnostic("JOB_SUPERVISOR_CONTROL_OPEN_FAILED:win32=" + Marshal.GetLastWin32Error() + ":" + controlPath);
            return 65;
        }

        string executable = args[index];
        string[] targetArguments = new string[args.Length - index - 1];
        Array.Copy(args, index + 1, targetArguments, 0, targetArguments.Length);

        IntPtr job = IntPtr.Zero;
        PROCESS_INFORMATION process = new PROCESS_INFORMATION();
        bool processCreated = false;
        try
        {
            job = CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero)
            {
                WriteError("job", "CreateJobObject failed: " + Marshal.GetLastWin32Error(), false);
                return 70;
            }
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            int limitLength = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
            IntPtr limitBuffer = Marshal.AllocHGlobal(limitLength);
            try
            {
                Marshal.StructureToPtr(limits, limitBuffer, false);
                if (!SetInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS, limitBuffer, (uint)limitLength))
                {
                    WriteError("job", "SetInformationJobObject failed: " + Marshal.GetLastWin32Error(), false);
                    return 70;
                }
            }
            finally
            {
                Marshal.FreeHGlobal(limitBuffer);
            }

            STARTUPINFO startup = new STARTUPINFO();
            startup.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            startup.dwFlags = (int)STARTF_USESTDHANDLES;
            startup.hStdInput = Inheritable(GetStdHandle(STD_INPUT_HANDLE));
            startup.hStdOutput = Inheritable(GetStdHandle(STD_OUTPUT_HANDLE));
            startup.hStdError = Inheritable(GetStdHandle(STD_ERROR_HANDLE));

            StringBuilder commandLine = new StringBuilder();
            commandLine.Append(Quote(executable));
            foreach (string argument in targetArguments)
            {
                commandLine.Append(' ');
                commandLine.Append(Quote(argument));
            }

            bool created = CreateProcess(
                executable,
                commandLine,
                IntPtr.Zero,
                IntPtr.Zero,
                true,
                CREATE_SUSPENDED | CREATE_NO_WINDOW,
                IntPtr.Zero,
                null,
                ref startup,
                out process);
            if (!created)
            {
                int win32 = Marshal.GetLastWin32Error();
                WriteError("create", "CreateProcess failed: " + win32, false);
                Diagnostic("JOB_SUPERVISOR_CREATE_FAILED:win32=" + win32 + ":exe=" + executable);
                return 71;
            }
            processCreated = true;

            if (!AssignProcessToJobObject(job, process.hProcess))
            {
                KillSuspended(process);
                WriteError("assign", "AssignProcessToJobObject failed: " + Marshal.GetLastWin32Error(), false);
                return 72;
            }

            if (ResumeThread(process.hThread) == INFINITE)
            {
                KillSuspended(process);
                WriteError("resume", "ResumeThread failed: " + Marshal.GetLastWin32Error(), false);
                return 73;
            }

            WriteStarted(process.dwProcessId, GetCurrentProcessId());

            bool terminating = false;
            int lastAccountingTick = int.MinValue;
            while (true)
            {
                if (!terminating && terminatePath != null && FileExists(terminatePath))
                {
                    terminating = true;
                    TerminateJobObject(job, 1);
                    WriteTerminateRequested(ActiveProcesses(job));
                }
                uint active = ActiveProcesses(job);
                // Periodic accounting: the control file is the cross-restart read model. A restarted
                // control process reads the latest record instead of needing a live OS handle.
                int tick = Environment.TickCount;
                if (lastAccountingTick == int.MinValue || (tick - lastAccountingTick) >= 2000 || (tick - lastAccountingTick) < 0)
                {
                    lastAccountingTick = tick;
                    if (!probe) { WriteAccounting(active); }
                }
                if (probe)
                {
                    WriteActive(active);
                }
                if (active == 0)
                {
                    uint exitCode = 0;
                    GetExitCodeProcess(process.hProcess, out exitCode);
                    WriteDrained(process.dwProcessId, exitCode);
                    return 0;
                }
                Thread.Sleep(40);
            }
        }
        catch (Exception error)
        {
            WriteError("supervise", error.ToString(), true);
            return 74;
        }
        finally
        {
            if (processCreated)
            {
                if (process.hThread != IntPtr.Zero) { CloseHandle(process.hThread); }
                if (process.hProcess != IntPtr.Zero) { CloseHandle(process.hProcess); }
            }
            // Closing the job handle with KILL_ON_JOB_CLOSE tears down anything still running.
            if (job != IntPtr.Zero) { CloseHandle(job); }
            if (controlHandle != new IntPtr(-1)) { CloseHandle(controlHandle); controlHandle = new IntPtr(-1); }
        }
    }

    private static void KillSuspended(PROCESS_INFORMATION process)
    {
        // The target never resumed: it cannot have run any worker code.
        TerminateProcess(process.hProcess, 1);
        WaitForSingleObject(process.hProcess, 5000);
    }

    private static uint ActiveProcesses(IntPtr job)
    {
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting = new JOBOBJECT_BASIC_ACCOUNTING_INFORMATION();
        int length = Marshal.SizeOf(typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION));
        IntPtr buffer = Marshal.AllocHGlobal(length);
        try
        {
            Marshal.StructureToPtr(accounting, buffer, false);
            uint returned = 0;
            if (!QueryInformationJobObject(job, JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION_CLASS, buffer, (uint)length, out returned))
            {
                return uint.MaxValue;
            }
            accounting = (JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)Marshal.PtrToStructure(buffer, typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION));
            return accounting.ActiveProcesses;
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    private static IntPtr Inheritable(IntPtr handle)
    {
        if (handle == IntPtr.Zero || handle == new IntPtr(-1)) { return IntPtr.Zero; }
        IntPtr duplicate = IntPtr.Zero;
        if (!DuplicateHandle(GetCurrentProcess(), handle, GetCurrentProcess(), out duplicate, 0, true, DUPLICATE_SAME_ACCESS))
        {
            return IntPtr.Zero;
        }
        return duplicate;
    }

    private static string Quote(string argument)
    {
        if (argument == null) { return "\"\""; }
        if (argument.Length == 0) { return "\"\""; }
        bool needsQuote = false;
        for (int i = 0; i < argument.Length; i++)
        {
            char c = argument[i];
            if (c == ' ' || c == '\t' || c == '\n' || c == '\v' || c == '"') { needsQuote = true; break; }
        }
        if (!needsQuote) { return argument; }
        StringBuilder quoted = new StringBuilder("\"");
        int backslashes = 0;
        for (int i = 0; i < argument.Length; i++)
        {
            char c = argument[i];
            if (c == '\\')
            {
                backslashes++;
                continue;
            }
            if (c == '"')
            {
                quoted.Append('\\', backslashes * 2 + 1);
                quoted.Append('"');
                backslashes = 0;
                continue;
            }
            quoted.Append('\\', backslashes);
            backslashes = 0;
            quoted.Append(c);
        }
        quoted.Append('\\', backslashes * 2);
        quoted.Append('"');
        return quoted.ToString();
    }

    private static string Now()
    {
        return DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture);
    }

    private static string Escape(string value)
    {
        if (value == null) { return string.Empty; }
        StringBuilder escaped = new StringBuilder();
        foreach (char c in value)
        {
            if (c == '"') { escaped.Append("\\\""); }
            else if (c == '\\') { escaped.Append("\\\\"); }
            else if (c == '\n') { escaped.Append("\\n"); }
            else if (c == '\r') { escaped.Append("\\r"); }
            else if (c == '\t') { escaped.Append("\\t"); }
            else if (c < 0x20) { escaped.AppendFormat(CultureInfo.InvariantCulture, "\\u{0:x4}", (int)c); }
            else { escaped.Append(c); }
        }
        return escaped.ToString();
    }

    private static void WriteRecord(string json)
    {
        if (controlHandle == new IntPtr(-1)) { return; }
        byte[] bytes = Utf8.GetBytes(json + "\n");
        uint written;
        // A failed write is not evidence either; the parent's "no receipt" gate stays fail-closed.
        WriteFile(controlHandle, bytes, (uint)bytes.Length, out written, IntPtr.Zero);
    }

    private static void WriteStarted(int pid, int supervisorPid)
    {
        WriteRecord("{\"type\":\"started\",\"pid\":" + pid.ToString(CultureInfo.InvariantCulture) +
            ",\"supervisorPid\":" + supervisorPid.ToString(CultureInfo.InvariantCulture) +
            ",\"at\":\"" + Escape(Now()) + "\"}");
    }

    private static void WriteAccounting(uint active)
    {
        WriteRecord("{\"type\":\"accounting\",\"activeProcesses\":" + active.ToString(CultureInfo.InvariantCulture) +
            ",\"at\":\"" + Escape(Now()) + "\"}");
    }

    private static void WriteDrained(int pid, uint exitCode)
    {
        WriteRecord(
            "{\"type\":\"drained\",\"pid\":" + pid.ToString(CultureInfo.InvariantCulture) +
            ",\"activeProcesses\":0,\"exitCode\":" + exitCode.ToString(CultureInfo.InvariantCulture) +
            ",\"at\":\"" + Escape(Now()) + "\"}");
    }

    private static void WriteTerminateRequested(uint active)
    {
        WriteRecord("{\"type\":\"terminate-requested\",\"activeProcesses\":" + active.ToString(CultureInfo.InvariantCulture) + ",\"at\":\"" + Escape(Now()) + "\"}");
    }

    private static void WriteActive(uint active)
    {
        WriteRecord("{\"type\":\"active\",\"activeProcesses\":" + active.ToString(CultureInfo.InvariantCulture) + ",\"at\":\"" + Escape(Now()) + "\"}");
    }

    private static void WriteError(string phase, string error, bool uncertain)
    {
        WriteRecord(
            "{\"type\":\"error\",\"phase\":\"" + Escape(phase) + "\",\"error\":\"" + Escape(error) +
            "\",\"uncertain\":" + (uncertain ? "true" : "false") + ",\"at\":\"" + Escape(Now()) + "\"}");
    }
}

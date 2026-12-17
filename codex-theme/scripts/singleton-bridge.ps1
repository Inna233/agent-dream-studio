param(
  [Parameter(Mandatory = $true)]
  [string]$DefaultUserDataDir,
  [Parameter(Mandatory = $true)]
  [string]$DreamUserDataDir,
  [Parameter(Mandatory = $true)]
  [int]$ParentPid
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}

$cs = @'
using System;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Runtime.InteropServices;

public static class CodexSingletonBridge {
  const uint WM_COPYDATA = 0x004A;
  const int HWND_MESSAGE = -3;
  const uint SMTO_ABORTIFHUNG = 0x0002;
  const uint SYNCHRONIZE = 0x00100000;
  const uint QS_ALLINPUT = 0x04FF;
  const uint MWMO_INPUTAVAILABLE = 0x0004;
  const uint WAIT_OBJECT_0 = 0x00000000;
  const uint WAIT_FAILED = 0xFFFFFFFF;
  const uint PM_REMOVE = 0x0001;

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct WNDCLASSEX {
    public uint cbSize;
    public uint style;
    public IntPtr lpfnWndProc;
    public int cbClsExtra;
    public int cbWndExtra;
    public IntPtr hInstance;
    public IntPtr hIcon;
    public IntPtr hCursor;
    public IntPtr hbrBackground;
    public string lpszMenuName;
    public string lpszClassName;
    public IntPtr hIconSm;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct COPYDATASTRUCT {
    public IntPtr dwData;
    public int cbData;
    public IntPtr lpData;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct MSG {
    public IntPtr hwnd;
    public uint message;
    public IntPtr wParam;
    public IntPtr lParam;
    public uint time;
    public int ptX;
    public int ptY;
  }

  delegate IntPtr WndProcDelegate(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern ushort RegisterClassEx(ref WNDCLASSEX lpwcx);

  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateWindowEx(
    uint exStyle, string cls, string title, uint style,
    int x, int y, int w, int h,
    IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param
  );

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  static extern IntPtr DefWindowProc(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

  [DllImport("user32.dll")]
  static extern bool DestroyWindow(IntPtr hWnd);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  static extern bool UnregisterClass(string cls, IntPtr inst);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  static extern bool PeekMessage(out MSG lpMsg, IntPtr hWnd, uint min, uint max, uint remove);

  [DllImport("user32.dll")]
  static extern bool TranslateMessage(ref MSG lpMsg);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  static extern IntPtr DispatchMessage(ref MSG lpMsg);

  [DllImport("user32.dll")]
  static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);

  [DllImport("user32.dll")]
  static extern bool AllowSetForegroundWindow(uint pid);

  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr SendMessageTimeout(
    IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam,
    uint fuFlags, uint uTimeout, out IntPtr lpdwResult
  );

  [DllImport("user32.dll", SetLastError = true)]
  static extern uint MsgWaitForMultipleObjectsEx(
    uint nCount, IntPtr[] pHandles, uint dwMilliseconds, uint dwWakeMask, uint dwFlags
  );

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  static extern IntPtr GetModuleHandle(string name);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);

  [DllImport("kernel32.dll")]
  static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr hObject);

  static string sDreamDir;
  static WndProcDelegate sProcRef;

  static void Log(string msg) {
    Console.Out.WriteLine(msg);
    Console.Out.Flush();
  }

  static string SummarizeCopyData(IntPtr lParam) {
    try {
      var cds = (COPYDATASTRUCT)Marshal.PtrToStructure(lParam, typeof(COPYDATASTRUCT));
      if (cds.cbData <= 0 || cds.lpData == IntPtr.Zero) return "(empty)";
      int maxBytes = Math.Min(cds.cbData, 4096);
      byte[] buf = new byte[maxBytes];
      Marshal.Copy(cds.lpData, buf, 0, maxBytes);
      string raw = Encoding.Unicode.GetString(buf).Replace("\0", " ").Trim();
      // Redact sensitive OAuth/query token values (e.g. codex://auth?code=...&token=...) while preserving safe toast tags
      raw = Regex.Replace(
        raw,
        @"([?&](?:code|token|access_token|id_token|refresh_token|state|key|secret|password)=)[^&\s""]+",
        "$1<redacted>",
        RegexOptions.IgnoreCase
      );
      if (raw.Length > 200) raw = "..." + raw.Substring(raw.Length - 200);
      return raw;
    } catch {
      return "(unreadable)";
    }
  }

  static IntPtr FindDreamMessageWindow(int maxWaitMs) {
    IntPtr msgParent = new IntPtr(HWND_MESSAGE);
    IntPtr h = FindWindowEx(msgParent, IntPtr.Zero, "Chrome_MessageWindow", sDreamDir);
    if (h != IntPtr.Zero || maxWaitMs <= 0) return h;
    int waited = 0;
    while (waited < maxWaitMs) {
      Thread.Sleep(80);
      waited += 80;
      h = FindWindowEx(msgParent, IntPtr.Zero, "Chrome_MessageWindow", sDreamDir);
      if (h != IntPtr.Zero) return h;
    }
    return IntPtr.Zero;
  }

  static IntPtr WndProc(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam) {
    if (msg == WM_COPYDATA) {
      string summary = SummarizeCopyData(lParam);
      // Total synchronous budget <= 3300ms (800ms lookup + 2500ms forward), safely below Windows' 5000ms HungAppTimeout
      IntPtr dreamHwnd = FindDreamMessageWindow(800);
      if (dreamHwnd != IntPtr.Zero) {
        uint dreamPid = 0;
        GetWindowThreadProcessId(dreamHwnd, out dreamPid);
        if (dreamPid != 0) AllowSetForegroundWindow(dreamPid);
        IntPtr fwdResult = IntPtr.Zero;
        IntPtr sendOk = SendMessageTimeout(
          dreamHwnd, WM_COPYDATA, hWnd, lParam, SMTO_ABORTIFHUNG, 2500, out fwdResult
        );
        Log(string.Format(
          "[BRIDGE] FORWARDED dreamPid={0} sendOk={1} fwdResult={2} payload={3}",
          dreamPid, sendOk.ToInt64(), fwdResult.ToInt64(), summary
        ));
        return (sendOk != IntPtr.Zero && fwdResult != IntPtr.Zero) ? fwdResult : new IntPtr(1);
      }
      Log(string.Format("[BRIDGE] SWALLOWED (dream window mid-relaunch) payload={0}", summary));
      return new IntPtr(1);
    }
    return DefWindowProc(hWnd, msg, wParam, lParam);
  }

  static void DrainMessages() {
    MSG m;
    while (PeekMessage(out m, IntPtr.Zero, 0, 0, PM_REMOVE)) {
      TranslateMessage(ref m);
      DispatchMessage(ref m);
    }
  }

  static bool IsParentDead(IntPtr parentHandle) {
    return WaitForSingleObject(parentHandle, 0) == WAIT_OBJECT_0;
  }

  public static int Run(string defaultDir, string dreamDir, int parentPid) {
    string normDefault = Path.GetFullPath(defaultDir).TrimEnd('\\', '/');
    string normDream = Path.GetFullPath(dreamDir).TrimEnd('\\', '/');
    if (string.Equals(normDefault, normDream, StringComparison.OrdinalIgnoreCase)) {
      Log("[BRIDGE] SKIP: defaultDir equals dreamDir");
      return 0;
    }
    sDreamDir = normDream;

    IntPtr parentHandle = OpenProcess(SYNCHRONIZE, false, parentPid);
    if (parentHandle == IntPtr.Zero) {
      Log("[BRIDGE] EXIT: parent process unavailable");
      return 0;
    }

    try {
      Directory.CreateDirectory(normDefault);
      string lockPath = Path.Combine(normDefault, "lockfile");
      FileStream lockStream = null;
      bool loggedStandby = false;

      // Politely acquire lockfile; catch BOTH IOException (SHARING_VIOLATION) and
      // UnauthorizedAccessException (NTFS STATUS_DELETE_PENDING when official Codex closes DELETE_ON_CLOSE lockfile)
      while (lockStream == null) {
        if (IsParentDead(parentHandle)) return 0;
        try {
          lockStream = new FileStream(lockPath, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
        } catch (IOException) {
          if (!loggedStandby) {
            loggedStandby = true;
            Log("[BRIDGE] STANDBY: default Codex profile currently locked by another Codex instance");
          }
          if (WaitForSingleObject(parentHandle, 1500) == WAIT_OBJECT_0) return 0;
        } catch (UnauthorizedAccessException) {
          if (!loggedStandby) {
            loggedStandby = true;
            Log("[BRIDGE] STANDBY: default Codex profile lockfile busy (delete-pending); retrying");
          }
          if (WaitForSingleObject(parentHandle, 500) == WAIT_OBJECT_0) return 0;
        }
      }

      IntPtr hInst = GetModuleHandle(null);
      IntPtr hwnd = IntPtr.Zero;
      bool classRegistered = false;
      try {
        sProcRef = new WndProcDelegate(WndProc);
        var wc = new WNDCLASSEX();
        wc.cbSize = (uint)Marshal.SizeOf(typeof(WNDCLASSEX));
        wc.lpfnWndProc = Marshal.GetFunctionPointerForDelegate(sProcRef);
        wc.hInstance = hInst;
        wc.lpszClassName = "Chrome_MessageWindow";
        if (RegisterClassEx(ref wc) != 0) {
          classRegistered = true;
        }
        hwnd = CreateWindowEx(
          0, "Chrome_MessageWindow", normDefault, 0,
          0, 0, 0, 0, new IntPtr(HWND_MESSAGE), IntPtr.Zero, hInst, IntPtr.Zero
        );
        if (hwnd == IntPtr.Zero) {
          Log("[BRIDGE] ERROR: CreateWindowEx failed err=" + Marshal.GetLastWin32Error());
          return 1;
        }

        Log(string.Format("[BRIDGE] ACTIVE: {0} -> {1}", normDefault, normDream));

        IntPtr[] handles = new IntPtr[] { parentHandle };
        DrainMessages();
        while (true) {
          uint waitRes = MsgWaitForMultipleObjectsEx(1, handles, 2000, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
          if (waitRes == WAIT_OBJECT_0) {
            break; // Parent launcher exited
          }
          if (waitRes == WAIT_FAILED) {
            Log("[BRIDGE] WARN: MsgWaitForMultipleObjectsEx failed err=" + Marshal.GetLastWin32Error());
            break;
          }
          DrainMessages();
          if (IsParentDead(parentHandle)) break;
        }
      } finally {
        if (hwnd != IntPtr.Zero) DestroyWindow(hwnd);
        if (classRegistered) UnregisterClass("Chrome_MessageWindow", hInst);
        if (lockStream != null) lockStream.Dispose();
        Log("[BRIDGE] STOPPED");
      }
      return 0;
    } finally {
      CloseHandle(parentHandle);
    }
  }
}
'@

Add-Type -TypeDefinition $cs
$ec = [CodexSingletonBridge]::Run($DefaultUserDataDir, $DreamUserDataDir, $ParentPid)
exit $ec

"""Read-only Win32 window metadata for isolated and live rendering checks."""
import ctypes, json, sys
from ctypes import wintypes

api = ctypes.WinDLL('user32', use_last_error=True)
api.GetWindowLongPtrW.argtypes = [wintypes.HWND, ctypes.c_int]
api.GetWindowLongPtrW.restype = ctypes.c_ssize_t
api.GetForegroundWindow.restype = wintypes.HWND
api.IsWindowVisible.argtypes = [wintypes.HWND]
api.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
api.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
api.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
api.SetThreadDpiAwarenessContext.argtypes = [wintypes.HANDLE]
api.SetThreadDpiAwarenessContext.restype = wintypes.HANDLE
api.SetThreadDpiAwarenessContext(ctypes.c_void_p(-4))

def client_bounds(handle):
    # Match WindowApi.cs. Electron DIP rectangles round outwards at
    # fractional scale factors, losing the physical client width and height.
    api.GetClientRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
    api.ClientToScreen.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.POINT)]
    rect, origin = wintypes.RECT(), wintypes.POINT()
    if not api.GetClientRect(handle, ctypes.byref(rect)) or not api.ClientToScreen(handle, ctypes.byref(origin)):
        raise RuntimeError('Cannot measure the isolated fixture client area')
    return dict(x=origin.x, y=origin.y, width=rect.right-rect.left, height=rect.bottom-rect.top)

def probe(handle):
    rect, pid = wintypes.RECT(), wintypes.DWORD()
    api.GetWindowRect(handle, ctypes.byref(rect))
    api.GetWindowThreadProcessId(handle, ctypes.byref(pid))
    style = api.GetWindowLongPtrW(handle, -20) & 0xffffffff
    return dict(handle=str(handle), pid=pid.value, visible=bool(api.IsWindowVisible(handle)),
                exStyle=hex(style), toolWindow=bool(style & 0x80), noActivate=bool(style & 0x08000000),
                transparent=bool(style & 0x20), layered=bool(style & 0x80000), appWindow=bool(style & 0x40000),
                foreground=str(api.GetForegroundWindow() or 0), bounds=[rect.left,rect.top,rect.right-rect.left,rect.bottom-rect.top])

if sys.argv[1:] and sys.argv[1] == '--terminals':
    windows = []
    callback_type = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    @callback_type
    def visit(handle, _):
        if api.IsWindowVisible(handle):
            name = ctypes.create_unicode_buffer(256)
            api.GetClassNameW(handle, name, 256)
            if name.value in ('ConsoleWindowClass', 'CASCADIA_HOSTING_WINDOW_CLASS', 'PseudoConsoleWindow'):
                windows.append(dict(probe(handle), windowClass=name.value))
        return True
    api.EnumWindows(visit, 0)
    print(json.dumps(windows))
elif sys.argv[1:] and sys.argv[1] == '--client-stream':
    target, expected = map(int, sys.argv[2:])
    # One helper for the full move/resize trace. EOF on the parent pipe
    # ends the probe even if the test runner exits unexpectedly.
    for _ in sys.stdin:
        pid = wintypes.DWORD()
        api.GetWindowThreadProcessId(target, ctypes.byref(pid))
        if pid.value != expected:
            raise RuntimeError('Client bounds fixture PID mismatch')
        print(json.dumps(client_bounds(target)), flush=True)
else:
    target = int(sys.argv[1])
    result = probe(target)
    if len(sys.argv) == 4:
        api.WindowFromPoint.argtypes = [wintypes.POINT]
        api.WindowFromPoint.restype = wintypes.HWND
        api.GetAncestor.argtypes = [wintypes.HWND, wintypes.UINT]
        api.GetAncestor.restype = wintypes.HWND
        hit = api.WindowFromPoint(wintypes.POINT(int(sys.argv[2]), int(sys.argv[3])))
        result['ownsPoint'] = api.GetAncestor(hit, 2) == target
    print(json.dumps(result))

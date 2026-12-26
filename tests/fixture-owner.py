"""Attach/detach only the two explicit fixture HWND/PID pairs for an owner test."""
import ctypes, json, os, sys
from ctypes import wintypes
api = ctypes.WinDLL('user32', use_last_error=True)
api.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
api.SetWindowLongPtrW.argtypes = [wintypes.HWND, ctypes.c_int, ctypes.c_ssize_t]
api.SetWindowLongPtrW.restype = ctypes.c_ssize_t
api.GetWindow.argtypes = [wintypes.HWND, wintypes.UINT]
api.GetWindow.restype = wintypes.HWND
surface = sys.argv[1:2] == ['--prepare-surface']
host = sys.argv[1:2] == ['--prepare-host']
overlay, overlay_pid, owner, owner_pid = map(int, sys.argv[2:] if surface or host else sys.argv[1:])
for hwnd, expected in [(overlay, overlay_pid)] + ([(owner, owner_pid)] if owner else []):
    pid = wintypes.DWORD()
    api.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    if pid.value != expected: raise RuntimeError('Fixture identity mismatch')
if surface or host:
    # A Windows venv can insert a python.exe launcher between the probe
    # and Electron. Authenticate the actual HWND pair, not the launcher PID.
    flag = 'WHALE_SURFACE_AUDIT' if surface else 'WHALE_DESKTOP_TEST'
    expected_title = 'Whale isolated surface audit' if surface else '挂件渲染回归测试（自动关闭）'
    if os.environ.get(flag) != '1' or not owner or overlay == owner or (overlay_pid == owner_pid) != surface:
        raise RuntimeError('Not an isolated fixture pair')
    if api.GetWindow(overlay, 4) != owner:
        raise RuntimeError('Fixture owner mismatch')
    title = ctypes.create_unicode_buffer(128)
    api.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    api.GetWindowTextW(owner, title, len(title))
    if title.value != expected_title:
        raise RuntimeError('Unexpected fixture owner title')
    api.SetWindowPos.argtypes = [wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int,
                                 ctypes.c_int, ctypes.c_int, wintypes.UINT]
    api.GetWindowLongPtrW.argtypes = [wintypes.HWND, ctypes.c_int]
    api.GetWindowLongPtrW.restype = ctypes.c_ssize_t
    # Mirror the fixture's setAlwaysOnTop without changing focus or geometry.
    # Put the backdrop behind the widget. SWP_NOOWNERZORDER keeps the
    # second operation from demoting the newly positioned owner.
    for handle in (owner, overlay):
        if not api.SetWindowPos(handle, -1, 0, 0, 0, 0, 0x0213):
            raise ctypes.WinError(ctypes.get_last_error())
    print(json.dumps({'topmost': [bool(api.GetWindowLongPtrW(h, -20) & 8) for h in (owner, overlay)]}))
    sys.exit(0)
api.SetWindowLongPtrW(overlay, -8, owner)
dwm = ctypes.WinDLL('dwmapi')
dwm.DwmSetWindowAttribute.argtypes = [wintypes.HWND, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD]
disabled = ctypes.c_int(1)
assert dwm.DwmSetWindowAttribute(overlay, 3, ctypes.byref(disabled), ctypes.sizeof(disabled)) == 0
assert (api.GetWindow(overlay, 4) or 0) == owner
print(json.dumps({'owner': str(owner), 'overlay': str(overlay)}))

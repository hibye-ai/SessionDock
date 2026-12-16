"""Display-only preview/smoke of SessionDock's actual NativeProgress window.

Windows examples:
  python -B tests/update-progress-native-preview.py --check
  python -B tests/update-progress-native-preview.py --theme dark --phase apply
  python -B tests/update-progress-native-preview.py --theme light --phase failed

The numbers are synthetic display inputs. This does not check, install, approve,
restart or recover an update. A real staged update is a separate verification.
"""
import argparse
import importlib.util
import os
import sys
import time
from pathlib import Path


FIXTURES = {
    "waiting": (None, None),
    "validate": (1, 3),
    "apply": (2, 3),
    "restart": (None, None),
    "rollback": (None, None),
    "failed": ("synthetic-details-not-for-display", None),
    "success": (None, None),
}


def import_helper():
    path = Path(__file__).resolve().parents[1] / "assets" / "automation" / "update_helper.py"
    spec = importlib.util.spec_from_file_location("sessiondock_native_ui_test_helper", path)
    if spec is None or spec.loader is None:
        raise RuntimeError("Cannot load the checked-out update display module")
    helper = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = helper
    spec.loader.exec_module(helper)
    return helper


def wait_until(predicate, message, seconds=6):
    deadline = time.monotonic() + seconds
    while not predicate():
        if time.monotonic() >= deadline:
            raise AssertionError(message)
        time.sleep(0.025)


def show_phase(ui, phase):
    completed, total = FIXTURES[phase]
    ui.update(phase, completed, total)
    wait_until(lambda: ui.phase == phase and (phase == "failed" or (
        ui.completed == completed and ui.total == total
    )), "The native window did not consume the " + phase + " display input")


def read_error_edit(window):
    # Only inspect child controls of the synthetic window created here.
    import ctypes
    from ctypes import wintypes as w

    user = ctypes.WinDLL("user32", use_last_error=True)
    callback_type = ctypes.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
    user.EnumChildWindows.argtypes = [w.HWND, callback_type, w.LPARAM]
    user.EnumChildWindows.restype = w.BOOL
    user.GetClassNameW.argtypes = [w.HWND, w.LPWSTR, ctypes.c_int]
    user.GetClassNameW.restype = ctypes.c_int
    user.GetWindowTextW.argtypes = [w.HWND, w.LPWSTR, ctypes.c_int]
    user.GetWindowTextW.restype = ctypes.c_int
    user.GetWindowLongW.argtypes = [w.HWND, ctypes.c_int]
    user.GetWindowLongW.restype = w.LONG
    edits = []

    @callback_type
    def visit(child, _data):
        name = ctypes.create_unicode_buffer(128)
        if user.GetClassNameW(child, name, len(name)) and name.value.lower() == "edit":
            value = ctypes.create_unicode_buffer(4096)
            user.GetWindowTextW(child, value, len(value))
            edits.append((value.value, user.GetWindowLongW(child, -16)))
        return True

    user.EnumChildWindows(window, visit, 0)
    return edits


def run(helper, theme, check, phase, seconds):
    ui = helper.NativeProgress(theme=theme, hidden=check)
    try:
        if not ui.ready.wait(5) or not ui.hwnd:
            raise AssertionError("The native progress window did not open")
        if check:
            for sample in ("waiting", "validate", "apply", "restart", "rollback", "failed"):
                show_phase(ui, sample)
            entries = []
            def error_written():
                entries[:] = [(value, style) for value, style in read_error_edit(ui.hwnd) if value]
                return bool(entries)

            wait_until(error_written, "No readable error was presented in the update window")
            for text, style in entries:
                if "synthetic-details-not-for-display" in text:
                    raise AssertionError("Untrusted error details appeared in the native window")
                if not (style & 0x0800 and style & 0x0004):
                    raise AssertionError("The update error control must be read-only and multiline")

            show_phase(ui, "success")
            ui.thread.join(5)
            if ui.thread.is_alive() or ui.hwnd:
                raise AssertionError("The completed display did not close itself")
        else:
            show_phase(ui, phase)
            print("Display-only preview (%s/%s). Capture this SessionDock window now." % (theme, phase), flush=True)
            # Completion keeps the real product's automatic close policy.
            ui.thread.join(seconds)
    finally:
        ui.close()
        ui.thread.join(5)
        if ui.thread.is_alive() or ui.hwnd:
            raise AssertionError("The preview window failed to close")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Run hidden Win32 display checks in both themes.")
    parser.add_argument("--theme", choices=("dark", "light"), default="dark")
    parser.add_argument("--phase", choices=FIXTURES, default="apply")
    parser.add_argument("--seconds", type=int, default=12)
    args = parser.parse_args()
    if not 1 <= args.seconds <= 120:
        parser.error("--seconds must be between 1 and 120")
    if os.name != "nt":
        if args.check:
            parser.exit(2, "Windows is required; the native display check did not run.\n")
        print("SKIP: Windows is required for the native display preview.")
        return
    helper = import_helper()
    for theme in ("dark", "light") if args.check else (args.theme,):
        run(helper, theme, args.check, args.phase, args.seconds)
        if args.check:
            print("Native display checks passed (%s)." % theme)


if __name__ == "__main__":
    main()

# PyInstaller recipe for a single-file, windowed FSTrack.exe.
# Build from the repo root:  pyinstaller packaging/fstrack.spec
# (Must be built on Windows to get a Windows .exe.)

import re

from PyInstaller.utils.hooks import collect_all, collect_submodules

ROOT = SPECPATH + "/.."
VERSION = re.search(r'__version__ = "([^"]+)"', open(ROOT + "/fstrack/__init__.py").read()).group(1)

datas = [(ROOT + "/fstrack/static", "fstrack/static")]
binaries = []
# uvicorn picks its event loop / protocol implementations by dynamic import.
hiddenimports = collect_submodules("uvicorn") + collect_submodules("websockets")

# Windows only: SimConnect.dll for MSFS, and pywebview + its .NET bridge for the app window.
for pkg in ("SimConnect", "webview", "clr_loader", "pythonnet"):
    try:
        d, b, h = collect_all(pkg)
        datas += d
        binaries += b
        hiddenimports += h
    except Exception:
        pass

a = Analysis(
    [ROOT + "/packaging/fstrack_launcher.py"],
    pathex=[ROOT],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    excludes=["tkinter", "pytest"],
)
pyz = PYZ(a.pure)

version_info = None
try:
    from PyInstaller.utils.win32.versioninfo import (
        FixedFileInfo, StringFileInfo, StringStruct, StringTable, VarFileInfo, VarStruct, VSVersionInfo,
    )

    nums = tuple(int(x) for x in (VERSION.split(".") + ["0", "0", "0"])[:4])
    version_info = VSVersionInfo(
        ffi=FixedFileInfo(filevers=nums, prodvers=nums),
        kids=[
            StringFileInfo([StringTable("040904B0", [
                StringStruct("ProductName", "FSTrack"),
                StringStruct("FileDescription", "FSTrack - flight tracker for MSFS and X-Plane"),
                StringStruct("FileVersion", VERSION),
                StringStruct("ProductVersion", VERSION),
                StringStruct("OriginalFilename", "FSTrack.exe"),
                StringStruct("InternalName", "FSTrack"),
            ])]),
            VarFileInfo([VarStruct("Translation", [1033, 1200])]),
        ],
    )
except Exception:
    pass

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    name="FSTrack",
    console=False,  # a desktop app: no console window. Logs go to %LOCALAPPDATA%\FSTrack\fstrack.log
    icon=ROOT + "/packaging/fstrack.ico",
    version=version_info,
    upx=False,
)

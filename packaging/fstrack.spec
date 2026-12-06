# PyInstaller recipe for a single-file FSTrack.exe.
# Build from the repo root:  pyinstaller packaging/fstrack.spec
# (Must be built on Windows to get a Windows .exe.)

from PyInstaller.utils.hooks import collect_all, collect_submodules

ROOT = SPECPATH + "/.."

datas = [(ROOT + "/fstrack/static", "fstrack/static")]
binaries = []
# uvicorn picks its event loop / protocol implementations by dynamic import.
hiddenimports = collect_submodules("uvicorn") + collect_submodules("websockets")

try:  # Windows only: the SimConnect package ships SimConnect.dll as package data.
    d, b, h = collect_all("SimConnect")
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
exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    name="FSTrack",
    console=True,  # the console window shows status; closing it stops FSTrack
    upx=False,
)

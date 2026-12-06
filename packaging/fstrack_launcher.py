"""Entry point PyInstaller freezes into FSTrack.exe."""

import multiprocessing

from fstrack.__main__ import main

if __name__ == "__main__":
    multiprocessing.freeze_support()
    main()

"""Back up the logbook to one file, and put it back.

A backup is a copy of logbook.db: every flight with its track and flight plan, and the hangar. It can
also be dropped into the data folder by hand. Restoring replaces the whole logbook, so:

- the file is checked first, and what's in it is shown before anything changes (look_at);
- a copy of the logbook as it was goes into the "backups" folder next to it;
- it happens in one transaction: all of it, or nothing.

The rows are copied into FSTrack's own tables rather than swapping the files. That way a backup from an
older FSTrack gets the newer columns, and nothing but plain values comes out of a file that could be
from anywhere.
"""

from __future__ import annotations

import logging
import sqlite3
import time
from pathlib import Path

from .logbook import Logbook

log = logging.getLogger(__name__)

TABLES = ("flights", "track", "plans", "hangar", "hangar_corrections")  # flights first: tracks belong to them
KEEP_COPIES = 5  # logbooks kept from before a restore


class BackupError(ValueError):
    """The file can't be restored; the message is for the user."""


def save_copy(logbook: Logbook, path: Path) -> None:
    """A complete copy of the logbook, also while a flight is being logged."""
    path.parent.mkdir(parents=True, exist_ok=True)
    out = sqlite3.connect(str(path))
    try:
        with logbook.lock:
            logbook.db.commit()
            logbook.db.backup(out)
    finally:
        out.close()


def _columns(db: sqlite3.Connection, schema: str, table: str) -> dict[str, str]:
    return {r[1]: r[2].upper() for r in db.execute(f"PRAGMA {schema}.table_info({table})")}


def look_at(path: Path) -> dict:
    """What's in a backup: {"flights", "first", "last"}. Raises BackupError if it isn't a whole one."""
    db = None
    try:
        with path.open("rb") as f:
            if f.read(16) != b"SQLite format 3\0":
                raise BackupError("That isn't an FSTrack logbook backup.")
        db = sqlite3.connect(str(path))
        db.execute("PRAGMA trusted_schema = OFF")
        if db.execute("PRAGMA quick_check(1)").fetchone()[0] != "ok":
            raise BackupError("That backup is damaged.")
        real = {name for name, sql in db.execute("SELECT name, sql FROM sqlite_master WHERE type = 'table'")
                if not (sql or "").upper().startswith("CREATE VIRTUAL")}
        others = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type = 'view'")}
        if not {"flights", "track"} <= real or others & set(TABLES) or (set(TABLES) & _names(db)) - real:
            raise BackupError("That isn't an FSTrack logbook backup.")
        if not {"id", "status", "sim", "block_off", "takeoff"} <= set(_columns(db, "main", "flights")):
            raise BackupError("That isn't an FSTrack logbook backup.")
        n, first, last = db.execute(
            "SELECT COUNT(*), MIN(COALESCE(block_off, takeoff)), MAX(COALESCE(block_off, takeoff)) FROM flights").fetchone()
        number = (int, float)
        return {"flights": n, "first": first if isinstance(first, number) else None,
                "last": last if isinstance(last, number) else None}
    except sqlite3.DatabaseError as exc:
        raise BackupError("That backup is damaged.") from exc
    finally:
        if db is not None:
            db.close()


def _names(db: sqlite3.Connection) -> set[str]:
    return {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')")}


def _value(col: str, typ: str) -> str:
    """SQL for a column's value if it's of the kind it should be, else NULL."""
    kinds = "'text'" if typ.startswith("TEXT") else "'integer', 'real'"
    return f"CASE WHEN typeof({col}) IN ({kinds}) THEN {col} END"


def restore(logbook: Logbook, path: Path, copies: Path | None) -> dict:
    """Replace the logbook with the backup. `copies` is the folder for the copy of it as it was."""
    found = look_at(path)
    saved = None
    if copies is not None:
        saved = copies / time.strftime("logbook before restore %Y-%m-%d %H%M%S.db")
        try:
            save_copy(logbook, saved)
        except (sqlite3.Error, OSError) as exc:
            log.warning("Couldn't keep a copy of the logbook: %s", exc)
            raise BackupError("Couldn't keep a copy of your logbook first (is the disk full?). Nothing was changed.") from exc
        for old in sorted(copies.glob("logbook before restore *.db"))[:-KEEP_COPIES]:
            old.unlink(missing_ok=True)
    db = logbook.db
    with logbook.lock:
        db.commit()
        # Checked with the lock held: the tracker can't start one until this is over.
        if db.execute("SELECT 1 FROM main.flights WHERE status = 'active'").fetchone():
            raise BackupError("A flight is in progress. Restore the backup when it's over.")
        db.execute("ATTACH DATABASE ? AS backup", (str(path),))
        try:
            with db:  # commits, or puts everything back if anything goes wrong
                have = {r[0] for r in db.execute("SELECT name FROM backup.sqlite_master WHERE type = 'table'")}
                for table in reversed(TABLES):
                    db.execute(f"DELETE FROM main.{table}")
                for table in TABLES:
                    if table not in have:
                        continue  # from before FSTrack had it
                    ours, theirs = _columns(db, "main", table), _columns(db, "backup", table)
                    cols = [c for c in ours if c in theirs]
                    where = {"track": " WHERE flight_id IN (SELECT id FROM main.flights)",
                             "plans": " WHERE json_valid(summary)"}.get(table, "")
                    db.execute(f"INSERT INTO main.{table} ({', '.join(cols)}) "
                               f"SELECT {', '.join(_value(c, ours[c]) for c in cols)} FROM backup.{table}{where}")
                # Made during a flight: that flight ended there, as far as this logbook knows.
                db.execute("DELETE FROM main.flights WHERE status = 'active' AND takeoff IS NULL")
                db.execute("UPDATE main.flights SET status = 'incomplete', notes = 'ended: backed up during the flight' "
                           "WHERE status = 'active'")
                count = db.execute("SELECT COUNT(*) FROM main.flights").fetchone()[0]
        except sqlite3.Error as exc:
            log.warning("Couldn't restore the logbook: %s", exc)
            raise BackupError("That backup couldn't be restored. Your logbook hasn't changed.") from exc
        finally:
            db.execute("DETACH DATABASE backup")
    log.info("Logbook restored: %d flights (the one before is in %s)", count, saved)
    return {**found, "flights": count, "copy": saved.name if saved else None}

"""The hangar: your aircraft, each a type and a registration.

Every aircraft in the logbook is in the hangar by itself. This adds the ones you put in before flying
them, names for them, and corrections. Correcting an aircraft changes the flights logged in it, and can
be remembered, so that the next flight the sim reports under the old name is logged under the new one.
"""

from __future__ import annotations

import time

from .logbook import Logbook

ANY = "*"  # in a remembered correction: every registration of that type
SCHEMA = """
CREATE TABLE IF NOT EXISTS hangar (
    aircraft TEXT NOT NULL, registration TEXT NOT NULL DEFAULT '',
    name TEXT, added REAL,
    PRIMARY KEY (aircraft, registration)
);
CREATE TABLE IF NOT EXISTS hangar_corrections (
    aircraft TEXT NOT NULL, registration TEXT NOT NULL,        -- as the sim reports it
    to_aircraft TEXT NOT NULL, to_registration TEXT NOT NULL,  -- as it's logged
    PRIMARY KEY (aircraft, registration)
);
"""
TYPE_IS = "TRIM(COALESCE(aircraft, '')) = ?"
REG_IS = "UPPER(TRIM(COALESCE(registration, ''))) = ?"
Key = tuple[str, str]


class HangarError(ValueError):
    """Something about the request is wrong; the message is for the user."""


class AlreadyThere(HangarError):
    """Another aircraft has that type and registration already."""


def clean_type(v) -> str:
    s = " ".join(str(v or "").split())[:64]
    return s.upper() if 2 <= len(s) <= 4 and s.isalnum() else s  # an ICAO type code


def clean_reg(v) -> str:
    s = "".join(str(v or "").split()).upper()[:12]
    return "" if s == ANY else s


class Hangar:
    def __init__(self, logbook: Logbook):
        self.logbook = logbook
        with logbook.lock:
            logbook.db.executescript(SCHEMA)
            logbook.db.commit()
            self._load()

    def reload(self) -> None:
        """After the logbook was replaced (a backup restored)."""
        with self.logbook.lock:
            self._load()

    def _load(self) -> None:
        rows = self.logbook.db.execute("SELECT * FROM hangar_corrections").fetchall()
        self._fix: dict[Key, Key] = {(r[0], r[1]): (r[2], r[3]) for r in rows}

    # ------------------------------------------------------------- reading
    def resolve(self, aircraft: str | None, registration: str | None) -> Key:
        """How to log what the sim reports: corrected, if you've corrected it before."""
        key = ((aircraft or "").strip(), clean_reg(registration))
        fix = self._fix
        if key in fix:
            return fix[key]
        if (key[0], ANY) in fix:
            key = (fix[key[0], ANY][0], key[1])
            return fix.get(key, key)
        return key

    def list(self) -> list[dict]:
        """Every aircraft, flown or added, with how many flights it has in the logbook."""
        with self.logbook.lock:
            flown = self.logbook.db.execute(
                "SELECT TRIM(COALESCE(aircraft, '')), UPPER(TRIM(COALESCE(registration, ''))), COUNT(*) "
                "FROM flights GROUP BY 1, 2").fetchall()
            added = self.logbook.db.execute("SELECT aircraft, registration, name FROM hangar").fetchall()
        out = {(a, r): {"aircraft": a, "registration": r, "name": None, "flights": n} for a, r, n in flown}
        for a, r, name in added:
            out.setdefault((a, r), {"aircraft": a, "registration": r, "name": None, "flights": 0})["name"] = name
        return sorted(out.values(), key=lambda x: (x["aircraft"], x["registration"]))

    def detect(self, aircraft: str | None, registration: str | None, known: list[dict] | None = None) -> Key:
        """The best guess at which aircraft an imported flight was in: a correction made before, else the
        one in the hangar with that registration, else just what the file says."""
        key = self.resolve(clean_type(aircraft), registration)
        if key[1]:
            same = {x["aircraft"] for x in (self.list() if known is None else known)
                    if x["registration"] == key[1] and x["aircraft"]}
            if len(same) == 1:
                return same.pop(), key[1]
        return key

    # ------------------------------------------------------------- changing
    def add(self, aircraft, registration="", name=None) -> dict:
        key = (clean_type(aircraft), clean_reg(registration))
        if not key[0]:
            raise HangarError("Enter the type of aircraft.")
        if any((x["aircraft"], x["registration"]) == key for x in self.list()):
            raise AlreadyThere(f"{' '.join(filter(None, key))} is already in your hangar.")
        with self.logbook.lock, self.logbook.db:
            self._store(key, name)
            self._is_itself(key)
        self._load_locked()
        return self._one(key)

    def edit(self, old_aircraft, old_registration, aircraft, registration=None, name=None,
             remember: bool = True, merge: bool = False) -> dict:
        """Change an aircraft, and the flights logged in it. old_registration None: every aircraft of
        that type gets the new type and keeps its registration and name."""
        old_type, new_type = str(old_aircraft or "").strip(), clean_type(aircraft)
        if not new_type:
            raise HangarError("Enter the type of aircraft.")
        mine = [x for x in self.list() if x["aircraft"] == old_type
                and (old_registration is None or x["registration"] == clean_reg(old_registration))]
        if not mine:
            raise HangarError("That aircraft isn't in your hangar any more.")
        whole = old_registration is None
        moves = [((x["aircraft"], x["registration"]), (new_type, x["registration"] if whole else clean_reg(registration)),
                  x["name"] if whole else name) for x in mine]
        there = {(x["aircraft"], x["registration"]): x for x in self.list()}
        if not merge:
            for old, new, _ in moves:
                if old != new and new in there:
                    raise AlreadyThere(f"{' '.join(filter(None, new))} is already in your hangar.")
        db = self.logbook.db
        with self.logbook.lock, db:
            for old, new, nm in moves:
                if old != new:
                    from_sim = db.execute(
                        f"SELECT 1 FROM flights WHERE {TYPE_IS} AND {REG_IS} AND COALESCE(notes, '') NOT LIKE 'Imported%' LIMIT 1",
                        old).fetchone()
                    db.execute(f"UPDATE flights SET aircraft = ?, registration = ? WHERE {TYPE_IS} AND {REG_IS}",
                               (new[0], new[1] or None, *old))
                    db.execute("DELETE FROM hangar WHERE aircraft = ? AND registration = ?", old)
                    nm = nm or (there.get(new) or {}).get("name")
                    # What was corrected to the old one goes on to the new one.
                    db.execute("UPDATE hangar_corrections SET to_aircraft = ?, to_registration = ? "
                               "WHERE to_aircraft = ? AND to_registration = ?", (*new, *old))
                    self._is_itself(new)
                    if remember and from_sim and old[0]:
                        self._correct(old, new)
                self._store(new, nm)
            if whole and remember and old_type and old_type != new_type:
                db.execute("UPDATE hangar_corrections SET to_aircraft = ? WHERE to_aircraft = ? AND registration = ?",
                           (new_type, old_type, ANY))
                db.execute("DELETE FROM hangar_corrections WHERE aircraft = ? AND registration = ?", (new_type, ANY))
                self._correct((old_type, ANY), (new_type, ANY))
        self._load_locked()
        return self._one(moves[0][1])

    def remove(self, aircraft, registration="") -> None:
        key = (str(aircraft or "").strip(), clean_reg(registration))
        x = self._one(key)
        if x is None:
            raise HangarError("That aircraft isn't in your hangar any more.")
        if x["flights"]:
            raise HangarError("This aircraft has flights in your logbook, so it stays in your hangar.")
        with self.logbook.lock, self.logbook.db:
            self.logbook.db.execute("DELETE FROM hangar WHERE aircraft = ? AND registration = ?", key)

    # ------------------------------------------------------------- inside (the lock is held)
    def _one(self, key: Key) -> dict | None:
        return next((x for x in self.list() if (x["aircraft"], x["registration"]) == key), None)

    def _load_locked(self) -> None:
        with self.logbook.lock:
            self._load()

    def _store(self, key: Key, name) -> None:
        self.logbook.db.execute(
            "INSERT INTO hangar (aircraft, registration, name, added) VALUES (?, ?, ?, ?) "
            "ON CONFLICT(aircraft, registration) DO UPDATE SET name = excluded.name",
            (*key, " ".join(str(name or "").split())[:60] or None, time.time()))

    def _correct(self, old: Key, new: Key) -> None:
        self.logbook.db.execute("INSERT OR REPLACE INTO hangar_corrections VALUES (?, ?, ?, ?)", (*old, *new))

    def _is_itself(self, key: Key) -> None:
        """The user says this one is right as it is: nothing corrects it, its whole type being corrected included."""
        db = self.logbook.db
        db.execute("DELETE FROM hangar_corrections WHERE aircraft = ? AND registration = ?", key)
        if db.execute("SELECT 1 FROM hangar_corrections WHERE aircraft = ? AND registration = ?", (key[0], ANY)).fetchone():
            self._correct(key, key)

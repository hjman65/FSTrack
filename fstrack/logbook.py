"""SQLite logbook: one row per flight plus its recorded track."""

from __future__ import annotations

import json
import sqlite3
import threading
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS flights (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    status TEXT NOT NULL,            -- active, complete, incomplete
    sim TEXT NOT NULL,
    aircraft TEXT,
    dep_ident TEXT, dep_name TEXT, dep_lat REAL, dep_lon REAL,
    arr_ident TEXT, arr_name TEXT, arr_lat REAL, arr_lon REAL,
    block_off REAL, takeoff REAL, landing REAL, block_on REAL,
    distance_nm REAL DEFAULT 0,
    max_alt_ft REAL DEFAULT 0,
    landing_vs_fpm REAL,
    landings INTEGER DEFAULT 0,
    notes TEXT
);
CREATE TABLE IF NOT EXISTS track (
    flight_id INTEGER NOT NULL REFERENCES flights(id) ON DELETE CASCADE,
    t REAL NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL,
    alt_ft REAL, gs_kt REAL, vs_fpm REAL, hdg REAL, on_ground INTEGER
);
CREATE INDEX IF NOT EXISTS track_flight ON track(flight_id, t);
CREATE TABLE IF NOT EXISTS plans (
    ofp_id TEXT PRIMARY KEY,
    saved REAL,
    summary TEXT NOT NULL,          -- JSON from simbrief.parse_ofp
    ofp_html TEXT
);
"""

# Columns added after the first release; added to existing logbooks on open.
MIGRATIONS = {
    "plan_id": "TEXT",
    "callsign": "TEXT",
    "fuel_off_kg": "REAL",
    "fuel_on_kg": "REAL",
    "landing_g": "REAL",
    "registration": "TEXT",
}

FLIGHT_FIELDS = (
    "status sim aircraft dep_ident dep_name dep_lat dep_lon arr_ident arr_name arr_lat arr_lon "
    "block_off takeoff landing block_on distance_nm max_alt_ft landing_vs_fpm landings notes "
    "plan_id callsign fuel_off_kg fuel_on_kg landing_g registration"
).split()


class Logbook:
    def __init__(self, path: Path | str):
        if isinstance(path, Path):
            path.parent.mkdir(parents=True, exist_ok=True)
        self.path = path if isinstance(path, Path) else None  # None: in memory only
        self.db = sqlite3.connect(str(path), check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.lock = threading.Lock()
        with self.lock:
            self.db.execute("PRAGMA foreign_keys = ON")
            self.db.executescript(SCHEMA)
            have = {r[1] for r in self.db.execute("PRAGMA table_info(flights)")}
            for col, typ in MIGRATIONS.items():
                if col not in have:
                    self.db.execute(f"ALTER TABLE flights ADD COLUMN {col} {typ}")
            # Flights still "active" were going when FSTrack last closed (an update, a restart, a
            # crash): the tracker picks the newest back up if the aircraft is still there.
            self.db.commit()

    def create_flight(self, **fields) -> int:
        cols = [k for k in fields if k in FLIGHT_FIELDS]
        with self.lock:
            cur = self.db.execute(
                f"INSERT INTO flights ({', '.join(cols)}) VALUES ({', '.join('?' for _ in cols)})",
                [fields[c] for c in cols],
            )
            self.db.commit()
            return int(cur.lastrowid)

    def update_flight(self, flight_id: int, **fields) -> None:
        cols = [k for k in fields if k in FLIGHT_FIELDS]
        if not cols:
            return
        with self.lock:
            self.db.execute(
                f"UPDATE flights SET {', '.join(f'{c} = ?' for c in cols)} WHERE id = ?",
                [fields[c] for c in cols] + [flight_id],
            )
            self.db.commit()

    def add_points(self, flight_id: int, points: list[tuple]) -> None:
        """points: (t, lat, lon, alt_ft, gs_kt, vs_fpm, hdg, on_ground)."""
        if not points:
            return
        with self.lock:
            self.db.executemany(
                "INSERT INTO track VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [(flight_id, *p) for p in points],
            )
            self.db.commit()

    def save_plan(self, plan: dict, html: str | None) -> None:
        with self.lock:
            self.db.execute(
                "INSERT INTO plans (ofp_id, saved, summary, ofp_html) VALUES (?, strftime('%s','now'), ?, ?) "
                "ON CONFLICT(ofp_id) DO UPDATE SET summary = excluded.summary, ofp_html = excluded.ofp_html",
                (plan["ofp_id"], json.dumps(plan), html),
            )
            self.db.commit()

    def get_plan(self, ofp_id: str) -> tuple[dict | None, str | None]:
        with self.lock:
            row = self.db.execute("SELECT summary, ofp_html FROM plans WHERE ofp_id = ?", (ofp_id,)).fetchone()
        return (json.loads(row[0]), row[1]) if row else (None, None)

    def unfinished(self) -> list[tuple[dict, tuple | None]]:
        """Flights left "active", newest first, each with its last logged point."""
        with self.lock:
            rows = self.db.execute("SELECT * FROM flights WHERE status = 'active' ORDER BY id DESC").fetchall()
            out = []
            for r in rows:
                last = self.db.execute(
                    "SELECT t, lat, lon, alt_ft, gs_kt, vs_fpm, hdg, on_ground FROM track WHERE flight_id = ? "
                    "ORDER BY t DESC LIMIT 1", (r["id"],)).fetchone()
                out.append((dict(r), tuple(last) if last else None))
        return out

    def delete_flight(self, flight_id: int) -> bool:
        with self.lock:
            cur = self.db.execute("DELETE FROM flights WHERE id = ?", (flight_id,))
            self.db.commit()
            return cur.rowcount > 0

    # Ended without being flown from one known airport to another: shown with "????" for the
    # airport FSTrack couldn't name, or marked incomplete. The flight in progress is never one.
    NOT_COMPLETE = "status != 'active' AND (status != 'complete' OR dep_ident IS NULL OR arr_ident IS NULL)"

    def count_not_complete(self) -> int:
        with self.lock:
            return self.db.execute(f"SELECT COUNT(*) FROM flights WHERE {self.NOT_COMPLETE}").fetchone()[0]

    def delete_not_complete(self) -> int:
        """Remove every flight that isn't complete (see NOT_COMPLETE). Returns how many went."""
        with self.lock:
            cur = self.db.execute(f"DELETE FROM flights WHERE {self.NOT_COMPLETE}")
            self.db.commit()
            return cur.rowcount

    def list_flights(self, limit: int = 500) -> list[dict]:
        with self.lock:
            rows = self.db.execute(
                "SELECT * FROM flights ORDER BY COALESCE(block_off, takeoff) DESC, id DESC LIMIT ?", (limit,)
            ).fetchall()
        return [dict(r) for r in rows]

    def get_flight(self, flight_id: int) -> dict | None:
        with self.lock:
            row = self.db.execute("SELECT * FROM flights WHERE id = ?", (flight_id,)).fetchone()
            if row is None:
                return None
            pts = self.db.execute(
                "SELECT t, lat, lon, alt_ft, gs_kt, vs_fpm, hdg, on_ground FROM track WHERE flight_id = ? ORDER BY t",
                (flight_id,),
            ).fetchall()
        out = dict(row)
        out["track"] = [list(p) for p in pts]
        out["plan"] = self.get_plan(out["plan_id"])[0] if out.get("plan_id") else None
        return out

    def export_geojson(self, flight_id: int) -> str | None:
        f = self.get_flight(flight_id)
        if f is None:
            return None
        coords = [[p[2], p[1], round((p[3] or 0) * 0.3048, 1)] for p in f.pop("track")]
        f.pop("plan", None)
        return json.dumps(
            {"type": "Feature", "properties": f, "geometry": {"type": "LineString", "coordinates": coords}}
        )

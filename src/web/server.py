#!/usr/bin/env python3
"""Battleship – browser + phone web server.

A dependency-free HTTP server (Python stdlib only) that hosts a two-player
Battleship game playable in any browser.  A player on a phone that is on the
*same Wi-Fi* as the host can join by opening the LAN link the host sees:

    http://<host-lan-ip>:<port>/?room=CODE

The host opens the same URL (or just ``http://localhost:<port>``) and creates a
game; the code is shared to the second player.  Two browser tabs on one machine
work too, which is handy for testing.

Game logic reuses the existing, well-tested terminal game modules
(``game.board`` / ``game.types``).  This server is the *authoritative* arbiter:
it holds both fleets, resolves every shot, and sends each client only the view
it is allowed to see (your own ships + your firing history on the enemy).

Usage:
    python3 src/web/server.py            # serve on :8000
    python3 src/web/server.py 8080       # choose a port
    PORT=9000 python3 src/web/server.py
"""
from __future__ import annotations

import json
import os
import random
import socket
import string
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

# --- Make the sibling 'game' package importable ---------------------------
_SRC = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))  # .../src
if _SRC not in sys.path:
    sys.path.insert(0, _SRC)

from game.types import BOARD_SIZE, FLEET, Orientation, Player, Ship  # noqa: E402

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(BASE_DIR, "static")

# Number of shots per turn (classic Milton Bradley: one shot, hit or miss).
SHOTS_PER_TURN = 1

# ---------------------------------------------------------------------------
# Room / game state
# ---------------------------------------------------------------------------


class Room:
    """A single two-player game."""

    def __init__(self, code: str, host_name: str):
        self.code = code
        self.phase = "lobby"          # lobby -> placing -> battle -> over
        self.names = [host_name, ""]
        self.online = [True, False]
        self.ready = [False, False]
        self.p = [Player(name=host_name), Player(name="")]
        # shots[i] = list of (row, col, result, ship_or_None) that player i
        # has fired at player (1 - i).
        self.shots: list[list] = [[], []]
        self.turn = 0
        self.winner = None
        self.log: list[str] = []
        self.lock = threading.Lock()

    # -- helpers ----------------------------------------------------------
    def add_log(self, msg: str) -> None:
        self.log.append(msg)
        if len(self.log) > 40:
            del self.log[:-40]

    def opponent(self, slot: int) -> int:
        return 1 - slot

    def snapshot(self, slot: int) -> dict:
        """Build the view that *only* this slot is allowed to see."""
        other = self.opponent(slot)
        me = self.p[slot]
        enemy = self.p[other]

        # Which of *my* cells the enemy has hit / sunk (from their shot log).
        my_hit_cells = {
            (r, c) for (r, c, res, _s) in self.shots[other]
            if res in ("hit", "sink")
        }
        own_grid = _own_grid(me, my_hit_cells)

        # My firing history on the enemy board (ships stay hidden).
        enemy_grid = [[ "water" for _ in range(BOARD_SIZE)]
                      for _ in range(BOARD_SIZE)]
        for (r, c, res, _s) in self.shots[slot]:
            if 0 <= r < BOARD_SIZE and 0 <= c < BOARD_SIZE:
                enemy_grid[r][c] = res if res in ("hit", "sink", "miss") else "water"

        return {
            "ok": True,
            "room": self.code,
            "slot": slot,
            "phase": self.phase,
            "names": self.names,
            "you": slot,
            "opponent": other,
            "opponent_name": self.names[other] or "Opponent",
            "opponent_online": self.online[other],
            "opponent_ready": self.ready[other],
            "you_ready": self.ready[slot],
            "turn": self.turn,
            "your_turn": self.phase == "battle" and self.turn == slot,
            "winner": self.winner,
            "log": list(self.log[-12:]),
            "own": own_grid,
            "enemy": enemy_grid,
            "own_fleet": [
                {"name": s.name, "length": s.length, "hits": s.hits,
                 "sunk": s.is_sunk}
                for s in me.ships
            ],
            "enemy_fleet": _enemy_fleet_status(enemy, self.shots[slot]),
        }


def _own_grid(player: Player, hit_cells: set) -> list:
    """Grid of MY board: water / ship / hit / sink (my ships always shown)."""
    grid = [["water"] * BOARD_SIZE for _ in range(BOARD_SIZE)]
    for ship in player.ships:
        for (r, c) in ship.cells:
            if ship.is_sunk:
                grid[r][c] = "sink"
            elif (r, c) in hit_cells:
                grid[r][c] = "hit"
            else:
                grid[r][c] = "ship"
    return grid


def _enemy_fleet_status(enemy: Player, my_shots: list) -> list:
    """Per-ship progress I've made against the enemy (sizes are public)."""
    out = []
    for ship in enemy.ships:
        hits = sum(
            1 for (r, c, res, _s) in my_shots
            if res in ("hit", "sink") and (r, c) in ship.cells
        )
        out.append({"name": ship.name, "length": ship.length,
                    "hits": hits, "sunk": hits >= ship.length})
    return out


# ---------------------------------------------------------------------------
# Global registry
# ---------------------------------------------------------------------------

_ROOMS: dict[str, Room] = {}
_ROOMS_LOCK = threading.Lock()


def gen_code() -> str:
    alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"  # no 0/O/1/I ambiguity
    while True:
        code = "".join(random.choice(alphabet) for _ in range(4))
        with _ROOMS_LOCK:
            if code not in _ROOMS:
                _ROOMS[code] = Room(code, "Host")
                return code


def get_room(code: str) -> Room | None:
    with _ROOMS_LOCK:
        return _ROOMS.get(code.upper())


def apply_fleet(player: Player, spec: list[dict]) -> bool:
    """Validate and apply a fleet placement with the classic no-touch rule.

    Accepts a *partial* fleet — any subset of the 5 ships, 0..5 — so the client
    can place ships one at a time and re-send the growing set on each tap.
    Ships may not overlap *and* may not touch, even diagonally, among the
    ships that are present.  The "all 5 ships must be present" rule is enforced
    separately, at ready-time (see ``_on_place``), not here.
    """
    wanted = {name: length for name, length in FLEET}
    seen: set[str] = set()

    player.ships.clear()
    player.board_occupied.clear()

    occupied: set[tuple[int, int]] = set()
    for item in spec:
        name = item.get("name", "")
        if name not in wanted:
            return False
        if name in seen:
            return False  # a ship placed twice is invalid
        seen.add(name)
        length = wanted[name]
        row = int(item.get("row", -1))
        col = int(item.get("col", -1))
        orient = Orientation(item.get("orientation", "horizontal"))
        ship = Ship(name, length, row, col, orient)
        for (r, c) in ship.cells:
            if not (0 <= r < BOARD_SIZE and 0 <= c < BOARD_SIZE):
                return False
            if (r, c) in occupied:
                return False
        # No touching: every 8-neighbour of every cell must be empty.
        for (r, c) in ship.cells:
            for dr in (-1, 0, 1):
                for dc in (-1, 0, 1):
                    nr, nc = r + dr, c + dc
                    if nr == r and nc == c:
                        continue
                    if 0 <= nr < BOARD_SIZE and 0 <= nc < BOARD_SIZE and (nr, nc) in occupied:
                        return False
        for (r, c) in ship.cells:
            occupied.add((r, c))
        player.ships.append(ship)
        player.board_occupied.update(ship.cells)

    return True


def random_fleet(spec_seed=None) -> list[dict]:
    """Return a valid, non-touching fleet as a list of placement specs.

    ``spec_seed`` is normally omitted, in which case a fresh entropy-seeded
    RNG is used so each "Random" click gives a different layout.  The whole
    fleet is attempted many times, and if (astronomically unlikely) it ever
    fails to fit, we fall back to a guaranteed-valid deterministic layout so
    "Random" can never report an invalid fleet.
    """
    rng = random.Random(spec_seed)
    for _attempt in range(1000):
        fleet = _try_random_fleet(rng)
        if fleet is not None:
            return fleet
    return _fallback_fleet()


def _try_random_fleet(rng) -> list[dict] | None:
    """Try once to lay a full random, non-touching fleet. Returns None if a
    ship could not be placed within its attempt budget."""
    occupied: set[tuple[int, int]] = set()

    def blocked(r: int, c: int) -> bool:
        for dr in (-1, 0, 1):
            for dc in (-1, 0, 1):
                nr, nc = r + dr, c + dc
                if 0 <= nr < BOARD_SIZE and 0 <= nc < BOARD_SIZE and (nr, nc) in occupied:
                    return True
        return False

    out = []
    for name, length in FLEET:
        placed = False
        for _ in range(500):
            orient = Orientation("horizontal" if rng.random() < 0.5 else "vertical")
            if orient == Orientation.HORIZONTAL:
                r = rng.randint(0, BOARD_SIZE - 1)
                c = rng.randint(0, BOARD_SIZE - length)
            else:
                r = rng.randint(0, BOARD_SIZE - length)
                c = rng.randint(0, BOARD_SIZE - 1)
            # Derive cells from the same Ship(...).cells the validator uses, so
            # the generator and apply_fleet can never disagree.
            ship = Ship(name, length, r, c, orient)
            cells = ship.cells
            ok = all(0 <= rr < BOARD_SIZE and 0 <= cc < BOARD_SIZE
                     for (rr, cc) in cells)
            if ok:
                for (rr, cc) in cells:
                    if blocked(rr, cc):
                        ok = False
                        break
            if ok:
                occupied.update(cells)
                out.append({"name": name, "length": length, "row": r, "col": c,
                           "orientation": orient.value})
                placed = True
                break
        if not placed:
            return None
    return out


def _fallback_fleet() -> list[dict]:
    """A guaranteed-valid, non-touching layout: each ship in its own row, with
    empty rows between ships so no two cells are ever adjacent."""
    rows = [0, 2, 4, 6, 8]
    specs = []
    for (name, length), row in zip(FLEET, rows):
        specs.append({"name": name, "length": length, "row": row, "col": 0,
                      "orientation": "horizontal"})
    return specs


# ---------------------------------------------------------------------------
# LAN discovery
# ---------------------------------------------------------------------------


def lan_ip() -> str:
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
    except OSError:
        ip = "127.0.0.1"
    finally:
        s.close()
    return ip


# ---------------------------------------------------------------------------
# HTTP handler
# ---------------------------------------------------------------------------


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "BattleshipWeb/1.0"

    # -- compact request logging ----------------------------------------
    # (un-silenced for now so we can *see* whether POST /api/create actually
    #  reaches the server; each line looks like:  "POST /api/create" 200)
    def log_message(self, fmt, *args):  # noqa: A002
        import sys

        sys.stderr.write("  " + (fmt % args) + "\n")
        sys.stderr.flush()

    # -- force every response to close the connection -------------------
    # With HTTP/1.1 keep-alive the browser reuses a socket for its next
    # request; a reset on that reused socket is exactly the "page loads but
    # POST /api/create says 'can't reach the server'" symptom, and it hit both
    # the phone and Safari.  Forcing ``Connection: close`` makes every request
    # use a fresh socket, which removes the whole failure class (and the
    # harmless "Connection reset by peer" keep-alive noise).  With 1-second
    # polling, fresh-per-request connections are perfectly fine.
    def end_headers(self):
        self.send_header("Connection", "close")
        self.close_connection = True
        super().end_headers()

    # -- response helpers -------------------------------------------------
    def _send_json(self, obj, code=200):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _send_file(self, path, content_type):
        try:
            with open(path, "rb") as fh:
                body = fh.read()
        except OSError:
            self.send_error(404, "Not found")
            return
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _read_body(self) -> dict:
        try:
            length = int(self.headers.get("Content-Length", 0) or 0)
        except ValueError:
            length = 0
        raw = self.rfile.read(length) if length else b""
        if not raw:
            return {}
        try:
            return json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            return {}

    # -- GET --------------------------------------------------------------
    def do_GET(self):
        try:
            parsed = urlparse(self.path)
            path = parsed.path
            qs = parse_qs(parsed.query)

            if path in ("/", "/index.html"):
                return self._send_file(
                    os.path.join(STATIC_DIR, "index.html"), "text/html; charset=utf-8")
            if path == "/style.css":
                return self._send_file(os.path.join(STATIC_DIR, "style.css"),
                                       "text/css; charset=utf-8")
            if path == "/app.js":
                return self._send_file(os.path.join(STATIC_DIR, "app.js"),
                                       "application/javascript; charset=utf-8")
            if path == "/favicon.ico":
                self.send_response(204)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return

            if path == "/api/lan":
                port = getattr(self.server, "port", 8000)
                ip = lan_ip()
                return self._send_json({
                    "ip": ip, "port": port,
                    "url": f"http://{ip}:{port}",
                })

            if path == "/api/info":
                code = (qs.get("room", [""])[0] or "").upper()
                room = get_room(code)
                if not room:
                    return self._send_json({"ok": False, "exists": False})
                with room.lock:
                    filled = sum(1 for i in range(2) if room.names[i])
                    return self._send_json({
                        "ok": True, "exists": True, "filled": filled,
                        "phase": room.phase,
                    })

            if path == "/api/state":
                code = (qs.get("room", [""])[0] or "").upper()
                slot = _int(qs.get("slot", ["-1"])[0])
                room = get_room(code)
                if not room:
                    return self._send_json({"ok": False, "exists": False})
                if slot not in (0, 1) or not room.names[slot]:
                    return self._send_json({"ok": False, "joined": False})
                with room.lock:
                    return self._send_json(room.snapshot(slot))

            self.send_error(404, "Not found")
        except Exception as exc:  # keep the server alive no matter what
            self.log_message("GET error: %s", exc)
            try:
                self._send_json({"ok": False, "error": str(exc)}, 500)
            except Exception:
                pass

    # -- POST -------------------------------------------------------------
    def do_POST(self):
        try:
            parsed = urlparse(self.path)
            path = parsed.path
            body = self._read_body()

            if path == "/api/create":
                return self._on_create(body)
            if path == "/api/join":
                return self._on_join(body)
            if path == "/api/leave":
                return self._on_leave(body)
            if path == "/api/place":
                return self._on_place(body)
            if path == "/api/ready":
                return self._on_ready(body)
            if path == "/api/fire":
                return self._on_fire(body)
            if path == "/api/again":
                return self._on_again(body)

            self.send_error(404, "Not found")
        except Exception as exc:
            self.log_message("POST error: %s", exc)
            try:
                self._send_json({"ok": False, "error": str(exc)}, 500)
            except Exception:
                pass

    # -- API handlers -----------------------------------------------------
    def _on_create(self, body):
        name = (body.get("name") or "Host").strip()[:16] or "Host"
        code = gen_code()
        room = get_room(code)
        with room.lock:
            room.names[0] = name
            room.p[0].name = name
        port = getattr(self.server, "port", 8000)
        ip = lan_ip()
        self._send_json({
            "ok": True, "code": code, "slot": 0,
            "url": f"http://{ip}:{port}/?room={code}",
        })

    def _on_join(self, body):
        code = (body.get("code") or "").upper().strip()
        name = (body.get("name") or "Player").strip()[:16] or "Player"
        room = get_room(code)
        if not room:
            return self._send_json({"ok": False, "error": "No game with that code."})
        with room.lock:
            if room.names[1]:
                return self._send_json({"ok": False, "error": "This game already has 2 players."})
            room.names[1] = name
            room.p[1].name = name
            room.online[1] = True
            if room.phase == "lobby":
                room.phase = "placing"
        self._send_json({"ok": True, "code": code, "slot": 1, "phase": "placing"})

    def _on_leave(self, body):
        code = (body.get("code") or "").upper()
        slot = _int(body.get("slot"))
        room = get_room(code)
        if not room or slot not in (0, 1):
            return self._send_json({"ok": True})
        with room.lock:
            room.online[slot] = False
        self._send_json({"ok": True})

    def _on_place(self, body):
        code = (body.get("code") or "").upper()
        slot = _int(body.get("slot"))
        room = get_room(code)
        if not room or slot not in (0, 1):
            return self._send_json({"ok": False, "error": "Bad room/slot"})
        spec = body.get("ships") or []
        do_random = bool(body.get("random"))
        do_clear = bool(body.get("clear"))
        with room.lock:
            if room.phase not in ("placing", "lobby"):
                return self._send_json({"ok": False, "error": "Not in placement phase."})
            if do_random:
                spec = random_fleet()
            elif do_clear:
                spec = []
            if spec:
                if not apply_fleet(room.p[slot], spec):
                    return self._send_json({
                        "ok": False,
                        "error": "Fleet invalid (overlap, out of bounds, or ships touching).",
                    })
            else:
                room.p[slot].reset()
                room.ready[slot] = False
            fleet = [{"name": s.name, "row": s.row, "col": s.col,
                      "orientation": s.orientation.value}
                     for s in room.p[slot].ships]
            if room.phase == "lobby":
                room.phase = "placing"
            # Honour an explicit ready toggle from the client.
            if "ready" in body:
                want = bool(body["ready"])
                if want:
                    if len(room.p[slot].ships) == len(FLEET):
                        room.ready[slot] = True
                        if room.ready[0] and room.ready[1]:
                            room.phase = "battle"
                            room.turn = random.choice((0, 1))
                            room.add_log(f"{room.names[room.turn]} goes first.")
                    else:
                        want = False
                else:
                    room.ready[slot] = False
                    if room.phase == "battle":
                        room.phase = "placing"
            self._send_json({
                "ok": True,
                "ready": room.ready[slot],
                "fleet": fleet,
                "phase": room.phase,
            })

    def _on_ready(self, body):
        code = (body.get("code") or "").upper()
        slot = _int(body.get("slot"))
        room = get_room(code)
        if not room or slot not in (0, 1):
            return self._send_json({"ok": False, "error": "Bad room/slot"})
        with room.lock:
            if room.phase not in ("placing", "lobby"):
                return self._send_json({"ok": False, "error": "Not in placement phase."})
            if len(room.p[slot].ships) != len(FLEET):
                return self._send_json({"ok": False,
                                        "error": "Place all 5 ships first."})
            room.ready[slot] = True
            if room.ready[0] and room.ready[1]:
                room.phase = "battle"
                room.turn = random.choice((0, 1))
                room.add_log(f"{room.names[room.turn]} goes first.")
        self._send_json({"ok": True, "ready": True})

    def _on_fire(self, body):
        code = (body.get("code") or "").upper()
        slot = _int(body.get("slot"))
        row = _int(body.get("row"))
        col = _int(body.get("col"))
        room = get_room(code)
        if not room or slot not in (0, 1):
            return self._send_json({"ok": False, "error": "Bad room/slot"})
        with room.lock:
            if room.phase != "battle":
                return self._send_json({"ok": False, "error": "It is not battle time."})
            if room.turn != slot:
                return self._send_json({"ok": False, "error": "Not your turn."})
            if not (0 <= row < BOARD_SIZE and 0 <= col < BOARD_SIZE):
                return self._send_json({"ok": False, "error": "Out of bounds."})
            if (row, col) in room.p[slot].shots:
                return self._send_json({"ok": False, "error": "Already fired there."})

            other = room.opponent(slot)
            # Resolve on the real boards (authoritative).
            attacker, defender = room.p[slot], room.p[other]
            # find ship under the shot
            ship = None
            for s in defender.ships:
                if (row, col) in s.cells:
                    s.hits += 1
                    ship = s
                    break
            attacker.shots.add((row, col))
            if ship is None:
                attacker.miss_cells.add((row, col))
                result = "miss"
                ship_name = None
            else:
                attacker.hit_cells.add((row, col))
                sunk = ship.hits >= ship.length
                result = "sink" if sunk else "hit"
                ship_name = ship.name

            room.shots[slot].append((row, col, result, ship_name))
            label = f"{chr(ord('A') + col)}{row + 1}"
            if result == "miss":
                room.add_log(f"{room.names[slot]} fired {label} — miss.")
            elif result == "sink":
                room.add_log(f"{room.names[slot]} SANK the enemy's {ship_name}! ({label})")
            else:
                room.add_log(f"{room.names[slot]} hit {label}.")

            # Check win.
            all_sunk = defender.ships and all(s.hits >= s.length for s in defender.ships)
            if all_sunk:
                room.winner = room.names[slot]
                room.phase = "over"
                room.add_log(f"\U0001F3C6 {room.names[slot]} wins! All enemy ships sunk.")
            else:
                # Classic: one shot per turn, then pass.
                room.turn = other
        self._send_json({"ok": True, "result": result, "ship": ship_name,
                         "winner": room.winner})

    def _on_again(self, body):
        code = (body.get("code") or "").upper()
        room = get_room(code)
        if not room:
            return self._send_json({"ok": False, "error": "Bad room"})
        with room.lock:
            for i in range(2):
                room.p[i].reset()
                room.shots[i].clear()
                room.ready[i] = False
            room.winner = None
            room.phase = "placing"
            room.add_log("Rematch! Place your fleets.")
        self._send_json({"ok": True, "phase": "placing"})


def _int(v, default: int = -1) -> int:
    try:
        return int(v)
    except (TypeError, ValueError):
        return default


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------


def build_server(port: int) -> ThreadingHTTPServer:
    """Bind a dual-stack socket so that ``localhost`` (IPv4 127.0.0.1 *and*
    IPv6 ::1, which is how macOS resolves it) and the LAN IPv4 address all
    accept connections.  Falls back to IPv4-only where IPv6 is unavailable.
    """
    try:
        class _DualStack(ThreadingHTTPServer):
            address_family = socket.AF_INET6

            def server_bind(self):
                try:
                    self.socket.setsockopt(
                        socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
                except (AttributeError, OSError):
                    pass
                super().server_bind()
        return _DualStack(("::", port), Handler)
    except OSError:
        return ThreadingHTTPServer(("0.0.0.0", port), Handler)


def main(argv: list[str]) -> None:
    port = 8000
    if len(argv) > 1:
        try:
            port = int(argv[1])
        except ValueError:
            pass
    if os.environ.get("PORT"):
        try:
            port = int(os.environ["PORT"])
        except ValueError:
            pass

    httpd = build_server(port)
    httpd.daemon_threads = True
    httpd.port = port

    ip = lan_ip()
    url_local = f"http://localhost:{port}"
    url_lan = f"http://{ip}:{port}"

    print("\n" + "=" * 60)
    print("  \U0001F3F8  BATTLESHIP  —  browser & phone server")
    print("=" * 60)
    print(f"\n  Host a game on THIS computer:")
    print(f"      {url_local}    (or http://127.0.0.1:{port})")
    print()
    print(f"  Let a friend on the SAME Wi-Fi join from a phone:")
    print(f"      {url_lan}")
    print()
    print("  Steps: open the link, pick a name, 'Create game',")
    print("  then share the 4-letter code (or the ?room= link) with them.")
    print("  Two browser tabs on one machine work for testing.\n")
    print("  Press Ctrl-C to stop.\n")
    sys.stdout.flush()

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n  Goodbye, sailor!")
        httpd.shutdown()


if __name__ == "__main__":
    main(sys.argv)

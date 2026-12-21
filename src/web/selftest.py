#!/usr/bin/env python3
"""Self-contained end-to-end test of the web server.

Runs the server in-process on an auto-picked port, then drives a full game
over HTTP: create -> join -> place x2 -> fire-until-winner -> play-again.
Exits non-zero on the first failing check.
"""
import json
import os
import socket
import sys
import threading
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.dirname(HERE)
sys.path.insert(0, SRC)

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 0


def free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


def call(path, body=None, method="GET"):
    url = f"http://127.0.0.1:{PORT}{path}"
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method,
                                headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=5) as resp:
        return json.loads(resp.read().decode())


def main() -> int:
    global PORT
    if PORT == 0:
        PORT = free_port()
    print(f"[*] using port {PORT}")

    import importlib.util
    spec = importlib.util.spec_from_file_location(
        "bs_server", os.path.join(HERE, "server.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    httpd = mod.ThreadingHTTPServer(("127.0.0.1", PORT), mod.Handler)
    httpd.daemon_threads = True
    httpd.port = PORT
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    time.sleep(0.3)

    ok = 0

    def check(label, cond):
        nonlocal ok
        print(f"  [{'PASS' if cond else 'FAIL'}] {label}")
        if not cond:
            raise SystemExit(1)
        ok += 1

    try:
        r = call("/api/lan")
        check("GET /api/lan returns a url", "url" in r and "ip" in r)

        r = call("/api/create", {"name": "Ada"}, "POST")
        check("POST /api/create ok (slot 0)", r.get("ok") and r.get("slot") == 0)
        code = r["code"]
        check("room code is 4 chars", len(code) == 4)

        r = call("/api/join", {"code": code, "name": "Grace"}, "POST")
        check("POST /api/join ok (slot 1)", r.get("ok") and r.get("slot") == 1)

        r = call("/api/join", {"code": code, "name": "Alan"}, "POST")
        check("third player rejected", not r.get("ok"))

        # --- Issue 3: random placement must ALWAYS be valid ----------------
        # Hammer the generator: every layout it returns has to be accepted by
        # the same no-touch validator the real placement path uses.  This is
        # the direct regression test for "Random sometimes shows Fleet invalid".
        from game.types import Player
        trials = 300
        bad = 0
        for i in range(trials):
            fleet = mod.random_fleet()
            if not fleet or len(fleet) != 5:
                bad += 1
                continue
            p = Player(name=f"trial{i}")
            if not mod.apply_fleet(p, fleet):
                bad += 1
        check(f"random_fleet valid {trials}/{trials} "
              f"(apply_fleet accepts every layout)", bad == 0)
        # and the no-touch invariant specifically: no two DIFFERENT ships may be
        # adjacent (a ship's own contiguous cells are allowed).
        sample = mod.random_fleet()
        ship_cells = [set(mod.Ship(item["name"], item["length"], item["row"],
                                   item["col"], mod.Orientation(item["orientation"])).cells)
                      for item in sample]
        touch = False
        for i, cells in enumerate(ship_cells):
            others = set()
            for j, oc in enumerate(ship_cells):
                if i != j:
                    others.update(oc)
            for (rr, cc) in cells:
                for dr in (-1, 0, 1):
                    for dc in (-1, 0, 1):
                        if (dr, dc) != (0, 0) and (rr + dr, cc + dc) in others:
                            touch = True
        check("random layout has no touching cells", not touch)

        # --- Issue 1: ships may be placed one at a time -------------------
        # Mirror the client: POST a growing fleet, one ship per call, and every
        # partial fleet must be accepted (not wiped, not rejected).
        growing = mod.random_fleet()
        for n in range(1, 6):
            rr = call("/api/place", {"code": code, "slot": 0,
                                     "ships": growing[:n]}, "POST")
            check(f"partial placement of {n}/5 ships accepted",
                  rr.get("ok") and len(rr.get("fleet", [])) == n)

        for slot in (0, 1):
            r = call("/api/place",
                     {"code": code, "slot": slot,
                      "random": True, "ready": True}, "POST")
            check(f"slot {slot} place+random+ready",
                  r.get("ok") and r.get("ready")
                  and len(r.get("fleet", [])) == 5)

        s0 = call(f"/api/state?room={code}&slot=0")
        check("phase is battle after both ready", s0.get("phase") == "battle")
        check("enemy grid in snapshot (10x10)",
              "enemy" in s0 and len(s0["enemy"]) == 10 and len(s0["enemy"][0]) == 10)
        check("own grid in snapshot (10x10)",
              "own" in s0 and len(s0["own"]) == 10)

        # Drive the battle to a winner.  Each side fires at the first cell it
        # has not yet hit; firing all 100 cells of the enemy board guarantees
        # every one of the 17 ship-cells is struck, so a winner is always
        # reached.  A high tick cap + a shot counter make any stall *diagnosable*
        # instead of silently timing out: if this ever fails we see how far the
        # game got.
        winner = None
        shots = 0
        ticks = 0
        last_err = None
        for _ in range(3000):
            ticks += 1
            s = call(f"/api/state?room={code}&slot=0")
            if s.get("phase") == "over":
                winner = s.get("winner")
                break
            if s.get("phase") != "battle":
                time.sleep(0.02)
                continue
            slot = s["turn"]  # act for whichever side it is
            view = call(f"/api/state?room={code}&slot={slot}")
            # Un-fired enemy cells are the string "water" (truthy!), so a cell
            # counts as "fired" only when it is NOT water.
            fired = {(rr, cc) for rr in range(10)
                     for cc in range(10)
                     if view["enemy"][rr][cc] != "water"}
            target = next(((rr, cc) for rr in range(10) for cc in range(10)
                           if (rr, cc) not in fired), None)
            if target is None:
                continue  # this side fired everywhere; win registers next tick
            r = call("/api/fire",
                     {"code": code, "slot": slot,
                      "row": target[0], "col": target[1]}, "POST")
            if not r.get("ok"):
                last_err = r  # capture for diagnostics
                continue  # out of turn / transient; retry next tick
            shots += 1
            time.sleep(0.01)

        # Print the diagnostic BEFORE check() — check() exits on failure, so any
        # print after it is unreachable.
        if winner is None:
            print(f"  !! no winner after {ticks} ticks, {shots} shots; "
                  f"last phase={s.get('phase')!r} turn={s.get('turn')} "
                  f"last_fire={last_err}")
        else:
            print(f"  -> winner = {winner!r} after {shots} shots")

        check("game reached a winner", winner is not None)

        r = call("/api/again", {"code": code}, "POST")
        check("POST /api/again -> placing",
              r.get("ok") and r.get("phase") == "placing")

    finally:
        httpd.shutdown()

    print(f"\nALL {ok} CHECKS PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(main())

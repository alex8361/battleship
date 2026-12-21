# Battleship

A two-player game of Battleship with **two ways to play**:

1. **Browser & phone** — a web game you host on one computer and play in any
   browser, including a friend's **phone on the same Wi-Fi**. No accounts, no
   installs.
2. **Terminal** — a classic command-line game: versus the computer, local
   pass-and-play, or over a network.

No third-party dependencies — **Python 3 standard library only**.

---

## 1. Browser & phone version (recommended)

### Requirements

- **Python 3.7 or newer** (`python3 --version` to check).
- For phone play, the phone and the host computer must be on the **same Wi-Fi /
  LAN**.

### Start the server

From the project root:

```bash
python3 src/web/server.py
```

Pick a different port if 8000 is busy:

```bash
python3 src/web/server.py 8080     # pass the port as an argument
PORT=9000 python3 src/web/server.py   # …or via an environment variable
```

On start it prints two links:

```
  🚸  BATTLESHIP  —  browser & phone server
============================================================

  Host a game on THIS computer:
      http://localhost:8000    (or http://127.0.0.1:8000)

  Let a friend on the SAME Wi-Fi join from a phone:
      http://192.168.1.37:8000      ← the LAN link

  Press Ctrl-C to stop.
```

- **`localhost`** is for you, on the host machine.
- **The LAN link** (`http://<ip>:<port>`) is what a phone opens to join.

### How to play

1. On the host machine, open **http://localhost:8000**, enter a name, and click
   **Create a game**.
2. The lobby shows a big **4-letter room code** (e.g. `K7QP`). Share it — or tap
   **Copy link**, which hands a phone a ready-to-play URL: `…/?room=K7QP`.
3. The second player opens that link on their phone (same Wi-Fi), joins, and
   both players **place their fleets** (drag/click to place, **Random** to auto-fill,
   or **Clear** to start over).
4. When both fleets are set, the battle starts automatically. **Fire at turns —
   sink the enemy's whole fleet to win.**

> **Two browser tabs on one machine work too** — handy for testing without a
> second device.

### The rules

- Classic **10×10** board: columns **A–J**, rows **1–10**.
- Standard fleet: **Carrier (5), Battleship (4), Cruiser (3), Submarine (3),
  Destroyer (2)**.
- **Ships may not touch** — not even corner-to-corner.
- **One shot per turn**; a ship is **sunk** when every one of its cells is hit.
- The current rules are shown on the side of the screen during play.
- **Your own view** shows your ships; the **enemy view** shows only your
  hits/misses — the enemy's ships stay hidden until hit.

---

## 2. Terminal version

A command-line Battleship, run from the project root:

```bash
python3 src/main.py
```

On the main menu you can choose:

1. **Vs Computer** — play against the AI (choose a placement + difficulty).
2. **Local pass-and-play** — two people, one keyboard.
3. **Host a network game** — accept a connecting player over the LAN.
4. **Join a network game** — connect to a host.

---

## Project layout

```
Battleship/
├── README.md                ← this file
├── src/
│   ├── main.py              ← terminal game entry point
│   ├── game/                ← shared game logic + terminal UI
│   │   ├── board.py         # board model, shot resolution, win check
│   │   ├── types.py         # Ship / Player / Orientation, the FLEET, BOARD_SIZE
│   │   ├── placement.py     # random & manual placement, "no touching" rule
│   │   ├── ai.py            # computer opponent
│   │   ├── display.py       # terminal rendering
│   │   ├── menu.py          # prompts / banner
│   │   ├── modes.py         # vs-computer & pass-and-play flows
│   │   └── netgame.py       # terminal network play (host/client)
│   └── web/                 ← browser & phone version
│       ├── server.py        # authoritative HTTP server (stdlib only)
│       ├── selftest.py      # automated smoke test of the game logic
│       └── static/
│           ├── index.html   # landing / lobby / game screens
│           ├── style.css    # ocean theme, responsive & phone-friendly
│           └── app.js       # client: polling, boards, ship placement
```

## How the web version works

`server.py` is an **authoritative server**: it holds both fleets, resolves every
shot, and sends each client only the view it is allowed to see (your own ships
and your firing history on the enemy — the enemy's ships stay hidden). The
client (`static/app.js`) talks to it over plain **HTTP polling every second**,
chosen over WebSocket for simplicity and robustness on mobile networks. Game
logic is reused from the tested `game.board` / `game.types` modules.

### Run the self-test

A dependency-free smoke test exercises placement, shooting, and a full game to a
winner:

```bash
python3 src/web/selftest.py
# → ALL 19 CHECKS PASSED
```

---

## Development notes

- **Frontend changes are live.** `index.html`, `app.js`, and `style.css` are read
  fresh from disk on every request, so editing them needs **no restart**.
- **Backend changes need a restart.** `server.py` is imported once at startup, so
  after editing it, stop the server (Ctrl-C) and start it again.
- **Bump the build number** (`BUILD` in `app.js`, and the `?v=` on the
  `<script>` tag in `index.html`) after editing the client, so browsers fetch the
  new file instead of a cached one.
- A **debug log** can be re-enabled for diagnosis by setting `DEBUG = true` in
  `app.js` (it prints a pinned on-screen log and console output; leave it `false`
  for normal play).

---

## License

Provided as-is, for fun.

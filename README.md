# Battleship


> **Fan-made project:** This is a free, non-profit, fan-made game inspired by the classic
> naval guessing game. It is not affiliated with, endorsed by, or sponsored by Hasbro.
> "Battleship" is a trademark of Hasbro. All code and artwork in this repository are
> original and released under the [MIT License](LICENSE).


## ▶️ Play online: https://alex8361.github.io/battleship/

**[Play Battleship in your browser](https://alex8361.github.io/battleship/)** —
no installs, no accounts, no server to run. Create a game, share the 4-letter
room code (or the link) with a friend anywhere, place your fleets, and battle.
The site is hosted on **GitHub Pages** from this repo, and the two browsers
connect directly to each other with **PeerJS / WebRTC** — ship positions never
leave your own device.

Features include 3D ocean boards, a firing camera, realistic weapons, coins
and a shop (ship fleets, oceans, weapons, emoji packs, animations), a daily
wheel, country flags and a custom flag maker, opponent chat, and sound effects.

---

A two-player game of Battleship with **three ways to play**:

1. **Online (recommended)** — play at
   [alex8361.github.io/battleship](https://alex8361.github.io/battleship/)
   from any browser or phone, anywhere in the world.
2. **Browser & phone on your LAN** — host the web game on one computer and
   play with a friend's phone on the same Wi-Fi (see below).
3. **Terminal** — a classic command-line game: versus the computer, local
   pass-and-play, or over a network.

The Python parts use **Python 3 standard library only** — no third-party
dependencies.

---

## 1. Browser & phone version on your LAN (self-hosted)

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
│           └── app.js       # client: PeerJS P2P game (also used by LAN mode)
```

## How the web version works

The **online version** is 100% static: GitHub Pages serves `index.html`,
`style.css`, and `app.js` from `src/web/static/`, and the two browsers connect
directly with **PeerJS (WebRTC)**. Each browser keeps its own fleet secret and
only sends tiny messages (`join`, `ready`, `shot`, `result`, `chat`, …); the
host shoots first. Coins and shop items are saved in each browser's
`localStorage`. Pushing to `main` redeploys the site automatically via GitHub
Actions (`.github/workflows/pages.yml`).

`server.py` remains as an optional **LAN mode**: an authoritative HTTP server
that holds both fleets and resolves every shot for same-Wi-Fi play. Game logic
is reused from the tested `game.board` / `game.types` modules.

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

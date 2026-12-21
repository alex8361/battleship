# Battleship — browser & phone version

A two-player Battleship game you play in any web browser, including a phone on
the **same Wi-Fi**. No accounts, no dependencies — just Python 3 standard
library.

## Run it

```bash
python3 src/web/server.py
# or pick a port:
python3 src/web/server.py 8080
PORT=9000 python3 src/web/server.py
```

When it starts you'll see two URLs:

```
  Host a game on THIS computer:
      http://localhost:8000

  Let a friend on the SAME Wi-Fi join from a phone:
      http://192.168.1.37:8000      ← the LAN link
```

## How to play

1. On the host machine, open **http://localhost:8000**, pick a name, click
   **Create a game**.
2. Share the big **4-letter room code** (or the link on the "Copy link"
   button, which opens the game directly on a phone: `…/?room=ABCD`).
3. The second player opens the link on their phone (same Wi-Fi), joins, and
   both place fleets.
4. Fire at turns. **Sink the whole enemy fleet to win.**

Two browser tabs on one computer work too — handy for testing.

## The game

- Classic **10×10** board, columns **A–J**, rows **1–10**.
- Standard fleet: Carrier (5), Battleship (4), Cruiser (3), Submarine (3),
  Destroyer (2).
- **Ships may not touch**, not even corner-to-corner.
- One shot per turn; a ship is sunk when every one of its cells is hit.
- The rules are shown on the side of the screen during play.

## How it works

`server.py` is an authoritative server (holds both fleets, resolves every shot)
talking to a vanilla-JS client (`static/app.js`) over plain HTTP polling every
second — chosen over WebSocket for simplicity and robustness on mobile networks.
Each player is only ever sent the view they're allowed to see: your own ships
and your hit/miss history on the enemy board; enemy ships stay hidden. Game
logic reuses the existing, tested `game.board` / `game.types` modules.

Files:

```
src/web/server.py          # the HTTP server (stdlib only)
src/web/static/index.html  # the three screens (landing / lobby / game)
src/web/static/style.css   # ocean theme, responsive, phone-friendly
src/web/static/app.js      # client logic (polling, boards, placement)
```

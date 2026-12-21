"""Network Battleship: a simple TCP server/client for two-player online play.

The protocol is line-delimited JSON messages (see types.py for message types).
The server hosts one game between itself and a single connecting client.
"""
from __future__ import annotations

import json
import socket
import time

from .board import auto_place, fire, is_defeated
from .display import (
    prompt_coord,
    print_result_line,
    render_own_board,
    render_target_board,
)
from .placement import interactive_placement
from .types import (
    MSG_CHAT,
    MSG_FIRE,
    MSG_HELLO,
    MSG_PLACE,
    MSG_QUIT,
    MSG_RESULT,
    MSG_TURN,
    MSG_WIN,
    Player,
    ShotResult,
)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _send(sock: socket.socket, msg: dict) -> None:
    """Send a single JSON-line message over a socket."""
    line = json.dumps(msg, default=str) + "\n"
    sock.sendall(line.encode("utf-8"))


def _recv_msg(sock: socket.socket) -> dict | None:
    """Read one JSON-line message from a socket. Returns None on disconnect."""
    buf = b""
    while b"\n" not in buf:
        chunk = sock.recv(4096)
        if not chunk:
            return None
        buf += chunk
    line = buf.split(b"\n", 1)[0]
    try:
        return json.loads(line.decode("utf-8"))
    except json.JSONDecodeError:
        return None


def _ship_at(player: Player, coord: tuple):
    """Find the ship occupying a given cell, or None."""
    r, c = coord
    for ship in player.ships:
        if (r, c) in ship.cells:
            return ship
    return None


def _print_incoming(result_val: str, r: int, c: int,
                    ship_name: str | None, shooter_name: str) -> None:
    """Print a received shot result to the defender's console."""
    label = f"{chr(ord('A') + c)}{r + 1}"
    if result_val == "miss":
        print(f"  {shooter_name} fired at {label} ... MISS.")
    elif result_val == "hit":
        print(f"  {shooter_name} fired at {label} ... HIT!")
    elif result_val == "sink":
        print(f"  {shooter_name} fired at {label} ... SUNK!  "
              f"They sank your {ship_name or 'ship'}!")


# ---------------------------------------------------------------------------
# Unified battle loop
# ---------------------------------------------------------------------------

def _battle_loop(my_player: Player, opponent_name: str,
                 sock: socket.socket, i_go_first: bool) -> str:
    """Run the turn-based battle. Returns the winner's name.

    `my_player` is the local player's Player object.
    `i_go_first` indicates whether this side fires first.
    """
    # The opponent's board is tracked implicitly through my_player.shots,
    # hit_cells, and miss_cells.
    opponent = Player(name=opponent_name)
    auto_place(opponent)  # For the server side; client just needs a shell

    first = my_player if i_go_first else opponent
    second = opponent if i_go_first else my_player

    # Track which player is currently the attacker
    attacker = first
    defender = second

    # If opponent goes first, we must wait for their shot
    if not i_go_first:
        # Receive opponent's first shot
        msg = _recv_msg(sock)
        if msg is None:
            print("  [GAME] Opponent disconnected.")
            return ""
        if msg.get("type") == MSG_QUIT:
            print("  [GAME] Opponent quit.")
            return ""
        if msg.get("type") == MSG_CHAT:
            print(f"  [CHAT] {opponent_name}: {msg.get('text', '')}")
            # Loop back to wait for a fire
            while msg.get("type") != MSG_FIRE:
                msg = _recv_msg(sock)
                if msg is None:
                    print("  [GAME] Opponent disconnected.")
                    return ""
                if msg.get("type") == MSG_QUIT:
                    print("  [GAME] Opponent quit.")
                    return ""
                if msg.get("type") == MSG_CHAT:
                    print(f"  [CHAT] {opponent_name}: {msg.get('text', '')}")

        r, c = int(msg["row"]), int(msg["col"])
        result = fire(my_player, opponent, r, c)
        ship = _ship_at(my_player, (r, c))
        _print_incoming(result.value, r, c, ship.name if ship else None,
                        opponent_name)

        if is_defeated(my_player):
            _send(sock, {"type": MSG_WIN, "winner": opponent_name})
            print("\n" + "=" * 48)
            print(f"  \U0001F480  {opponent_name} wins!  All your ships are sunk.")
            print("=" * 48)
            return opponent_name

        # Now it's our turn
        attacker, defender = my_player, opponent

    # Main loop
    while not is_defeated(attacker) and not is_defeated(defender):
        if attacker is my_player:
            # --- Our turn: fire at opponent ---
            print("\n" + "-" * 40)
            print(f"  >> Your turn <<")
            print(render_target_board(my_player))
            print(render_own_board(my_player, show_all=False))

            coord = prompt_coord("  Fire at: ")
            result = fire(opponent, my_player, coord[0], coord[1])
            ship = _ship_at(opponent, coord)
            print_result_line(result, coord, ship.name if ship else None)
            if result == ShotResult.SINK and ship is not None:
                print(f"  \u2693 You sank the enemy's {ship.name}!")

            shot_msg = {
                "type": MSG_FIRE,
                "row": coord[0],
                "col": coord[1],
                "result": result.value,
                "ship": ship.name if ship else None,
            }
            _send(sock, shot_msg)

            if is_defeated(opponent):
                _send(sock, {"type": MSG_WIN, "winner": my_player.name})
                print("\n" + "=" * 48)
                print(f"  \U0001F3C6  {my_player.name} wins!  All enemy ships are sunk.")
                print("=" * 48)
                return my_player.name

            # --- Opponent's turn: receive their shot ---
            msg = _recv_msg(sock)
            if msg is None:
                print("  [GAME] Opponent disconnected.")
                return ""
            if msg.get("type") == MSG_QUIT:
                print("  [GAME] Opponent quit.")
                return ""
            if msg.get("type") == MSG_CHAT:
                print(f"  [CHAT] {opponent_name}: {msg.get('text', '')}")
                # After chat, expect their fire
                msg = _recv_msg(sock)
                if msg is None:
                    print("  [GAME] Opponent disconnected.")
                    return ""
                if msg.get("type") == MSG_QUIT:
                    print("  [GAME] Opponent quit.")
                    return ""

            r, c = int(msg["row"]), int(msg["col"])
            result_val = msg.get("result", "miss")
            ship_name = msg.get("ship")

            # Apply to our tracking
            coord_t = (r, c)
            if result_val in ("hit", "sink"):
                my_player.hit_cells.add(coord_t)
            else:
                my_player.miss_cells.add(coord_t)

            _print_incoming(result_val, r, c, ship_name, opponent_name)

            if is_defeated(my_player):
                print("\n" + "=" * 48)
                print(f"  \U0001F480  {opponent_name} wins!  All your ships are sunk.")
                print("=" * 48)
                return opponent_name

        else:
            # --- Opponent fires: receive ---
            msg = _recv_msg(sock)
            if msg is None:
                print("  [GAME] Opponent disconnected.")
                return ""
            if msg.get("type") == MSG_QUIT:
                print("  [GAME] Opponent quit.")
                return ""
            if msg.get("type") == MSG_CHAT:
                print(f"  [CHAT] {opponent_name}: {msg.get('text', '')}")
                msg = _recv_msg(sock)
                if msg is None:
                    print("  [GAME] Opponent disconnected.")
                    return ""
                if msg.get("type") == MSG_QUIT:
                    print("  [GAME] Opponent quit.")
                    return ""

            r, c = int(msg["row"]), int(msg["col"])
            result_val = msg.get("result", "miss")
            ship_name = msg.get("ship")

            coord_t = (r, c)
            if result_val in ("hit", "sink"):
                my_player.hit_cells.add(coord_t)
            else:
                my_player.miss_cells.add(coord_t)

            _print_incoming(result_val, r, c, ship_name, opponent_name)

            if is_defeated(my_player):
                print("\n" + "=" * 48)
                print(f"  \U0001F480  {opponent_name} wins!  All your ships are sunk.")
                print("=" * 48)
                return opponent_name

            # --- Our turn: fire ---
            print("\n" + "-" * 40)
            print(f"  >> Your turn <<")
            print(render_target_board(my_player))
            print(render_own_board(my_player, show_all=False))

            coord = prompt_coord("  Fire at: ")
            result = fire(opponent, my_player, coord[0], coord[1])
            ship = _ship_at(opponent, coord)
            print_result_line(result, coord, ship.name if ship else None)
            if result == ShotResult.SINK and ship is not None:
                print(f"  \u2693 You sank the enemy's {ship.name}!")

            shot_msg = {
                "type": MSG_FIRE,
                "row": coord[0],
                "col": coord[1],
                "result": result.value,
                "ship": ship.name if ship else None,
            }
            _send(sock, shot_msg)

            if is_defeated(opponent):
                _send(sock, {"type": MSG_WIN, "winner": my_player.name})
                print("\n" + "=" * 48)
                print(f"  \U0001F3C6  {my_player.name} wins!  All enemy ships are sunk.")
                print("=" * 48)
                return my_player.name

    return ""


# ---------------------------------------------------------------------------
# Server
# ---------------------------------------------------------------------------

def run_server(name: str, host: str = "127.0.0.1", port: int = 4242) -> None:
    """Start a Battleship server, wait for a client, and play the game."""
    print(f"\n  [SERVER] Binding {host}:{port} ...")
    server_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    server_sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        server_sock.bind((host, port))
        server_sock.listen(1)
    except OSError as e:
        print(f"  [SERVER] Could not bind to port {port}: {e}")
        return

    print("  [SERVER] Waiting for opponent to connect ...")
    client_sock, addr = server_sock.accept()
    print(f"  [SERVER] Opponent connected from {addr[0]}:{addr[1]}")
    server_sock.close()

    # Exchange names
    _send(client_sock, {"type": MSG_HELLO, "name": name,
                        "message": "Welcome to Battleship!"})
    hello = _recv_msg(client_sock)
    opponent_name = hello.get("name", "Opponent") if hello else "Opponent"

    my = Player(name=name)
    opponent = Player(name=opponent_name)

    # --- Placement phase ---
    print(f"\n  --- Placement phase ---")
    print(f"  You ({name}): place your fleet.")
    interactive_placement(my, interactive=True)

    # Tell client the server's fleet is placed
    _send(client_sock, {"type": MSG_TURN, "turn": "place_opponent"})
    print("  Waiting for opponent to place their fleet ...")

    # Read placement completion from the client
    while True:
        msg = _recv_msg(client_sock)
        if msg is None:
            print("  [SERVER] Opponent disconnected during placement.")
            return
        if msg.get("type") == MSG_QUIT:
            print("  [SERVER] Opponent quit.")
            return
        if msg.get("type") == MSG_PLACE:
            auto_place(opponent)
            _send(client_sock, {"type": MSG_RESULT, "result": "ok"})
            break

    print("  Both fleets are placed.  Let's battle!")
    time.sleep(0.3)

    # --- Battle phase: host goes first ---
    winner = _battle_loop(my, opponent_name, client_sock, i_go_first=True)
    client_sock.close()


# ---------------------------------------------------------------------------
# Client
# ---------------------------------------------------------------------------

def run_client(name: str, host: str = "127.0.0.1", port: int = 4242) -> None:
    """Connect to a Battleship server and play."""
    print(f"\n  [CLIENT] Connecting to {host}:{port} ...")
    try:
        sock = socket.create_connection((host, port), timeout=10)
    except (OSError, socket.timeout) as e:
        print(f"  [CLIENT] Could not connect: {e}")
        return

    # Receive hello
    msg = _recv_msg(sock)
    if msg and msg.get("type") == MSG_HELLO:
        server_name = msg.get("name", "Host")
        print(f"  [CLIENT] Connected!  Playing against {server_name}.")
    else:
        print("  [CLIENT] Unexpected server greeting.")
        sock.close()
        return

    my = Player(name=name)

    # --- Placement phase ---
    print(f"\n  --- Placement phase ---")
    print(f"  You ({name}): place your fleet.")
    interactive_placement(my, interactive=True)

    # Tell server we are done
    _send(sock, {"type": MSG_PLACE, "name": name})
    ack = _recv_msg(sock)  # wait for server's ok

    print("  Waiting for opponent to place their fleet ...")
    turn_msg = _recv_msg(sock)
    if turn_msg is None:
        print("  [CLIENT] Opponent disconnected.")
        sock.close()
        return

    print("  Both fleets are placed.  Let's battle!")
    time.sleep(0.3)

    # --- Battle phase: host goes first, so client does NOT go first ---
    winner = _battle_loop(my, server_name, sock, i_go_first=False)
    sock.close()

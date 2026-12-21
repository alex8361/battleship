"""Board rendering and input helpers for the terminal UI."""
from __future__ import annotations

import sys
from typing import Optional

from .board import fire
from .types import BOARD_SIZE, Orientation, Player, Ship, ShotResult

# Symbols
WATER = "~"
HIT = "X"
MISS = "."
MY_SHIP = "S"
ENEMY = "?"


# ---------------------------------------------------------------------------
# Rendering
# ---------------------------------------------------------------------------


def _col_header() -> str:
    return "  " + " ".join(str(i % 10) for i in range(BOARD_SIZE)) + "\n"


def render_own_board(player: Player, show_all: bool = False) -> str:
    """Render *our* board: our ships plus the hits taken by the enemy."""
    ship_cells: dict[tuple[int, int], Ship] = {}
    for ship in player.ships:
        for cell in ship.cells:
            ship_cells[cell] = ship

    lines = [f"--- {player.name}'s Board ---", _col_header()]
    for r in range(BOARD_SIZE):
        row = f"{r + 1:2d}"
        for c in range(BOARD_SIZE):
            cell = (r, c)
            shot = (r, c) in player.shots
            ship = ship_cells.get(cell)
            if ship is not None and (show_all or ship.is_sunk):
                row += " " + HIT if shot else MY_SHIP
            elif shot:
                row += " " + HIT
            else:
                row += " " + WATER
        lines.append(row + "\n")
    return "\n".join(lines)


def render_target_board(attacker: Player) -> str:
    """Render the *enemy* board from the attacker's perspective.

    Uses the attacker's recorded shot history: hits -> X, misses -> .,
    unvisited water -> ~.
    """
    lines = ["--- Enemy Waters (your targets) ---", _col_header()]
    for r in range(BOARD_SIZE):
        row = f"{r + 1:2d}"
        for c in range(BOARD_SIZE):
            cell = (r, c)
            if cell in attacker.hit_cells:
                row += " " + HIT
            elif cell in attacker.miss_cells:
                row += " " + MISS
            else:
                row += " " + WATER
        lines.append(row + "\n")
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# Input helpers
# ---------------------------------------------------------------------------


def prompt_yes_no(prompt: str, default: bool = True) -> bool:
    suffix = "[Y/n]" if default else "[y/N]"
    while True:
        answer = input(f"{prompt} {suffix} ").strip().lower()
        if not answer:
            return default
        if answer in ("y", "yes"):
            return True
        if answer in ("n", "no"):
            return False
        print("  Please answer 'y' or 'n'.")


def parse_coord(raw: str) -> Optional[tuple[int, int]]:
    """Parse a coordinate like 'A3' or '3, A' into a 0-based (row, col)."""
    raw = raw.strip().lower().replace(" ", "")
    if not raw:
        return None

    if "," in raw:
        parts = raw.split(",")
        if len(parts) != 2:
            return None
        try:
            a = _parse_coord_token(parts[0])
            b = _parse_coord_token(parts[1])
        except ValueError:
            return None
        # (col, row) order is most natural for human input.
        col, row = a, b
        return (row, col)

    # Single token like 'A3'.  First char is a letter (column), rest is a digit
    # (row).
    if len(raw) < 2:
        return None
    try:
        col = ord(raw[0]) - ord("a")
        row = int(raw[1:]) - 1
    except ValueError:
        return None
    return (row, col)


def _parse_coord_token(token: str) -> int:
    token = token.strip().lower()
    if token.startswith("a") or (len(token) == 1 and token.isalpha()):
        return ord(token[0]) - ord("a")
    return int(token) - 1


def prompt_coord(prompt: str = "Fire at [row,col or A1]: ") -> tuple[int, int]:
    while True:
        raw = input(prompt)
        coord = parse_coord(raw)
        if coord is None:
            print("  Could not parse that.  Try 'A1' or '1,1'.")
            continue
        r, c = coord
        if not (0 <= r < BOARD_SIZE and 0 <= c < BOARD_SIZE):
            print("  Out of bounds.  Try again.")
            continue
        return (r, c)


def print_result_line(result: ShotResult, coord: tuple[int, int],
                     ship_name: Optional[str] = None) -> None:
    r, c = coord
    label = f"{chr(ord('A') + c)}{r + 1}"
    if result == ShotResult.MISS:
        print(f"  You fired at {label} ... MISS.")
    elif result == ShotResult.HIT:
        print(f"  You fired at {label} ... HIT!")
    elif result == ShotResult.SINK:
        print(f"  You fired at {label} ... SUNK!  You sank the enemy's "
              f"{ship_name}.")
    else:
        print(f"  Invalid shot at {label}.")

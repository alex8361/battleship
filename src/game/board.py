"""Board construction, validation, and shot resolution."""
from __future__ import annotations

import random
from typing import Optional

from .types import (
    BOARD_SIZE,
    FLEET,
    Orientation,
    Player,
    Ship,
    ShotResult,
)


def in_bounds(row: int, col: int) -> bool:
    """True if (row, col) is a valid cell on the board."""
    return 0 <= row < BOARD_SIZE and 0 <= col < BOARD_SIZE


def can_place(player: Player, row: int, col: int, length: int,
              orientation: Orientation) -> bool:
    """Check whether a ship of the given size/orientation fits at (row, col)."""
    for i in range(length):
        if orientation == Orientation.HORIZONTAL:
            r, c = row, col + i
        else:
            r, c = row + i, col
        if not in_bounds(r, c):
            return False
        if (r, c) in player.board_occupied:
            return False
    return True


def place_ship(player: Player, name: str, length: int, row: int, col: int,
               orientation: Orientation) -> bool:
    """Place a ship on the board.  Returns True on success."""
    if not can_place(player, row, col, length, orientation):
        return False
    ship = Ship(name, length, row, col, orientation)
    player.ships.append(ship)
    for r, c in ship.cells:
        player.board_occupied.add((r, c))
    return True


def auto_place(player: Player, rng: Optional[random.Random] = None) -> None:
    """Randomly place the standard fleet on the player's board."""
    rng = rng or random.Random()
    player.reset()
    for name, length in FLEET:
        placed = False
        attempts = 0
        while not placed and attempts < 1000:
            attempts += 1
            orientation = Orientation(
                "horizontal" if rng.random() < 0.5 else "vertical"
            )
            row = rng.randint(0, BOARD_SIZE - 1)
            col = rng.randint(0, BOARD_SIZE - 1)
            if can_place(player, row, col, length, orientation):
                place_ship(player, name, length, row, col, orientation)
                placed = True
        if not placed:
            raise RuntimeError(f"Could not place {name} after many attempts")


# ---------------------------------------------------------------------------
# Shot resolution
# ---------------------------------------------------------------------------


def fire(defender: Player, attacker: Player,
         row: int, col: int) -> ShotResult:
    """Fire at (row, col) on the *defender's* board.

    `attacker` records the shot in its hit/miss history so its target view can
    be rendered later.  Returns a ShotResult and updates the defender's ships.
    """
    if not in_bounds(row, col):
        return ShotResult.INVALID
    if (row, col) in attacker.shots:
        return ShotResult.INVALID
    attacker.shots.add((row, col))

    for ship in defender.ships:
        if (row, col) in ship.cells:
            ship.hits += 1
            attacker.hit_cells.add((row, col))
            return ShotResult.SINK if ship.is_sunk else ShotResult.HIT

    attacker.miss_cells.add((row, col))
    return ShotResult.MISS


def is_defeated(player: Player) -> bool:
    """True when all of a player's ships are sunk."""
    if not player.ships:
        return False
    return all(ship.is_sunk for ship in player.ships)


# ---------------------------------------------------------------------------
# Placement helpers
# ---------------------------------------------------------------------------


def ship_fits(player: Player, row: int, col: int, length: int,
              orientation: Orientation) -> bool:
    """Alias for can_place, exposed for the placement UI."""
    return can_place(player, row, col, length, orientation)


def clear_board(player: Player) -> None:
    player.reset()


def ships_placed(player: Player) -> bool:
    """True when the player has placed all standard fleet ships."""
    return len(player.ships) == len(FLEET)


def next_unplaced(player: Player, index: int):
    """Return the next ship spec at or after the given fleet index.

    Used by interactive placement so we can skip already-placed ships.
    """
    total = len(FLEET)
    for offset in range(total):
        name, length = FLEET[(index + offset) % total]
        if not any(s.name == name for s in player.ships):
            return name, length
    return None

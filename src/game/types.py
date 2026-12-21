"""Shared types and constants for the Battleship game.

Dependency-free so the same modules can be reused by the terminal UI, the
network server, and the network client.
"""
from __future__ import annotations

import enum
from dataclasses import dataclass, field

# ---------------------------------------------------------------------------
# Board configuration
# ---------------------------------------------------------------------------

BOARD_SIZE = 10  # 10 x 10 grid


class ShipSizes:
    """Canonical fleet: 5 ships with their lengths."""

    CARRIER = 5
    BATTLESHIP = 4
    CRUISER = 3
    SUBMARINE = 3
    DESTROYER = 2


# Ordered fleet definition: (name, length).
FLEET = [
    ("Carrier", ShipSizes.CARRIER),
    ("Battleship", ShipSizes.BATTLESHIP),
    ("Cruiser", ShipSizes.CRUISER),
    ("Submarine", ShipSizes.SUBMARINE),
    ("Destroyer", ShipSizes.DESTROYER),
]

# Coordinate ranges are 1-based for humans but stored 0-based internally.
COORD_MIN = 0
COORD_MAX = BOARD_SIZE - 1


class Orientation(str, enum.Enum):
    HORIZONTAL = "horizontal"
    VERTICAL = "vertical"


class ShotResult(str, enum.Enum):
    MISS = "miss"
    HIT = "hit"
    SINK = "sink"
    INVALID = "invalid"  # out of bounds or duplicate shot


# ---------------------------------------------------------------------------
# Game state
# ---------------------------------------------------------------------------


@dataclass
class Ship:
    """A placed ship on the board."""

    name: str
    length: int
    row: int  # top / left cell
    col: int
    orientation: Orientation
    hits: int = 0  # number of cells that have been hit

    @property
    def cells(self) -> list[tuple[int, int]]:
        """Return the (row, col) cells occupied by this ship."""
        cells: list[tuple[int, int]] = []
        for i in range(self.length):
            if self.orientation == Orientation.HORIZONTAL:
                cells.append((self.row, self.col + i))
            else:
                cells.append((self.row + i, self.col))
        return cells

    @property
    def is_sunk(self) -> bool:
        return self.hits >= self.length

    def copy(self) -> "Ship":
        return Ship(
            self.name,
            self.length,
            self.row,
            self.col,
            self.orientation,
            self.hits,
        )


@dataclass
class Player:
    """A player's board and shot-tracking state."""

    name: str
    ships: list[Ship] = field(default_factory=list)
    shots: set[tuple[int, int]] = field(default_factory=set)        # all cells fired at
    hit_cells: set[tuple[int, int]] = field(default_factory=set)    # enemy cells we hit
    miss_cells: set[tuple[int, int]] = field(default_factory=set)   # enemy cells we missed
    board_occupied: set[tuple[int, int]] = field(default_factory=set)  # our own ship cells

    def reset(self) -> None:
        self.ships.clear()
        self.shots.clear()
        self.hit_cells.clear()
        self.miss_cells.clear()
        self.board_occupied.clear()

    def total_shots(self) -> int:
        return len(self.shots)


# ---------------------------------------------------------------------------
# Network message protocol
# ---------------------------------------------------------------------------

# Each message is a dict with at least a "type" key.  The client/server loop
# exchanges plain JSON lines, which keeps the protocol trivially debuggable.
MSG_HELLO = "hello"
MSG_PLACE = "place"      # client -> server: ship placement
MSG_FIRE = "fire"        # client -> server: fire at (row, col)
MSG_RESULT = "result"    # server -> client: outcome of a shot
MSG_STATE = "state"      # server -> client: full board / turn snapshot
MSG_TURN = "turn"        # server -> client: whose turn it is
MSG_WIN = "win"          # server -> client: game over
MSG_CHAT = "chat"        # either -> other: free-form chat
MSG_QUIT = "quit"        # either -> other: leave the game
MSG_ERROR = "error"      # server -> client: an error occurred

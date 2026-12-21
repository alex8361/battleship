"""Computer opponent for single-player games.

Three difficulty levels:
  - easy:  random target every shot.
  - medium: random, but after a hit it searches adjacent cells.
  - hard:  hunt-and-target strategy with target-queue tracking and
           parity (checkerboard) optimization in the hunt phase.
"""
from __future__ import annotations

import random
from typing import Optional

from .types import BOARD_SIZE, Player, ShotResult


class AI:
    def __init__(self, difficulty: str = "medium",
                 rng: Optional[random.Random] = None):
        self.difficulty = difficulty.lower()
        self.rng = rng or random.Random()
        self.reset()

    def reset(self) -> None:
        self.hits: list[tuple[int, int]] = []
        self.sunk_cells: set[tuple[int, int]] = set()
        self.target_queue: list[tuple[int, int]] = []

    def choose_target(self, defender: Player) -> tuple[int, int]:
        """Choose the next cell to fire at.

        `defender` is the opponent the AI is targeting.
        """
        if self.difficulty == "easy":
            return self._random_target(defender)
        if self.difficulty == "medium":
            return self._hunt_then_target(defender, parity=False)
        # hard
        return self._hunt_then_target(defender, parity=True)

    # -- helpers ----------------------------------------------------------

    def _random_target(self, defender: Player) -> tuple[int, int]:
        options = [
            (r, c)
            for r in range(BOARD_SIZE)
            for c in range(BOARD_SIZE)
            if (r, c) not in defender.shots
        ]
        return self.rng.choice(options)

    def _hunt_then_target(self, defender: Player, parity: bool) -> tuple[int, int]:
        # 1. Drain the target queue (cells adjacent to known hits that haven't
        #    been tried yet).  This is what lets the AI "track" a ship.
        while self.target_queue:
            r, c = self.target_queue.pop(0)
            if (r, c) not in defender.shots and (r, c) not in self.sunk_cells:
                return (r, c)

        # 2. Hunt phase: pick a new cell, optionally respecting parity so we
        #    only need to cover half the board before finding our first hit.
        candidates = []
        for r in range(BOARD_SIZE):
            for c in range(BOARD_SIZE):
                if (r, c) in defender.shots:
                    continue
                if parity and ((r + c) % 2 != 0):
                    continue
                candidates.append((r, c))
        return self.rng.choice(candidates)

    # -- feedback ---------------------------------------------------------

    def record(self, row: int, col: int, result: ShotResult,
               ship: Optional[object] = None) -> None:
        """Feed the result of a shot back into the AI's memory."""
        if result == ShotResult.MISS:
            return

        self.hits.append((row, col))

        if result == ShotResult.SINK and ship is not None:
            for r, c in ship.cells:
                self.sunk_cells.add((r, c))
                if (r, c) in self.target_queue:
                    self.target_queue.remove((r, c))
            self.hits = [
                h for h in self.hits if h not in self.sunk_cells
            ]
            return

        if result == ShotResult.HIT:
            r, c = row, col
            for dr, dc in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                nr, nc = r + dr, c + dc
                if 0 <= nr < BOARD_SIZE and 0 <= nc < BOARD_SIZE:
                    if (nr, nc) not in self.sunk_cells:
                        self.target_queue.append((nr, nc))

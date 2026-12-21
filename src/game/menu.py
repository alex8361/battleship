"""Top-level mode selection and shared banner."""
from __future__ import annotations

import random

BANNER = r"""
 _   _   _   _   _   _   _   _   _   _   _
| | | | | | |_| | | | | | |_| | | | | | |
| | | | | | | | | | | | | | | | | | | | |
| |_| | | |_| | | | | | | | | | | | | | |
| | | | | | | | | | | | | | | | | | | | |
| | | | | | | | | | | | | | | | | | | | |
| | | | | | | | | | | | | | | | | | | | |
| | | | | | | | | | | | | | | | | | | | |
"""

MODE_MENU = """
==================== BATTLESHIP ====================
  Pick a game mode:
    1) Play vs Computer  (single player)
    2) Play vs Friend    (local pass-and-play, same keyboard)
    3) Host a Network game (server, others connect)
    4) Join a Network game (client, connect to a server)
    0) Quit
====================================================
"""

COMPUTER_MENU = """
  How should you place your fleet?
    1) Random  (auto-place, fastest)
    2) Manual  (place each ship by hand)
  And choose the computer's difficulty:
    E) Easy    M) Medium    H) Hard
"""


def choose_mode() -> str:
    print(MODE_MENU)
    while True:
        choice = input("  Choice [1-4/0]: ").strip().lower()
        if choice in ("1", "2", "3", "4"):
            return choice
        if choice in ("0", "q", "quit"):
            return "0"
        print("  Please choose 1, 2, 3, or 4.")


def choose_placement_and_difficulty():
    """Return ('random' | 'manual', 'easy' | 'medium' | 'hard')."""
    print(COMPUTER_MENU)
    while True:
        p = input("  Placement [r/m]: ").strip().lower()
        if p in ("r", "random"):
            placement = "random"
            break
        if p in ("m", "manual"):
            placement = "manual"
            break
        print("  Please choose 'r' or 'm'.")
    while True:
        d = input("  Difficulty [e/m/h] (default m): ").strip().lower()
        if d in ("e", "easy"):
            return placement, "easy"
        if d in ("m", "medium", ""):
            return placement, "medium"
        if d in ("h", "hard"):
            return placement, "hard"
        print("  Please choose 'e', 'm', or 'h'.")


def get_name(prompt: str, default: str) -> str:
    raw = input(prompt).strip()
    return raw or default

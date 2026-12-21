#!/usr/bin/env python3
"""Battleship – main entry point.

Usage:
    python src/main.py
    python -m src.main   (from project root, with src/ on PYTHONPATH)
"""
from __future__ import annotations

import os
import sys

# Ensure the 'game' package is importable whether we run from src/ or the root
_dir = os.path.dirname(os.path.abspath(__file__))
if _dir not in sys.path:
    sys.path.insert(0, _dir)

from game.menu import BANNER, choose_mode, choose_placement_and_difficulty, get_name
from game.modes import run_vs_computer, run_local_pass_and_play


def main() -> None:
    print(BANNER)
    mode = choose_mode()

    if mode == "0":
        print("\n  Goodbye, sailor!\n")
        return

    if mode == "1":
        # vs Computer
        name = get_name("  Your name (default 'You'): ", "You")
        placement, difficulty = choose_placement_and_difficulty()
        run_vs_computer(placement, difficulty, human_name=name)

    elif mode == "2":
        # Local pass-and-play
        name_a = get_name("  Player 1 name (default 'Alice'): ", "Alice")
        name_b = get_name("  Player 2 name (default 'Bob'): ", "Bob")
        run_local_pass_and_play(name_a, name_b)

    elif mode == "3":
        # Host network game
        try:
            from game.netgame import run_server
        except ImportError:
            print("\n  Network game module not available.\n")
            return
        name = get_name("  Your name (default 'Host'): ", "Host")
        run_server(name)

    elif mode == "4":
        # Join network game
        try:
            from game.netgame import run_client
        except ImportError:
            print("\n  Network game module not available.\n")
            return
        name = get_name("  Your name (default 'Player'): ", "Player")
        run_client(name)

    # After a game, offer to play again
    print()
    try:
        again = input("  Play again? [Y/n]: ").strip().lower()
    except (EOFError, KeyboardInterrupt):
        print()
    if again in ("", "y", "yes"):
        main()
    else:
        print("\n  Goodbye, sailor!\n")


if __name__ == "__main__":
    main()

"""Interactive ship placement shared by every game mode."""
from __future__ import annotations

from .board import FLEET, clear_board, next_unplaced, ships_placed
from .display import prompt_yes_no, render_own_board
from .types import BOARD_SIZE, Orientation, Player


def interactive_placement(player: Player, interactive: bool = True) -> None:
    """Place the standard fleet on `player`'s board.

    If `interactive` is False, a random auto-placement is used.
    """
    if not interactive:
        from .board import auto_place
        auto_place(player)
        return

    while True:
        clear_board(player)
        print("\n=== Place your fleet ===")
        print("Enter a position like 'A1' (column+row) or '1,1'.")
        print("Orientation: 'h' = horizontal, 'v' = vertical.")
        print("Commands: 'r' re-randomize, 'c' clear, 'd' done, 'q' quit.")
        print()

        idx = 0
        while not ships_placed(player):
            spec = next_unplaced(player, idx)
            if spec is None:
                break
            name, length = spec
            print(f"\n-- Place your {name} ({length} cells) --")
            print(render_own_board(player, show_all=True))
            cmd = input(f"  {name} at [A1/h or v] or r/c/d/q: ").strip().lower()
            if cmd in ("q", "quit"):
                return
            if cmd in ("r", "re-randomize", "random"):
                from .board import auto_place
                auto_place(player)
                print("\nFleet auto-placed.")
                break
            if cmd in ("c", "clear"):
                clear_board(player)
                print("\nBoard cleared.")
                continue
            if cmd in ("d", "done", "done!"):
                break

            if " " in cmd:
                loc, orient = cmd.split()
            else:
                loc, orient = cmd, ""

            from .display import parse_coord
            coord = parse_coord(loc)
            if coord is None:
                print("  Could not parse that location.  Try 'A3'.")
                continue
            r, c = coord

            if orient in ("v", "vertical", "vert"):
                orientation = Orientation.VERTICAL
            elif orient in ("h", "horizontal", "horiz"):
                orientation = Orientation.HORIZONTAL
            else:
                orientation = Orientation.HORIZONTAL
                # Try horizontal first, fall back to vertical.
                if not _try_place(player, name, length, r, c, orientation):
                    orientation = Orientation.VERTICAL

            if _try_place(player, name, length, r, c, orientation):
                print(f"  Placed {name} at {chr(ord('A') + c)}{r + 1} "
                      f"({orientation.value}).")
            else:
                print("  Doesn't fit there (out of bounds or overlapping).")

        # Let the player confirm or redo.
        print("\n--- Your fleet, ready to set sail? ---")
        print(render_own_board(player, show_all=True))
        if not prompt_yes_no("Confirm placement?", default=True):
            continue
        return


def _try_place(player: Player, name: str, length: int, row: int, col: int,
               orientation: Orientation) -> bool:
    from .board import place_ship
    if not (0 <= row < BOARD_SIZE and 0 <= col < BOARD_SIZE):
        return False
    return place_ship(player, name, length, row, col, orientation)

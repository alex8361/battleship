"""Game modes: vs-computer and local pass-and-play."""
from __future__ import annotations

import time

from .ai import AI
from .board import auto_place, fire, is_defeated
from .display import prompt_coord, print_result_line, render_own_board, render_target_board
from .placement import interactive_placement
from .types import Player, ShotResult


def run_vs_computer(placement, difficulty, human_name="You", ai_name="Computer"):
    human = Player(name=human_name)
    ai = Player(name=ai_name)
    interactive_placement(human, interactive=(placement == "manual"))
    auto_place(ai)  # AI always gets a random board.
    print(f"\n{ai_name}'s fleet is placed.  Let's battle!")
    time.sleep(0.4)
    brain = AI(difficulty=difficulty)
    _human_vs_ai(human, ai, brain)


def run_local_pass_and_play(name_a, name_b):
    a = Player(name=name_a)
    b = Player(name=name_b)
    for player in (a, b):
        print("\n" + "=" * 48)
        print(f"  {player.name}: place your fleet (hide the screen from your "
              f"opponent!).")
        print("=" * 48)
        interactive_placement(player, interactive=True)
    _human_vs_human(a, b)


# ---------------------------------------------------------------------------
# Turn loops
# ---------------------------------------------------------------------------


def _human_vs_human(a: Player, b: Player) -> None:
    attacker, defender = a, b
    while not is_defeated(attacker) and not is_defeated(defender):
        print("\n" + "-" * 40)
        print(f"  >> {attacker.name}'s turn <<  (hide the screen!)")
        print(render_target_board(attacker))
        coord = prompt_coord(f"  {attacker.name}, fire at: ")
        result = fire(defender, attacker, coord[0], coord[1])
        ship = _ship_at(defender, coord)
        print_result_line(result, coord, ship.name if ship else None)
        if result == ShotResult.SINK and ship is not None:
            print(f"  \u2693 You sank {defender.name}'s {ship.name}!")
        attacker, defender = defender, attacker

    winner = defender if is_defeated(attacker) else attacker
    _announce_winner(winner)


def _human_vs_ai(human: Player, ai: Player, brain: AI) -> None:
    # --- human fires at the AI ---
    while True:
        print("\n" + "-" * 40)
        print(f"  >> {human.name}'s turn <<")
        print(render_target_board(human))
        print(render_own_board(human, show_all=False))
        coord = prompt_coord(f"  {human.name}, fire at: ")
        result = fire(ai, human, coord[0], coord[1])
        ship = _ship_at(ai, coord)
        print_result_line(result, coord, ship.name if ship else None)
        if result == ShotResult.SINK and ship is not None:
            print(f"  \u2693 You sank the {ship.name}!")
        if is_defeated(ai):
            _announce_winner(human)
            return

        # --- AI fires back at the human ---
        print(f"\n  {ai.name} is thinking...")
        time.sleep(0.4)
        coord = brain.choose_target(human)
        r, c = coord
        result = fire(human, ai, r, c)
        ship = _ship_at(human, (r, c))
        brain.record(r, c, result, ship)
        label = f"{chr(ord('A') + c)}{r + 1}"
        if result == ShotResult.MISS:
            print(f"  {ai.name} fired at {label} ... MISS.")
        elif result == ShotResult.SINK:
            print(f"  {ai.name} fired at {label} ... SUNK!  It sank your {ship.name}.")
        else:
            print(f"  {ai.name} fired at {label} ... HIT!")
        if is_defeated(human):
            _announce_winner(ai)
            return


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _ship_at(player: Player, coord: tuple):
    r, c = coord
    for ship in player.ships:
        if (r, c) in ship.cells:
            return ship
    return None


def _announce_winner(winner: Player) -> None:
    print("\n" + "=" * 48)
    print(f"  \U0001F3C6  {winner.name} wins!  All enemy ships are sunk.")
    print("=" * 48)

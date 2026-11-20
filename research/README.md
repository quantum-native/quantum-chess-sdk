# Research

The scripts and the data behind the measured numbers in the SDK specification and in the rating paper, *Rating Quantum Chess players*. The npm package doesn't ship this folder. Clone the repository and run `npm install` to use it.

| Paper and part | Script | What it writes |
|---|---|---|
| Specification: the move size limit in play | `state-size.ts` | `state-size/results.json` |
| Specification: what the explorer's operations cost | `explorer-costs.ts` | `explorer-costs/results/` |
| Rating paper: strength of the reference bot | `reference-bot/measure.ts` | `reference-bot/runs/<build>-<commit>/` |

Run a script with `npx tsx`, as in `npx tsx research/state-size.ts`. Each script's opening comment gives its options and how long it takes.

## The strength run

`reference-bot/runs/6482cf39/` is the round robin the rating paper reports, 600 games between the reference bot at depths 1 to 4.

- `games.pgn` holds the games as Quantum Chess PGN records.
- `games.json` has one row per game: the two depths, the opening, each side's search seed, the result and why the game ended.
- `guard.json` lists every move the king guard or a certain capture chose, with the position before it.
- `strength.json` holds the six matches, the run's settings and the reference bot's settings (`policy`), the SDK revision it ran on, how long it took and how its games ended. `reference-bot/table.ts` turns the matches into the rating paper's table.

`reference-bot/openings.json` holds the 50 openings, and `reference-bot/openings.ts` is the script that drew them.

`npx tsx research/reference-bot/measure.ts` plays a full run, all 600 games. The published run took 11 minutes with 8 worker threads. A new run writes to a new folder named for the build and this repository's commit, never over the published run, and `npx tsx research/reference-bot/table.ts <run folder>` prints its table to compare with the paper's.

A run's `strength.json`, and the cost results, name the commit of the SDK's development tree they ran on. This repository's commit with the same sources is the resync that brought them in.

The games are records of the engine's own measurements, so a new run plays different games. Replaying `games.pgn` forces every recorded outcome and reaches the same positions.

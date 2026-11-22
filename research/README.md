# Research

The scripts and the data behind the measured numbers in the SDK specification and in the rating paper, *Rating Quantum Chess players*. The npm package doesn't ship this folder. Clone the repository and run `npm install` to use it.

| Paper and part | Script | What it writes |
|---|---|---|
| Specification: the move size limit in play | `state-size.ts` | `state-size/results.json` |
| Specification: what the explorer's operations cost | `explorer-costs.ts` | `explorer-costs/results/` |
| Rating paper: strength of the reference bot | `reference-bot/measure.ts` | `reference-bot/runs/<build>-<commit>/` |

Run a script with `npx tsx`, as in `npx tsx research/state-size.ts`. Each script's opening comment gives its options and how long it takes.

The specification's costs table, and the costs its text quotes, are the medians in one results file, rounded: `explorer-costs/results/final-<revision>.txt`, the run the specification names. To compare your machine with it, run `npx tsx research/explorer-costs.ts --runs 4` and read the two summaries side by side.

## The strength run

`reference-bot/runs/6482cf39/` is the round robin the rating paper reports, 600 games between the reference bot at depths 1 to 4.

- `games.pgn` holds the games as Quantum Chess PGN records.
- `games.json` has one row per game: the two depths, the opening, the result and why the game ended. It also gives each side a seed: the run was played when the bot took a seed, which named it and chose none of its moves. Release 1.0.0's bot takes none, and replays these games.
- `guard.json` lists every move the king guard or a certain capture chose, with the position before it.
- `strength.json` holds the six matches, the run's settings and the reference bot's settings (`policy`), the SDK revision it ran on, how long it took and how its games ended. `reference-bot/table.ts` turns the matches into the rating paper's table.

`reference-bot/openings.json` holds the 50 openings, and `reference-bot/openings.ts` is the script that drew them.

`npx tsx research/reference-bot/measure.ts` plays a full run, all 600 games. The published run took 11 minutes with 8 worker threads. A new run writes to a new folder named for the build and this repository's commit, never over the published run, and `npx tsx research/reference-bot/table.ts <run folder>` prints its table to compare with the paper's.

A run's `strength.json`, and the cost results, name the commit of the SDK's development tree they ran on. No commit of this repository has exactly those sources: the resync that brought the run in already carried later changes. What ties the published games to the bot that ships is the replay check below.

The games are records of the engine's own measurements, so a new run plays different games. Replaying `games.pgn` forces every recorded outcome and reaches the same positions.

`npx tsx research/reference-bot/verify.ts research/reference-bot/runs/6482cf39` replays a run's games on new reference bots, each from its start with its recorded outcomes, and reports any move the bot now plays differently and any split or merge past the cutoff while a standard move existed. All 600 games take some 15 minutes on 4 workers; `--rounds 324,219` replays chosen games and `--sample 30` a spread of them. `npm test` replays two of them.

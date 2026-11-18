# Research

The scripts and the data behind the measured numbers in the SDK specification and in the rating paper, *Rating Quantum Chess players*. The npm package doesn't ship this folder. Clone the repository and run `npm install` to use it.

| Paper and part | Script | What it writes |
|---|---|---|
| Specification: the move size limit in play | `state-size.ts` | `state-size/results.json` |
| Rating paper: error rates of the sequential test | `sprt-simulation.ts` | `sprt-simulation/results.json` |
| Rating paper: strength of the reference bot | `reference-bot/measure.ts` | `reference-bot/runs/<build>/` |

Run a script with `npx tsx`, as in `npx tsx research/sprt-simulation.ts`. Each script's opening comment gives its options and how long it takes.

## The strength run

`reference-bot/runs/6482cf39/` is the round robin the rating paper reports, 600 games between the reference bot at depths 1 to 4.

- `games.pgn` holds the games as Quantum Chess PGN records.
- `games.json` has one row per game: the two depths, the opening, each side's search seed, the result and why the game ended.
- `guard.json` lists every move the king guard or a certain capture chose, with the position before it.
- `strength.json` holds the six matches and the method's settings. It also holds a table of Bradley–Terry ratings that the script fitted at the time, which the SDK no longer reports. `reference-bot/table.ts` turns the matches into the rating paper's table and into `src/reference-bot-strength.ts`.

`reference-bot/openings.json` holds the 50 openings, and `reference-bot/openings.ts` is the script that drew them.

`npx tsx research/reference-bot/measure.ts` plays a full run, all 600 games, which takes hours.

The games are records of the engine's own measurements, so a new run plays different games. Replaying `games.pgn` forces every recorded outcome and reaches the same positions.

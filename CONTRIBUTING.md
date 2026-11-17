# Contributing to Quantum Chess SDK

Thanks for your interest in contributing! This project is open to pull requests and issues from the community.

Join the [Quantum Native Discord](https://quantumnative.io/discord) to discuss ideas, get help, and connect with other contributors.

## Reporting Issues

- Use [GitHub Issues](https://github.com/quantum-native/quantum-chess-sdk/issues) for bug reports, feature requests, and questions.
- Include steps to reproduce for bugs.
- Include the SDK version and Node/browser version.

## Pull Requests

1. Fork the repo and create a branch from `main`.
2. Make your changes.
3. Check that `npm run typecheck`, `npm run build` and `npm test` pass, and, for a change to the Python client, `cd python && PYTHONPATH=src python3 -m unittest discover -s tests`.
4. Write a clear PR description explaining what changed and why.
5. Submit the PR against `main`.

### What we're looking for

- Bug fixes with clear reproduction steps.
- New player adapters (hosting options).
- Improved documentation and examples.
- Better move ordering, evaluation or search in `PureSDKAdapter`, the bundled search bot. The reference bot is a pinned build and doesn't change.
- Performance improvements with benchmarks showing the impact.

### What to avoid

- Changes to core game rules (move types, measurement mechanics). These are defined by the game and not up for modification.
- Large refactors without prior discussion. Open an issue first.
- Adding runtime dependencies. The SDK should stay lightweight.

## Code Style

- TypeScript strict mode.
- No linter is configured. Keep the style consistent with surrounding code.
- Prefer clear names over comments. Add comments only where the logic isn't self-evident.
- No emojis in code or commit messages.

## Project Structure

Most of the code is developed in the Quantum Chess monorepo and copied here by `scripts/sync-from-monorepo.sh`: `src/` (including the vendored engine code in `src/core/` and `src/quantum/`), `ai/`, `python/`, the JSON in `reference/`, and part of `research/`. A pull request against those folders is welcome. We apply the change in the monorepo, and the next sync brings it here.

```
src/
  index.ts          # the "." entry: players, explorer, matches, environment, records, statistics
  node.ts           # the "./node" entry: reference bot, parallel matches, bridge, test vectors
  core/             # board, moves and rules (vendored)
  quantum/          # the quantum engine and its adapter (vendored)
  adapters/         # players: the search bot, random, HTTP, WebSocket, workers, xboard
  research/         # the environment, encodings and statistics
  match-runner.ts   # the game loop: turns, clocks, endings
  stack-explorer.ts # the explorer: apply and undo for lookahead
  game-runner.ts    # createGameRunner
  types.ts          # public types (QCPlayer, QCMoveChoice and the rest)
ai/                 # the reference bot's engine (aqaqaq)
python/             # the Python client for the bridge
reference/          # the rules' reference games and the specification's test vectors
research/           # the scripts and data behind the specification's measurements
examples/           # runnable examples
test/               # the package's tests
```

## License

By contributing, you agree that your contributions will be licensed under the MIT License.

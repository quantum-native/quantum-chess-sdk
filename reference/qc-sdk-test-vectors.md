# Quantum Chess SDK test vectors

`qc-sdk-1.0-test-vectors.json` checks a build against version 1.0 of the SDK
specification (Sec. "Reporting a result"). Every expected value was written from the
specification, the rules and the PGN paper, without reference to the SDK's
code. The file is archived with the specification, the npm package
ships it in its `reference` folder, and `checkTestVectors` in the package's
Node entry runs it.

The file is licensed CC BY 4.0.

## Layout

The file is one JSON object.

```
{
  "format": "qc-sdk-test-vectors",
  "sdkVersion": "1.0",
  "actions": [...],
  "notActions": [...],
  "notEncodable": [...],
  "positions": [...],
  "bridge": [...],
  "statistics": [...]
}
```

Every case may carry a `"name"` and a `"note"`, both strings for a person to
read. The check ignores them.

The check reports a mismatch, and runs no case, for a file whose `format`
isn't this one, whose `sdkVersion` names another version, or that has a
section other than the six above.

### `actions`

Each entry is `{"move", "action", "object"}`. `move` is a move string,
`action` its index, and `object` the move object that decoding the index
gives. The check sends `action.encode` with the string and expects the index,
then sends `action.decode` with the index and expects the object.

An entry with `"encodeOnly": true` has no `object`. It is a second spelling of
a move, and the check only encodes it.

### `notActions`

Each entry is `{"action"}`, an integer that names no move. The check expects
`action.decode` to fail with the code `bad_move`.

### `notEncodable`

Each entry is `{"move"}`, a move string the index can't hold or that doesn't
read as a move. The check expects `action.encode` to fail with the code
`bad_move`.

### `positions`

Each entry starts an environment and reads it.

```
{
  "start": "<position string or FEN>",   // left out for the usual start
  "ruleset": "split merge",              // left out for the default
  "state": {...},                        // optional, the whole result of env.state
  "planes": {"1": {"6": 1, "16": 0.5, "18": 0.5}, "13": 0, "14": 1, ...},
  "legal": [...],                        // optional, the whole result list of env.legal
  "legalIncludes": [...],                // optional, indices the list holds
  "legalExcludes": [...],                // optional, indices the list doesn't hold
  "pairs": [...]                         // optional, the whole list of env.pairs
}
```

`planes` is keyed by plane number. A number as the value means every square
of the plane holds it. An object as the value maps a square number to its
value, and the plane's other squares hold 0. A plane the entry leaves out
isn't checked, so an entry that means to check all 21 planes lists all 21. An
entry without `planes` doesn't check the observation.

### `bridge`

Each entry is one session on a fresh bridge, `{"lines": [{"send", "expect"}, ...]}`.
`send` is the request, as a JSON value the check writes on one line, or as a
string the check sends as it is, for a line that isn't JSON. `expect` is the
whole reply, and `null` for a blank line, which the bridge skips.

The check compares a reply with `expect` value by value. The string `"<any>"`
in `expect` matches any value, and every error `message` is written that way.
An object matches when it has the same keys and every value matches.

### `statistics`

Each entry is `{"fn", "args", "expect"}` or `{"fn", "args", "refuses": true}`.
`fn` is the function's name in the specification's appendix, and `args` the
list of its arguments in order. `expect` is the value the call returns, with
a `Map` written as an object. A number that is infinite is written as the
string `"inf"` or `"-inf"`. An entry with `refuses` expects the call to throw.

`expect` may hold fewer fields than the function returns. The check compares
the fields it holds.

## Tolerances

The check compares integers, strings, booleans and `null` exactly.

| Number | Tolerance |
| --- | --- |
| a plane value | 1e-6 |
| a number in a bridge reply or a square pair | 1e-9 |
| a coherence's argument (`radians`) | 1e-9 as an angle, so π and -π agree |
| a rating of `bradleyTerry` | 1e-3 |
| any other number `v` of the statistics | 1e-6 × max(1, \|v\|) |

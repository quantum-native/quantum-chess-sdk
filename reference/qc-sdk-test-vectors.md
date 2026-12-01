# Quantum Chess SDK test vectors

`qc-sdk-1.0-test-vectors.json` checks a build against version 1.0 of the SDK
specification (Sec. "The spec export and the conformance files"). Its
`statistics` section checks the statistics of the strength paper, *Measuring Quantum
Chess bot strength* (doi:10.5281/zenodo.24696617). The expected values were written from the specification, the
strength paper, the rules and the PGN paper, without reference to the SDK's code,
apart from the bridge lines listed under "Values taken from the bridge" below.
The file is archived with the specification, the npm package ships it in its
`reference` folder, and `checkTestVectors` in the package's Node entry runs it.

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
`action.decode` to fail with the code `bad_request`.

### `notEncodable`

Each entry is `{"move"}`, a move string the index can't hold or that doesn't
read as a move. The check expects `action.encode` to fail with the code
`bad_request`.

### `positions`

Each entry starts an explorer with `explorer.new` and reads it.

```
{
  "start": "<position string>",          // left out for the usual start
  "ruleset": "split merge",              // left out for the default
  "state": {...},                        // optional, the whole result of explorer.state
  "planes": {"1": {"6": 1, "16": 0.5, "18": 0.5}, "13": 0, "14": 1, ...},
  "legal": [...],                        // optional, the whole result list of explorer.legal
  "legalIncludes": [...],                // optional, indices the list holds
  "legalExcludes": [...],                // optional, indices the list doesn't hold
  "pairs": [...]                         // optional, the whole list of explorer.pairs
}
```

`planes` is keyed by plane number. A number as the value means every square
of the plane holds it. An object as the value maps a square number to its
value, and the plane's other squares hold 0. A plane the entry leaves out
isn't checked, so an entry that means to check all 21 planes lists all 21. An
entry without `planes` doesn't check the observation, which `explorer.observe`
gives.

A `state` is `{"ply", "sideToMove", "ending", "truncated", "position"}`.
`ply` is the position's ply from the starting FEN: the FEN's ply, from its
side to move and move number, plus the start's moves, setup moves left out.
`ending` is `null` while the game goes on, and otherwise `{"reason", "odds",
"result"}`. `result` is `null` only for a fifty-move or repetition ending with
a square in superposition whose measurement no apply has drawn. With nothing
in superposition the ending measures no square, and the kings decide the
result at once. A start that is already over has its ending before any move is applied, and a
fork of a finished game has the same ending, its result included.

### `bridge`

Each entry is one session on a fresh bridge, `{"lines": [{"send", "expect"}, ...]}`.
`send` is the request, as a JSON value the check writes on one line, or as a
string the check sends as it is, for a line that isn't JSON. `expect` is the
whole reply, and `null` for a blank line, which the bridge skips.

A line may instead check an explorer's record:
`{"record", "tags", "read"}`. `record` is the argument object of an
`explorer.record` request. The check sends that request, then compares the
record's tag pairs, in order, with `tags`, a list of `[tag, value]`. A record's
tag pairs are the lines before its movetext that read `[Tag "value"]`. It then
sends `record.read` with the record and expects `read` as the result, which
is `{"start", "ruleset", "moves", "endingMeasurement"}`. The value of `Date` is
written `"<any>"`, since a record carries the day it was written. A record line
takes a request id of its own: the ids of a session's requests count its lines
from 1, the record lines included, except in session 3, whose ids are what it
tests.

The check compares a reply with `expect` value by value. The string `"<any>"`
in `expect` matches any value, and every error `message` is written that way.
An object matches when it has the same keys and every value matches.

`"<any>"` stands for a value only where the specification leaves it open: an
error `message`; the outcomes the engine draws for an apply given
`"endingMeasurement": "random"` on a game with a square in superposition, with
the result and record tags that follow from them (the reply must still name
the squares the ending measures); the error code of a request that fails in two
of the bridge's own ways, since the reply may carry either; and, in a reply
that gives the spec export, the engine hash and the SDK release, so that every
1.0.x release checks against this file.

### `statistics`

Each entry is `{"fn", "args", "expect"}` or `{"fn", "args", "refuses": true}`.
`fn` is the function's name in the strength paper's appendix, and `args` the
list of its arguments in order. `expect` is the value the call returns. A number that is infinite is written as the
string `"inf"` or `"-inf"`. An entry with `refuses` expects the call to throw.

`expect` may hold fewer fields than the function returns. The check compares
the fields it holds.

`eloFromMatches` takes its matches as the strength paper defines a match, each an
object with `pgn`, `result`, `reason` and `openingPlies`, rather than as the npm
package's `PlayedMatch`. An `expect` of `"paired": null` means no matches made a pair.

## Values taken from the bridge

These expected values were copied from the replies of the SDK's own bridge
and then checked by hand against the specification, the rules and the PGN
paper. Bridge sessions are counted from 0 in the file's order, and a
session's lines from 0.

- Sessions 27 to 29, every line: "a decisive ending by measurement, its
  outcome given", "ending outcomes an apply refuses" and "record.read and a
  record played to its end".
- Session 13, "an ending by measurement that measures two squares", line 3:
  the `endingMeasurement` argument and the reply's `endingMeasurement`. The
  rest of the line was written by hand.
- The record lines (`{"record", "tags", "read"}`): session 10 lines 19 to 22,
  session 22 line 5, session 23 lines 10, 31 and 38, and session 25 line 10.

These lines were written for the bridge's earlier protocol, whose ops were
`env.*`, and were then translated to the explorer's ops and reply
shapes, keeping every number. Where a reply gained a field, such as an
ending's `odds`, its value was worked out from the documents. Every other line,
including every line of sessions 30 to 33, was written from the documents
alone.

## Tolerances

The check compares integers, strings, booleans and `null` exactly.

| Number | Tolerance |
| --- | --- |
| a plane value | 1e-6 |
| a number in a bridge reply or a square pair | 1e-9 |
| a coherence's argument (`radians`) | 1e-9 as an angle, so π and -π agree |
| a number `v` of the statistics | 1e-6 × max(1, \|v\|) |

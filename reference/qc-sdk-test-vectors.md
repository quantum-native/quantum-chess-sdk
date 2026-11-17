# Quantum Chess SDK test vectors

`qc-sdk-1.0-test-vectors.json` checks a build against version 1.0 of the SDK
specification (Sec. "Reporting a result"). The expected values were written from the
specification, the rules and the PGN paper, without reference to the SDK's
code, apart from the bridge lines listed under "Values taken from the bridge"
below. The file is archived with the specification, the npm package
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
  "start": "<position string>",          // left out for the usual start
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
whole reply, and `null` for a blank line, which the bridge skips. The session
named "bot.move" asks for the reference bot's move, which only the npm
package's bridge gives; another bridge implementation skips it.

A line may instead check an environment's record:
`{"record", "tags", "read"}`. `record` is the argument object of an
`env.record` request. The check sends that request, then compares the
record's tag pairs, in order, with `tags`, a list of `[tag, value]`. A record's
tag pairs are the lines before its movetext that read `[Tag "value"]`. It then
sends `record.check` with the record and expects `{"ok": true, "error": null}`,
and sends `record.read` with it and expects `read` as the result. The value of
`Date` is written `"<any>"`, since a record carries the day it was written.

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

## Values taken from the bridge

These expected values were copied from the replies of the SDK's own bridge
and then checked by hand against the specification, the rules and the PGN
paper. Bridge sessions are counted from 0 in the file's order, and a
session's lines from 0.

- Sessions 27 to 30, every line: "a decisive ending by measurement, its
  outcome given", "ending outcomes a step refuses", "record.read and a record
  played to its end" and "bot.move".
- Session 13, "an ending by measurement that measures two squares", line 3:
  the `ending` argument and the reply's `endingMeasurement`. The rest of the
  line was written by hand.
- The record lines (`{"record", "tags", "read"}`): session 10 lines 19 to 21,
  session 22 line 5, session 23 lines 10, 31 and 38, and session 25 line 10.

The specification doesn't give the move the reference bot chooses, so the
check by hand of session 30 covers what it does give: each move is legal
where it was asked, written as a step writes it, with the index the codec
gives it; a request sent again with nothing played since gets the same
move; and the refusals.

## Tolerances

The check compares integers, strings, booleans and `null` exactly.

| Number | Tolerance |
| --- | --- |
| a plane value | 1e-6 |
| a number in a bridge reply or a square pair | 1e-9 |
| a coherence's argument (`radians`) | 1e-9 as an angle, so π and -π agree |
| a rating of `bradleyTerry` | 1e-3 |
| any other number `v` of the statistics | 1e-6 × max(1, \|v\|) |

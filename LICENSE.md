# License

Three licenses cover this package and its source repository, by kind of file.

| What | Files | License |
|---|---|---|
| The engines | every `.wasm` file | Quantum Native Engine License 2.0, below |
| Reference games and test vectors | everything in `reference/` | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| The reference bot's strength run: its games, openings and results | `research/reference-bot/openings.json` and everything in `research/reference-bot/runs/` | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| SDK code and everything else | all other files | MIT License, below |

The MIT License does NOT apply to the engines.

The engines include open-source code.
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) lists it with its licenses.

---

## MIT License

Copyright (c) 2026 Quantum Realm Games LLC

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"),
excluding the engines described above, to deal in the Software
without restriction, including without limitation the rights to use, copy,
modify, merge, publish, distribute, sublicense, and/or sell copies of the
Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
DEALINGS IN THE SOFTWARE.

---

## Quantum Native Engine License 2.0

Copyright (c) 2026 Quantum Realm Games LLC, doing business as Quantum
Native. References to "Quantum Native" in this license mean Quantum Realm
Games LLC.

**The engines** are the compiled WebAssembly files, the `.wasm` files, in
this package and its source repository, including the Quantum Forge
simulator inside them.

### What you may do

You may use, copy and share the engines free of charge, for any purpose,
within the three limits below. That includes building, training, testing,
running and sharing AI players, bots and analysis tools for Quantum Chess,
and it includes research and teaching. Quantum Native claims no rights in
what you make or learn with the engines. You may publish it, benchmarks and
defect reports included, without asking.

### Limits

1. **No competing products.** You may not use the engines in anything you
   offer to others that lets people play Quantum Chess or any other game, or
   that people could use in place of a Quantum Native product, Quantum Forge
   included. This applies whether you charge for it or not.
2. **No reverse engineering.** You may not decompile or disassemble the
   engines, or extract source code, algorithms or model weights from them,
   except where the law gives you that right despite this license. Running
   the engines and studying their inputs, outputs, timing and memory use is
   not reverse engineering.
3. **No changes.** You may not modify the engines. Every copy you share must
   be whole and come with this license.

For anything these limits rule out, write to licensing@quantumnative.io.

### The rest

- **Open-source code.** The engines include open-source code listed in
  `THIRD-PARTY-NOTICES.md`. Its licenses still apply to it, and this license
  does not limit the rights they give you.
- **Patents.** This license covers any Quantum Native patent you need in
  order to use the engines as it allows.
- **Trademarks.** This license grants no rights in the names QUANTUM CHESS®,
  Quantum Native or Quantum Forge. You may use them to say accurately what
  your work uses or is about.
- **Ending.** This license ends for you if you break it, and you must then
  stop using the engines. It comes back if you fix the breach within 30 days
  of Quantum Native telling you about it.
- **Earlier versions.** You may apply this version to engines you received
  under an earlier version of this license.
- **No warranty.** THE ENGINES ARE PROVIDED "AS IS", WITHOUT WARRANTY OF ANY
  KIND, EXPRESS OR IMPLIED.
- **Liability.** TO THE EXTENT PERMITTED BY LAW, QUANTUM NATIVE IS NOT LIABLE
  FOR ANY INDIRECT, INCIDENTAL, SPECIAL, OR CONSEQUENTIAL DAMAGES ARISING
  FROM THE USE OF THE ENGINES, AND ITS AGGREGATE LIABILITY SHALL NOT EXCEED
  ONE HUNDRED US DOLLARS (USD 100).
- **Law.** California law governs this license. If a court strikes one term,
  the others stay.

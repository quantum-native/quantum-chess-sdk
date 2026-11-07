# License

This package contains two separately licensed components:

1. **SDK code** — all TypeScript/JavaScript source and declaration files
   in this package — licensed under the **MIT License** (Part A).
2. **Engine Binary** — the compiled engines this package carries, wherever
   they appear: the quantum engine `qc-game.wasm` (in this package as
   `dist/wasm/qc-game.wasm`, in this package's source repository as
   `src/quantum/wasm/qc-game.wasm`), the reference bot's engine
   `aqaqaq-<build>.wasm` (in this package and its source repository under
   `ai/`), each also in that repository's history, together with any
   successor or replacement compiled engine artifacts distributed in future
   versions —
   licensed under the **Quantum Native Engine License v1.1** (Part B). The MIT
   License does NOT apply to the Engine Binary.

---

## Part A — MIT License (SDK code)

MIT License

Copyright (c) 2026 Quantum Realm Games LLC

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"),
excluding the Engine Binary as defined above, to deal in the Software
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

## Part B — Quantum Native Engine License v1.1 (Engine Binary)

Copyright (c) 2026 Quantum Realm Games LLC, doing business as Quantum
Native. All rights reserved. References to "Quantum Native" in this
license mean Quantum Realm Games LLC.

Version 1.1 adds the research terms in Section 3 and replaces version
1.0 for the Engine Binary distributed with SDK 1.0.0 and later. You may
also apply version 1.1 to an Engine Binary you received under version
1.0.

### 1. Definitions

"Engine Binary" means the compiled engine artifact(s) distributed
with this package (currently `dist/wasm/qc-game.wasm` and
`ai/aqaqaq-<build>.wasm`), in the form distributed. "SDK" means this npm package. "SDK Package" means a
release of the SDK exactly as published to the public npm registry,
including its tarball. "Official App" means the Quantum Chess
applications and services operated by Quantum Native. "Sanctioned
Event" means a tournament, exhibition, or competition authorized in
writing by Quantum Native. "Research Output" means anything you produce
by running the Engine Binary: game records, positions, measurements,
statistics, ratings, benchmarks, datasets, figures, papers, and AI
players or evaluation functions you build or train with it.

### 2. Grant

Quantum Native grants you a non-exclusive, non-transferable, royalty-free,
worldwide license to run the Engine Binary, as distributed with the SDK
and invoked through the SDK's interfaces, solely to:

(a) develop, test, train, and operate AI players, bots, and analysis
    tools for Quantum Chess;
(b) play, and prepare entries for, the Official App and Sanctioned
    Events;
(c) conduct personal, educational, or research projects that are not
    themselves a game, product, or service offered to others; and
(d) study, benchmark, and publish research about Quantum Chess, about AI
    for it, and about the Engine Binary's behavior, as Section 3
    describes.

### 3. Research terms

(a) **Your outputs are yours.** Quantum Native claims no rights in your
    Research Output. You may publish, share, and license it on any terms
    you choose. An AI player you distribute that needs the Engine Binary
    to run still runs it under this license, and its users get the
    Engine Binary from an SDK Package.

(b) **Publication needs no permission.** You may publish results without
    notice to or approval from Quantum Native, including results that
    are unfavorable to the Engine Binary or that report defects in it.

(c) **Black-box testing is allowed.** Running the Engine Binary through
    the SDK's interfaces and studying what goes in and what comes out is
    not reverse engineering under Section 4(c). That includes checking
    it against the published rules and reference games, comparing it
    with other implementations, and measuring its timing, memory, and
    statistical behavior.

(d) **Archive copies.** You may keep unmodified copies of an SDK Package
    and deposit them, whole and with this license, in a public archive
    or replication package (for example Zenodo, Software Heritage, or a
    journal's supplementary material) so others can reproduce your
    work. Anyone who obtains the Engine Binary that way receives it
    under this license.

(e) **Your own computers.** Running the Engine Binary for your own work
    on machines you own or rent, including cloud instances and
    clusters, is not providing it as a hosted service under Section
    4(e). Letting other people submit positions, games, or jobs to it,
    or play against it, as a service is.

(f) **Citation.** If you publish work that uses the Engine Binary, please
    cite the SDK version and the `SDK_SPEC` values it reports (rules
    version, record format version, and engine SHA-256). This is a
    request, not a condition of the license.

### 4. Restrictions

Except as expressly permitted above, you may not:

(a) use the Engine Binary to power, in whole or in part, any other game,
    application, product, or service — including any chess variant —
    whether commercial or free;
(b) redistribute the Engine Binary except unmodified and as an
    unseparated part of an SDK Package, whether obtained from the
    public npm registry or deposited under Section 3(d);
(c) reverse engineer, decompile, disassemble, translate, or extract
    source code, algorithms, or models from the Engine Binary, except
    as Section 3(c) allows or to the extent a law expressly permits
    despite this restriction;
(d) modify the Engine Binary or remove or alter any notices; or
(e) sublicense, rent, lease, or provide the Engine Binary as a hosted
    service.

Commercial and product licensing is available separately:
licensing@quantumnative.io.

### 5. Patents

Quantum Native grants you a license, under any patent claims it owns or
controls, to use the Engine Binary as this license permits. No other
patent license is granted, expressly or by implication.

### 6. Trademarks; no other rights

No right or license is granted to any trademark, including QUANTUM
CHESS® (a registered trademark of Christopher Cantwell, U.S. Reg. No.
5,242,360, used under license by Quantum Realm Games LLC), "Quantum
Native", and "Quantum Forge". Naming the game, the SDK, or the Engine
Binary to describe your work accurately, as in a paper's title or a
citation, needs no license. All rights not expressly granted are
reserved.

### 7. Termination

This license terminates automatically if you breach it. If you cure the
breach within 30 days after Quantum Native notifies you of it, the
license is reinstated. On termination you must stop using the Engine
Binary and destroy your copies, except copies already deposited in a
public archive under Section 3(d), which stay there for others under
this license. Sections 3(a), 6, 8, and 9 survive termination.

### 8. No warranty

THE ENGINE BINARY IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED.

### 9. Limitation of liability

TO THE EXTENT PERMITTED BY LAW, QUANTUM NATIVE IS NOT LIABLE FOR ANY
INDIRECT, INCIDENTAL, SPECIAL, OR CONSEQUENTIAL DAMAGES ARISING FROM THE
USE OF THE ENGINE BINARY, AND ITS AGGREGATE LIABILITY SHALL NOT EXCEED
ONE HUNDRED US DOLLARS (USD 100).

### 10. General

This license is governed by the laws of the State of California, United States, without regard to its conflict-of-law rules. If any provision is unenforceable, the remainder stays in effect.

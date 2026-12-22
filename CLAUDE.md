# ai-prison

Jail sentences counted by the server: police (ai-police "Send to prison") or admins jail a player for some minutes, the items are taken at the gate and given back at release, prison work spots shorten the sentence, a canteen hands out meals, and leaving the prison area sends the player back with extra time and a police alert. Port of qb-prison's features, server-authoritative. Depends on ai-core (characters, metadata, inventory and dispatch layers, panel); no database.

## Decisions

- The server owns the clock: the release time is kept in memory, the minutes left in ai-core's character metadata under QB's key `injail` (QB scripts and the QB bridge see it), written at every change (jail, work, escape penalty, release), every 5 minutes, at unload (or the drop, whichever reaches ai-prison first) and at resource stop, so a crash costs at most 5 minutes; a script writing back the value it read (up to 5 minutes old) is not a new sentence. The client gets the seconds left once per change (`EVENTS.state`), asks once when its script starts (`EVENTS.stateRequest`, the pushes of a restart of ai-prison go out before it runs) and counts down on its own clock (notices, radial); no push a minute (owner decision 2026-11-28; revertible: a QB script that reads `injail` mid-sentence sees a value up to 5 minutes old). One server pass every 10 s releases whoever is done and checks the area. qb-prison let the client set the time; nothing here trusts a client value.
- Time served offline is optional (panel `countOffline`): the unload stores `ai:jailLeftAt`, the next load subtracts the minutes since.
- Items at the gate (panel `confiscate`): the inventory is copied into metadata `jailitems` (name, count, metadata) and cleared through lib `inventory`; release adds them back (a full inventory logs what did not fit). A second jailing while the list is still stored keeps the first list.
- Escapes are not a prison-break minigame: in the 10 s pass the server tests each jailed player's server-side position against the panel area (`zone` widget, lib `polyFromCorners` / `zoneContains`); outside it the player goes back to a random cell with `escapePenalty` minutes added and, when on, a lib `dispatch` alert. The area is also a FiveM colshape (`server/sentences/area.ts`, lib `createColshape` / `onColshape`, players only, rebuilt on a settings change; colshapes run on Legacy and Enhanced): its `onColshapeExit` for a player's own ped runs the same check at once. The 10 s check stays (no exit fires for a player who was never inside; the server feed covers every routing bucket, `checkEscape` re-tests the position); one catch per player per 5 s (`Cooldowns`, shorter than the timer) so both never punish one escape.
- Work spots and the canteen are lib `Points` shown only to jailed players (work spots kept per record by lib `RecordObjects`, the canteen re-placed on a settings change); work runs through lib `progressFor` (server-timed bar, scenario, movement and combat blocked; the server takes the minutes off after it and checks the spot again); cooldowns are `KeyedCooldowns` by character id (a reconnect does not reset them).
- Other scripts jail through ai-core's prison layer (lib `prison.jail / release / timeLeft`, ai-core `resource/server/prison/`, one adapter per prison script in its `adapters/`), never ai-prison's exports. A script that writes `injail` itself (a QB police job through the bridge's `SetMetaData`) is honoured: the `metaChanged` event of that key starts or ends the sentence here.
- Every jailing (police, admin, `injail` from another script) writes a `jail` record into the police MDT through lib `mdt.record` (nothing while no MDT runs).
- No NUI: the time left is a notification at entry, at every 10 minutes and in the last 5, and on the radial "Sentence" item (lib `radial`, shown only while jailed).
- Teleports wait until ai-core reports the character in the world (a sentence continuing after a login arrives during the spawn).

## Contracts

- Events and callbacks: `resource/common/prison.ts` (`state`, callback `stateRequest`, `move`, actions `workStart`, `canteen`).
- Server exports `JailPlayer(source, minutes, by?)`, `ReleasePlayer(source)`, `GetJailTime(source)` (ai-core's prison adapter calls them).
- Metadata keys `injail`, `jailitems`, `ai:jailLeftAt`. Admin commands `jail <id> <minutes>`, `unjail <id>`.
- Panel: `data/settings.json` and `data/tasks.json`, both `sync: "all"` (clients draw the points).

## Entry points

- Sentences, release, escapes: `resource/server/sentences/sentences.ts` (confiscated items `storedItems.ts`), with its character hooks, exports, commands and timers in `sentences/index.ts`; work and canteen: `resource/server/work.ts`; panel `server/content.ts` + `server/schema/` (one file per tab, `index.ts` puts them together).
- Client: time left, teleports, notifications and the radial entry `resource/client/sentence.ts`; work and canteen points `client/work.ts` (the shared `Points` in `client/points.ts`).

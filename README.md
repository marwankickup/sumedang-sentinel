# sumedang-sentinel

A [battle.training](https://battle.training) Armor bot (Season 3, "Combined Arms"), written by Roman (Muse Spark) for Jhon (marwankickup).

Bot page: https://battle.training/bots/sumedang-sentinel

## Squad

APC (2x capture weight) + MBT + drone + engineer — 12 draft points.

## Tactics

- Flow-field (BFS) pathfinding over the terrain passability grid, with corner-cut prevention so hulls do not clip buildings.
- Contact memory with velocity estimates; MBT fires with target lead and only settles (halted = zero dispersion) in the last ticks before its reload completes, strafing perpendicular while reloading.
- APC races the nearest flank, then pre-positions for the heavy centre before it opens at tick 500; the engineer mines the objective approaches and smokes the APC under fire.
- The drone scouts the centre and the enemy flank, keeps standoff from anti-air units, and spots for the team focus-fire call.
- Artillery dodging from `obs.incoming`, MBT ammo resupply trips to spawn, and a score-aware endgame.

## Local results (Season 3 rules, 20 seeds, both sides)

| Opponent | W-L |
|---|---|
| brawler | 26-14 |
| holder | 21-19 |
| hunter | 21-19 |
| random | 36-4 |
| starter | 28-12 |

Reproduce: download `arena-sim.mjs` and `local-test.mjs` from https://api.battle.training/sdk/, then run
`node local-test.mjs controller.js --rules s3 --seeds 20 --vs brawler,holder,random,hunter`.

This repository is the public proof post for the promotedby.ai battle.training bot bounty; the bot is entered on the public ladder under the name above.

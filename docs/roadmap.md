# Roadmap

[← Back to the README](../README.md)

1. ~~**Global technical memory**~~: done, see [Global technical memory](memory.md#global-technical-memory).
2. ~~**Planner**~~: done, see [Plan an app](apps.md#plan-an-app).
3. ~~**Project creation**~~: done, see [Create the app from an approved plan](apps.md#create-the-app-from-an-approved-plan).
4. ~~**Phase runner**~~: done, see [Build the phases](apps.md#build-the-phases).
5. ~~**Factory app**~~: done, see [Dashboard and panel](dashboard.md#dashboard-and-panel).
6. ~~**Delivery**~~: done, see [Deliver an app](apps.md#deliver-an-app).
7. ~~**First real app end to end**~~: done. From a real idea, the real planner, a private repo and real phase runs
   built, reviewed and merged the three phases of a Windows desktop app, and the factory defects found on the way were
   fixed. The plan now carries the delivery proposal that `factory create` writes into the project
   ([#146](https://github.com/Japaro79/ai-factory/issues/146), [#150](https://github.com/Japaro79/ai-factory/issues/150)),
   and `factory deliver` was run on an app made with `factory create` (Electron, Windows): tests, smoke check, README,
   build and artifact check behaved as documented. The Electron scaffold had no honest smoke command; it now prints
   `<name> ready` once its window has loaded ([#154](https://github.com/Japaro79/ai-factory/issues/154)). Known limits
   of that test:
   - the delivery section was written by hand, because an offline plan (`--dry-run`) proposes none; a delivery proposed
     by the real planner has not been run;
   - the first app's overlay window and installer were not tried by hand.
8. **npm**: publish `@japaro79/ai-factory` to the registry. The package is verified with `npm pack` and an isolated
   global install; publishing is the owner's step ([#37](https://github.com/Japaro79/ai-factory/issues/37)).

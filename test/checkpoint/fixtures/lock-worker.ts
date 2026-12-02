// Child process of the multi-process lock test: bumps a shared counter file under the store's lock.
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { CheckStore } from "../../../src/checkpoint/store.ts";

const [repo, counter, rounds] = process.argv.slice(2) as [string, string, string];
const store = new CheckStore(repo);
for (let i = 0; i < Number(rounds); i++) {
  await store.withLock(async () => {
    const n = Number(await readFile(counter, "utf8"));
    await sleep(5);
    await writeFile(counter, String(n + 1));
  });
}

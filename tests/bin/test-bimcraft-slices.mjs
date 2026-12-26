#!/usr/bin/env node
/* SPDX-License-Identifier: Apache-2.0 */
// time-limit: 600
/**
 * FX.1315: work that used to hold the page after a large model opened is read in slices. On a generated model
 * (tests/lib/bimcraft-large-model.mjs) the sliced property index and carbon total equal the whole run's, they give the
 * page back while they work, and they are dropped when the model is edited, closed or replaced.
 *
 *   node tests/bin/test-bimcraft-slices.mjs
 */
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const load = (p) => import(pathToFileURL(path.join(ROOT, p)).href);
const WebIFC = await load('app/ifc/api.js');
const { IfcModel } = await load('app/ifc-model.js');
const { ModelWriter } = await load('app/model-write.js');
const P = await load('app/ifc-props.js');
const C = await load('app/carbon-calc.js');
const { fileVersion, runNow, runSliced, followRounds } = await load('app/ifc-util.js');
await load('app/load-bearing.js');   // adds its field and its check to the index
const { largeModelIfc } = await load('tests/lib/bimcraft-large-model.mjs');

let bad = 0, good = 0;
const ok = (cond, label) => { if (cond) good++; else bad++; console.log((cond ? '  ok   ' : '  FAIL ') + label); };

const open = async () => {
  const ifc = await IfcModel.create(WebIFC, null);
  const model = await ifc.load(new TextEncoder().encode(largeModelIfc({ elements: 700, storeys: 4, values: 4 })), () => {});
  return { ifc, model, api: ifc.api, mid: model.modelID };
};
/** An index as plain data, so two can be compared. */
const plainIndex = (ix) => JSON.stringify({ fields: ix.fields, ids: ix.ids, keys: ix.keys, flags: ix.flags, values: ix.fields.map((f) => [f.id, [...ix.values(f.id)]]) });
/** Runs a sliced job beside a zero-delay timer, which only gets to tick when the job gives the thread back. */
const sliced = async (start) => {
  let ticks = 0, on = true;
  const tick = () => { if (!on) return; ticks++; setTimeout(tick, 0); };
  setTimeout(tick, 0);
  const value = await start();
  on = false;
  return { value, ticks };
};

console.log('== the helpers');
function* count(n) { let sum = 0; for (let i = 1; i <= n; i++) { yield; sum += i; } return sum; }
ok(runNow(count(100)) === 5050 && await runSliced(count(100), { sliceMs: 0 }) === 5050, 'the same value in one go and in slices');
let asked = 0;
ok(await runSliced(count(100), { sliceMs: 0, alive: () => ++asked < 5 }) === null && asked === 5, 'alive() false stops it, with null');

console.log('== follow-up jobs (the changes list)');
const rounds = followRounds(), done = [];
let follow = rounds(false);
follow(() => done.push('now'));
ok(done.join() === 'now', 'a small model: a job runs at once');
follow = rounds(true);
for (const n of [1, 2, 3]) follow(() => done.push(n));
let between = 0;
setTimeout(() => { between = done.length; }, 0);
ok(done.length === 1, 'a large model: the jobs wait');
await new Promise((r) => setTimeout(r, 50));
ok(done.join() === 'now,1,2,3' && between === 2, 'then each has a task of its own, in order');
follow = rounds(true);
follow(() => done.push('dropped'));
follow = rounds(true);
follow(() => done.push('kept'));
await new Promise((r) => setTimeout(r, 50));
ok(done.includes('kept') && !done.includes('dropped'), 'a new round drops the one before');

console.log('== the property index');
const a = await open();
const whole = P.propertyIndex(WebIFC, a.api, a.mid, a.model);
ok(whole.ids.length === 700 && whole.fields.some((f) => f.id === 'p:Element_Data.El value 1'), 'the whole run reads every element and its sets');
const b = await open();   // another copy: nothing read before, so the sliced run does the reading itself
const run = await sliced(() => P.propertyIndexAsync(WebIFC, b.api, b.mid, b.model, { sliceMs: 0 }));
ok(run.value !== null && plainIndex(run.value) === plainIndex(whole), 'the sliced index equals the whole one (fields, values, checks)');
ok(run.ticks > 20, 'and it gave the page back while it worked (' + run.ticks + ' times)');

// an edit part way: the engine counts it, and a job that watches the count is dropped
const version = fileVersion(b.api, b.mid);
let slices = 0;
const edited = await P.propertyIndexAsync(WebIFC, b.api, b.mid, b.model, { sliceMs: 0, alive: () => {
  if (++slices === 3) new ModelWriter(WebIFC, b.api, b.mid).run((x) => { x.upsertPset(b.model.classOf.keys().next().value, 'Edited', [['Now', 'IFCLABEL', 'yes']]); });
  return fileVersion(b.api, b.mid) === version;
} });
ok(edited === null && slices === 3 && fileVersion(b.api, b.mid) !== version, 'an edit part way drops it');
ok(P.propertyIndex(WebIFC, b.api, b.mid, b.model).fields.some((f) => f.id === 'p:Edited.Now'), 'and the next run reads the edited model');
b.ifc.close();
ok(fileVersion(b.api, b.mid) === -1, 'a closed model has no version, so work on it is dropped');

console.log('== the carbon total');
const w = () => new ModelWriter(WebIFC, a.api, a.mid);
const total = C.carbonTotal(w());
ok(total.kg > 0 && !total.empty, 'the whole run gives a figure (' + Math.round(total.kg) + ' kgCO2e)');
const c = await sliced(() => C.carbonTotalAsync(w(), { sliceMs: 0 }));
ok(JSON.stringify(c.value) === JSON.stringify(total), 'the sliced total equals the whole one');
ok(c.ticks > 20, 'and it gave the page back while it worked (' + c.ticks + ' times)');
ok(JSON.stringify(await C.readElementsAsync(w(), { sliceMs: 0 })) === JSON.stringify(C.readElements(w())), 'the elements read in slices are the same too');
let calls = 0;
ok(await C.carbonTotalAsync(w(), { sliceMs: 0, alive: () => ++calls < 4 }) === null && calls === 4, 'alive() false stops the total, with null');
a.ifc.close();

console.log('\n' + good + ' passed, ' + bad + ' failed');
process.exit(bad ? 1 : 0);

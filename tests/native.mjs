// Exercise an installed tarball. Run with a core size limit of zero on Linux.
import assert from 'node:assert/strict';
import {
	mkdtempSync,
	writeFileSync,
	readFileSync,
	copyFileSync,
	mkdirSync,
	rmSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'compute-acceptance-'));
const app = join(root, 'app');
const release = join(root, 'release');
const bun = process.execPath;
const deployCargo = process.argv.includes('--cargo');
function run(cwd, ...args) {
	const result = Bun.spawnSync([bun, ...args], {
		cwd,
		env: {
			...process.env,
			...(args[0]?.endsWith('.mjs')
				? { TMPDIR: root, TMP: root, TEMP: root }
				: {}),
			TELEMETRY_OFF: '1'
		},
		stdout: 'inherit',
		stderr: 'inherit'
	});
	assert.equal(result.exitCode, 0, args.join(' '));
}
async function serve(cwd, cmd, dev = false) {
	const probe = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch: () => new Response()
	});
	const port = String(probe.port);
	probe.stop(true);
	const server = Bun.spawn(cmd, {
		cwd,
		env: {
			...process.env,
			TMPDIR: dev ? root : cwd,
			PORT: port,
			HOST: '127.0.0.1',
			ABSOLUTE_HOST: '127.0.0.1',
			TELEMETRY_OFF: '1'
		},
		stdout: 'inherit',
		stderr: 'inherit'
	});
	const get = (route) =>
		fetch('http://127.0.0.1:' + port + '/' + route, {
			signal: AbortSignal.timeout(22000)
		});
	try {
		for (let i = 0; i < 100; i++) {
			if (server.exitCode !== null) throw Error('server stopped');
			if ((await get('health').catch(() => null))?.ok) break;
			await Bun.sleep(100);
		}
		const pid = await (await get('health')).text();
		assert.equal(await (await get('sum')).text(), '42');
		assert.equal(await (await get('threshold')).text(), 'true');
		assert.deepEqual(await (await get('bytes')).json(), [
			17 * 1024 ** 2,
			255,
			255
		]);
		assert.deepEqual(
			new Uint8Array(await (await get('stream')).arrayBuffer()),
			new Uint8Array([255, 0, 213])
		);
		if (dev) {
			const path = join(
				cwd,
				deployCargo ? 'cargoSum.rust/offset/src/lib.rs' : 'total.rs'
			);
			const original = readFileSync(path, 'utf8');
			const threshold = join(cwd, 'threshold.rs');
			const code = readFileSync(threshold, 'utf8');
			const binding = join(cwd, 'threshold.ts');
			const wrapper = readFileSync(binding, 'utf8');
			try {
				writeFileSync(path, original.replace('as f64', 'as f64 + 1.0'));
				let value = '';
				for (let i = 0; i < 100 && value !== '43'; i++) {
					await Bun.sleep(100);
					value = await (await get('sum')).text();
					assert.ok(['42', '43'].includes(value), value);
				}
				assert.equal(value, '43');
				// Change the actual ABI. Observe the regenerated TS binding and both
				// generations through the running Elysia route.
				writeFileSync(
					threshold,
					code.replace(
						/-> bool \{ enabled && [^}]+\}/,
						'-> u32 { if enabled && !values.is_empty() { min } else { 0 } }'
					)
				);
				let next = '';
				for (let i = 0; i < 150 && next !== '42'; i++) {
					await Bun.sleep(100);
					next = await (await get('threshold')).text();
					assert.ok(['true', '42'].includes(next), next);
				}
				assert.equal(next, '42');
				assert.match(readFileSync(binding, 'utf8'), /Output = number/);
				await Bun.sleep(500);
				assert.equal(await (await get('threshold')).text(), '42');
				console.log('Live Rust return type changed from bool to u32');
				assert.equal(await (await get('health')).text(), pid);
				console.log('Rust reloaded without restarting Elysia', pid);
			} finally {
				writeFileSync(path, original);
				writeFileSync(threshold, code);
				writeFileSync(binding, wrapper);
			}
			return;
		}
		assert.equal(await (await get('exit')).text(), 'EXIT');
		assert.equal(await (await get('sum')).text(), '42');
		// Bun may stay alive in its crash reporter until the scheduler kills it.
		const outcome = await (await get('crash')).text();
		assert.ok(['EXIT', 'TIMEOUT'].includes(outcome), outcome);
		console.log('Native abort outcome', outcome);
		assert.equal(await (await get('health')).text(), pid);
		assert.equal(await (await get('sum')).text(), '42');
		console.log(
			'Native abort contained. Server PID ' + pid + ' handled another call.'
		);
	} finally {
		server.kill();
		await server.exited;
	}
}
try {
	mkdirSync(app);
	mkdirSync(release);
	const spec = process.argv.slice(2).find((arg) => !arg.startsWith('--'));
	const pack = spec ? resolve(spec) : join(root, 'compute.tgz');
	if (!spec)
		run(
			process.cwd(),
			'pm',
			'pack',
			'--ignore-scripts',
			'--quiet',
			'--filename',
			pack
		);
	const deployed = process.argv.includes('--deploy');
	writeFileSync(
		join(app, 'package.json'),
		JSON.stringify({
			type: 'module',
			dependencies: {
				'@absolutejs/compute': 'file:' + pack,
				'@absolutejs/doctor': '0.3.0',
				...(deployed
					? {
							'@absolutejs/absolute':
								process.env.COMPUTE_TEST_ABSOLUTE ?? '0.20.0-beta.510',
							elysia: '2.0.0-rc.1',
							'@elysia/eden': '2.0.0-rc.1',
							typescript: '5.9.3',
							'@types/bun': '1.4.2'
						}
					: {})
			}
		})
	);
	run(app, 'install', '--ignore-scripts', '--omit', 'optional');
	copyFileSync(
		join(import.meta.dir, 'nativeDiagnostics.mjs'),
		join(app, 'diagnostics.mjs')
	);
	run(app, 'diagnostics.mjs');
	run(app, 'run', 'absolute-compute', 'init', 'total');
	// Only the throwaway fixture contains a fault. Never ship a crash trigger.
	const source = join(app, 'total.rs');
	writeFileSync(
		source,
		readFileSync(source, 'utf8').replace(
			'values.iter()',
			'if values[0] == -998 { std::process::exit(86); } if values[0] == -999 { std::process::abort(); }\n    values.iter()'
		)
	);
	copyFileSync(
		join(import.meta.dir, 'nativeReload.mjs'),
		join(app, 'reload.mjs')
	);
	run(app, 'reload.mjs');
	run(app, 'run', 'absolute-compute', 'build', 'total');
	run(app, 'run', 'absolute-compute', 'check', 'total');
	writeFileSync(
		join(app, 'run.ts'),
		`
import {createPool} from '@absolutejs/compute';
import total from './total';
import assert from 'node:assert/strict';
const pool=createPool({isolation:'process',maxWorkers:1, workerMiB:64, reserveMiB:96});
try {
 const output:number=await pool.run(total,new Int32Array([40,2]));
 assert.equal(output,42);
 assert.equal(await pool.run(total,new Int32Array()),0);
} finally {await pool.close();}
`
	);
	run(app, 'run.ts');
	run(app, 'run', 'absolute-compute', 'init', 'threshold');
	copyFileSync(
		join(import.meta.dir, 'nativeBindings.mjs'),
		join(app, 'bindings.mjs')
	);
	run(app, 'bindings.mjs');
	run(app, 'run', 'absolute-compute', 'init', 'packet', '--cargo');
	const path = join(app, 'packet.rust/src/lib.rs');
	const template = readFileSync(path, 'utf8');
	writeFileSync(
		path,
		template.slice(0, template.lastIndexOf('compute_task! {')) +
			`compute_task! {
struct Item { label: String, id: u64 }
struct Packet { items: Vec<Item>, data: Vec<u8>, samples: Vec<f64>, note: Option<String> }
fn echo(packet:Packet) -> Packet { packet }
}`
	);
	run(app, 'run', 'absolute-compute', 'bind', 'packet');
	run(app, 'run', 'absolute-compute', 'build', 'packet');
	writeFileSync(
		join(app, 'packet-test.ts'),
		`
import packet from './packet';
import {createPool} from '@absolutejs/compute';
import assert from 'node:assert/strict';
const pool=createPool({isolation:'process',maxWorkers:1,workerMiB:64,reserveMiB:96});
try {
const input={items:[{label:'你好',id:9007199254740993n}],data:new Uint8Array([0,255]),samples:new Float64Array([1.5,-2]),note:null};
assert.deepEqual(await pool.run(packet,input),input);
await assert.rejects(pool.run(packet,{...input,data:new Int8Array()}),/Invalid/);
const second={...input,note:'ok',samples:new Float64Array()};
assert.deepEqual(await pool.run(packet,second),second);
}finally{await pool.close();}
`
	);
	run(app, 'packet-test.ts');
	// Compile one contract into two separate libraries, including a Cargo task.
	const contract = join(app, 'catalog.types.rs');
	writeFileSync(
		contract,
		`compute_types! {
    Catalog;
    struct Item { name: String, qty: u32 }
    enum Issue { Empty, Invalid(String), Range((u32,u32)) }
}`
	);
	for (const name of ['lookup', 'review']) {
		const cargo = name === 'review';
		run(
			app,
			'run',
			'absolute-compute',
			'init',
			name,
			...(cargo ? ['--cargo'] : [])
		);
		const src = join(app, cargo ? 'review.rust/src/lib.rs' : 'lookup.rs');
		const template = readFileSync(src, 'utf8');
		const fn = cargo
			? 'fn review(value: Result<(String, u32), Issue>) -> Result<(String, u32), Issue> {value}'
			: 'fn lookup(item:Item) -> Result<(String, u32), Issue> {if item.name.is_empty(){Err(Issue::Empty)} else if item.qty==0{Err(Issue::Invalid(item.name))} else {Ok((item.name,item.qty))}}';
		writeFileSync(
			src,
			template.slice(0, template.lastIndexOf('compute_task! {')) +
				`include!("${cargo ? '../../' : ''}catalog.types.rs");
 compute_task! { use Catalog; ${fn} }`
		);
		run(app, 'run', 'absolute-compute', 'bind', name);
		run(app, 'run', 'absolute-compute', 'build', name);
	}
	writeFileSync(
		join(app, 'rich.ts'),
		`
import {createPool} from '@absolutejs/compute';
import lookup from './lookup';
import review from './review';
import assert from 'node:assert/strict';
const pool=createPool({isolation:'process',maxWorkers:1,workerMiB:64,reserveMiB:96});
try{
for(const [name,qty,expected] of [
 ['x',2,{ok:true,value:['x',2]}],
 ['',1,{ok:false,error:{kind:'Empty'}}],
 ['☃',0,{ok:false,error:{kind:'Invalid',value:'☃'}}]
] as const){
 const result=await pool.run(lookup,{name,qty});
 assert.deepEqual(result,expected);
 assert.deepEqual(await pool.run(review,result),expected);
}
const range={ok:false,error:{kind:'Range',value:[3,9]}} satisfies import('./review').Input;
assert.deepEqual(await pool.run(review,range),range);
// @ts-expect-error missing enum payload
await assert.rejects(pool.run(review,{ok:false,error:{kind:'Invalid'}}),/Invalid/);
// @ts-expect-error wrong tuple order
await assert.rejects(pool.run(review,{ok:true,value:[2,'x']}),/Invalid/);
}finally{await pool.close();}
`
	);
	run(app, 'rich.ts');
	copyFileSync(
		join(import.meta.dir, 'nativeWorkspace.mjs'),
		join(app, 'workspace.mjs')
	);
	run(app, 'workspace.mjs');
	run(app, 'run', 'absolute-compute', 'init', 'cargoSum', '--cargo');
	copyFileSync(
		join(import.meta.dir, 'nativeCargo.mjs'),
		join(app, 'cargo.mjs')
	);
	run(app, 'cargo.mjs');
	run(app, 'run', 'absolute-compute', 'build', 'cargoSum');
	run(app, 'run', 'absolute-compute', 'check', 'cargoSum');
	// Deployment must build from the locked source alone.
	rmSync(join(app, 'cargoSum.native'), { recursive: true, force: true });
	if (deployed) {
		run(app, 'run', 'absolute-compute', 'init', 'invert');
		const invert = join(app, 'invert.rs');
		const original = readFileSync(invert, 'utf8');
		writeFileSync(
			invert,
			original.slice(0, original.lastIndexOf('compute_task! {')) +
				`compute_task! {
fn invert(data: &[u8]) -> Vec<u8> { data.iter().map(|x| !x).collect() }
}`
		);
		run(app, 'run', 'absolute-compute', 'bind', 'invert');
		writeFileSync(
			join(app, 'absolute.config.ts'),
			"export default {buildDirectory:'build'}"
		);
		writeFileSync(
			join(app, 'server.ts'),
			`
import {networking,prepare} from '@absolutejs/absolute';
import {Elysia} from 'elysia';
import {createPool,bindTask} from '@absolutejs/compute';
import invert from './invert';
import total from './${deployCargo ? 'cargoSum' : 'total'}';
import threshold from './threshold';
const {absolutejs}=await prepare();
const pool=createPool({isolation:'process',maxWorkers:1,sharedMemory:true,timeoutMs:8000});
const sum=bindTask(pool,total);
export const server=new Elysia().use(absolutejs)
 .get('/health',()=>String(process.pid))
 .get('/sum',()=>sum.run(new Int32Array([40,2])))
 .get('/bytes',async()=>{
 const data=await pool.run(invert,new Uint8Array(17*1024**2),{binaryMiB:17});
 return [data.length,data[0],data.at(-1)];
 })
 .get('/stream',()=>new Response(pool.stream(invert,new ReadableStream<Uint8Array>({start(c){c.enqueue(new Uint8Array([0,255,42]));c.close();}}),{chunkBytes:2})))
 .get('/threshold',()=>pool.run(threshold,{values:new Uint16Array([42]),min:42,enabled:true}))
 .get('/exit',()=>sum.run(new Int32Array([-998])).catch(error=>error.code))
 .get('/crash',()=>sum.run(new Int32Array([-999])).catch(error=>error.code))
 .onStop(()=>pool.close())
 .use(networking);
`
		);
		writeFileSync(
			join(app, 'eden.ts'),
			`
import {treaty} from '@elysia/eden';
import type {server} from './server';
const api=treaty<typeof server>('localhost');
type Result=Awaited<ReturnType<typeof api.sum.get>>['data'];
type Exact<T>=0 extends (1 & T)?false:[T] extends [number|null]?[number|null] extends [T]?true:false:false;
const typed:Exact<Result>=true;
type Flag=Awaited<ReturnType<typeof api.threshold.get>>['data'];
const exact:0 extends (1 & Flag)?false:[Flag] extends [boolean|null]?[boolean|null] extends [Flag]?true:false:false=true;
import threshold from './threshold';
import {createPool} from '@absolutejs/compute';
const pool=createPool({isolation:'process'});
import packet from './packet';
import { Elysia } from 'elysia';
import lookup from './lookup';
const lookupApp=new Elysia().get('/lookup',()=>pool.run(lookup,{name:'x',qty:1}));
const lookupClient=treaty<typeof lookupApp>('localhost');
type Found=NonNullable<Awaited<ReturnType<typeof lookupClient.lookup.get>>['data']>;
const typedResult:0 extends (1 & Found)?false:Found extends import('./lookup').Output?true:false=true;
function narrow(item:Found){
 if(item.ok)return item.value[1].toFixed();
 if(item.error.kind==='Invalid')return item.error.value.toUpperCase();
 if(item.error.kind==='Range')return item.error.value[0].toFixed();
 // @ts-expect-error Empty has no payload
 return item.error.value;
}
const route=new Elysia().get('/packet',async()=> (await pool.run(packet,{items:[],data:new Uint8Array(),samples:new Float64Array(),note:null})).items.map(item=>item.label));
const client=treaty<typeof route>('localhost');
type Labels=Awaited<ReturnType<typeof client.packet.get>>['data'];
const labels:0 extends (1 & Labels)?false:[Labels] extends [string[]|null]?[string[]|null] extends [Labels]?true:false:false=true;
// @ts-expect-error Rust u64 must remain bigint
pool.run(packet,{items:[{label:'test',id:1}],data:new Uint8Array(),samples:new Float64Array(),note:null});
const ok:Promise<boolean>=pool.run(threshold,{values:new Uint16Array(),min:1,enabled:true});
 // @ts-expect-error Missing required argument
pool.run(threshold,{values:new Uint16Array(),min:1});
 // @ts-expect-error Wrong typed array
pool.run(threshold,{values:new Float32Array(),min:1,enabled:true});
`
		);
		run(
			app,
			'run',
			'tsc',
			'--noEmit',
			'--skipLibCheck',
			'--strict',
			'--target',
			'esnext',
			'--module',
			'esnext',
			'--moduleResolution',
			'bundler',
			'run.ts',
			'eden.ts',
			'rich.ts'
		);
		await serve(app, [bun, 'run', 'absolute', 'dev', 'server.ts'], true);
		run(app, 'run', 'absolute', 'prepare', 'server.ts');
		await serve(app, [
			bun,
			'run',
			'absolute',
			'start',
			'server.ts',
			'--prebuilt'
		]);
		run(app, 'run', 'absolute', 'compile', 'server.ts');
		const binary = join(release, 'compiled-server');
		copyFileSync(join(app, 'compiled-server'), binary);
		rmSync(app, { recursive: true, force: true });
		await serve(release, [binary]);
	}
} finally {
	rmSync(root, { recursive: true, force: true });
}

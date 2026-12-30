import { Worker } from "node:worker_threads";
/** Lock contention and storage failures are retriable, not evidence that a migration is needed. */
export class StoreUnavailable extends Error {}
/** Chord bundles a facet into one script: keep this thread self-contained. No user text enters its source. */
const source = `
const {parentPort}=require('node:worker_threads');
const {DatabaseSync}=require('node:sqlite');
let db;
const statements=new Map();
// One outstanding command at a time, one WAL read transaction per file.
parentPort.on('message',({file,sql,args})=>{
 try{
  let rows=[];
  if(file){
   db=new DatabaseSync(file,{readOnly:true,timeout:1500});
   db.exec('BEGIN');
  }else if(sql){
   if(!statements.has(sql))statements.set(sql,db.prepare(sql));
   rows=statements.get(sql).all(...args);
  }else{
   statements.clear();db?.close();db=undefined;
  }
  parentPort.postMessage({rows});
 }catch(e){
  parentPort.postMessage({unavailable:!!file||[5,6,10,14].includes(e.errcode&255)});
 }
});`;
/** A network search reuses its own thread; it never shares a connection or response with another caller. */
export class StoreReader {
	#thread?: Worker;
	async send(command: { file?: string; sql?: string; args?: (string | number)[] }) {
		this.#thread ??= new Worker(source, { eval: true, execArgv: [] });
		const thread = this.#thread;
		return new Promise<Record<string, unknown>[]>((resolve, reject) => {
			const cleanup = () => {
				thread.off("error", failed);
				thread.off("exit", failed);
				thread.off("message", receive);
			};
			const failed = () => {
				cleanup();
				this.#thread = undefined;
				reject(new StoreUnavailable());
			};
			const receive = ({ rows, unavailable }: { rows?: Record<string, unknown>[]; unavailable?: boolean }) => {
				cleanup();
				if (rows) resolve(rows);
				else reject(unavailable ? new StoreUnavailable() : new Error("Unknown store format"));
			};
			thread.once("error", failed);
			thread.once("exit", failed);
			thread.once("message", receive);
			thread.postMessage(command);
		});
	}
	all(sql: string, ...args: (string | number)[]) {
		return this.send({ sql, args });
	}
	async dispose() {
		await this.#thread?.terminate();
	}
}

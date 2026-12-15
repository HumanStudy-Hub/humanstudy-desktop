import {test} from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {mkdtempSync,rmSync,readFileSync,existsSync,cpSync,mkdirSync} from 'node:fs'
import {join,dirname} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath,pathToFileURL} from 'node:url'
const here=dirname(fileURLToPath(import.meta.url)),appRoot=join(here,'../..')
const temp=mkdtempSync(join(tmpdir(),'editable-project-'))
const fixture={root:join(temp,'projects'),packaged:false,appRoot}
globalThis.__projectTest=fixture
const previous=Object.getOwnPropertyDescriptor(process,'resourcesPath')
Object.defineProperty(process,'resourcesPath',{value:join(temp,'resources'),configurable:true})
mkdirSync(fixture.root);mkdirSync(process.resourcesPath)
await build({entryPoints:[join(here,'projects.ts')],bundle:true,platform:'node',format:'esm',outfile:join(temp,'projects.mjs'),logLevel:'error',plugins:[{name:'electron-test-wiring',setup(b){
 b.onResolve({filter:/^(electron|\.\/settings|\.\/pack)$/},a=>({path:a.path,namespace:'project-fixture'}))
 b.onLoad({filter:/.*/,namespace:'project-fixture'},a=>({contents:a.path==='electron'?`export const app={get isPackaged(){return globalThis.__projectTest.packaged},getAppPath:()=>globalThis.__projectTest.appRoot,getPath:n=>globalThis.__projectTest.root+'/../app-'+n};export const shell={trashItem:async()=>{throw Error('not used')}}`:a.path==='./settings'?`export const ensureProjectsRoot=()=>globalThis.__projectTest.root;export const getSettings=()=>({projectsRoot:globalThis.__projectTest.root})`:`export const installPack=async()=>{}`,loader:'js'}))
}}]})
const {createProject,listProjects,isInside,isWithin}=await import(pathToFileURL(join(temp,'projects.mjs')))
process.on('exit',()=>{rmSync(temp,{recursive:true,force:true});delete globalThis.__projectTest;if(previous)Object.defineProperty(process,'resourcesPath',previous);else delete process.resourcesPath})
function check(dir){
 const p=JSON.parse(readFileSync(join(dir,'protocol.json'),'utf8'))
 assert.ok(existsSync(join(dir,'.humanstudy/project.json')))
 assert.equal(readFileSync(join(dir,'paper.pdf')).subarray(0,5).toString(),'%PDF-')
 assert.equal(p.schema_version,'1')
 assert.equal(p.meta.sources.paper.file,'paper.pdf')
 assert.ok(existsSync(join(dir,'artifacts/preview.html')))
 assert.equal(JSON.parse(readFileSync(join(dir,'program.json'),'utf8')).extensions.scholarly.profile,'scholarly-v1')
}
test('actual project creation produces an editable offline sample and lists its paper and program',async()=>{
 const dir=await createProject({name:'Sample',sample:true});check(dir)
 const list=await listProjects();assert.equal(list[0].hasPaper,true);assert.equal(list[0].hasProgram,true)
 const edited=join(dir,'protocol.json');const fs=await import('node:fs/promises');await fs.writeFile(edited,'{"myEdit":true}')
 const next=await createProject({name:'Sample',sample:true});assert.notEqual(next,dir);check(next)
 assert.equal(readFileSync(edited,'utf8'),'{"myEdit":true}')
})
test('packaged creation reads resources/sample independently of the source checkout',async()=>{
 fixture.packaged=true;cpSync(join(appRoot,'resources/protocol-sample'),join(process.resourcesPath,'sample'),{recursive:true})
 const dir=await createProject({name:'Packaged sample',sample:true});check(dir)
 rmSync(join(process.resourcesPath,'sample/sourcetext/paper.txt'))
 await assert.rejects(createProject({name:'Incomplete package',sample:true}),/required sample asset/)
 assert.equal((await listProjects()).some(p=>p.name==='Incomplete package'),false,'an incomplete project must never be listed as usable')
 fixture.packaged=false
})
test('sample cannot replace a user-selected paper',async()=>{
 await assert.rejects(createProject({name:'Conflict',sample:true,pdfPath:join(appRoot,'resources/protocol-sample/paper.pdf')}),/sample.*PDF|sample.*paper/i)
 assert.equal(existsSync(join(fixture.root,'Conflict')),false)
})

test('containment: siblings and parents are outside; on Windows a differently cased path is the same folder',()=>{
  const root=join(temp,'projects')
  assert.ok(isWithin(root,root)&&!isInside(root,root))
  assert.ok(isInside(root,join(root,'a','paper.pdf')))
  assert.ok(!isInside(root,root+'2')&&!isInside(root,join(root,'..','x')))
  assert.ok(isInside(root,join(root,'..notes.md')),'a name starting with .. is still inside')
  if(process.platform==='win32'){
    // Tools report the same folder as C:\Users\... and c:\users\...; NTFS treats them as one.
    const flip=s=>s.replace(/^[A-Za-z]:/,d=>d===d.toUpperCase()?d.toLowerCase():d.toUpperCase()).replace(/projects/,'PROJECTS')
    assert.ok(isInside(root,flip(join(root,'a','paper.pdf'))))
    assert.ok(isWithin(flip(root),root))
  }
})
test('the project list counts finished simulations (a run folder with its results page) as results',async()=>{
 const dir=await createProject({name:'Counted'})
 const fs=await import('node:fs/promises')
 const count=async()=>(await listProjects()).find(p=>p.dir===dir).artifactCount
 const before=await count()
 await fs.mkdir(join(dir,'artifacts/simulations/2026-11-09-1200'),{recursive:true});await fs.writeFile(join(dir,'artifacts/simulations/2026-11-09-1200/results.html'),'<p>x</p>')
 await fs.mkdir(join(dir,'artifacts/simulations/2026-11-09-1300'),{recursive:true});await fs.writeFile(join(dir,'artifacts/simulations/2026-11-09-1300/progress.json'),'{}')
 await fs.mkdir(join(dir,'artifacts/simulations/.operator'),{recursive:true})
 assert.equal(await count(),before+1,'one finished run; an unfinished run and the engine folder do not count')
})
test('a paper imported with its supplements: the paper becomes paper.pdf, the others go to sources/ and into the build request',async()=>{
 const fs=await import('node:fs/promises'),pick=join(temp,'picked');mkdirSync(pick,{recursive:true})
 await fs.writeFile(join(pick,'main.pdf'),'%PDF-1.4 main');await fs.writeFile(join(pick,'appendix.pdf'),'%PDF-1.4 appendix');await fs.writeFile(join(pick,'instructions.docx'),'docx')
 const dir=await createProject({name:'With materials',pdfPath:join(pick,'main.pdf'),materials:[join(pick,'appendix.pdf'),join(pick,'instructions.docx'),join(pick,'main.pdf')]})
 assert.equal(readFileSync(join(dir,'paper.pdf'),'utf8'),'%PDF-1.4 main')
 assert.equal(readFileSync(join(dir,'sources/appendix.pdf'),'utf8'),'%PDF-1.4 appendix')
 assert.ok(existsSync(join(dir,'sources/instructions.docx')))
 assert.ok(!existsSync(join(dir,'sources/main.pdf')),'the paper is not copied twice')
 const build=JSON.parse(readFileSync(join(dir,'.humanstudy/paper-build.json'),'utf8'))
 assert.equal(build.status,'pending');assert.deepEqual(build.materials,['sources/appendix.pdf','sources/instructions.docx'])
 await assert.rejects(createProject({name:'No paper',materials:[join(pick,'appendix.pdf')]}),/paper/)
 await assert.rejects(createProject({name:'Too many',pdfPath:join(pick,'main.pdf'),materials:Array.from({length:21},()=>join(pick,'appendix.pdf'))}),/at most/)
})
test('supplement names are ones the study/cloud transfer keeps, unique ignoring case',async()=>{
 const {portableName}=await import(pathToFileURL(join(temp,'projects.mjs')))
 const taken=new Set(['data.csv'])
 assert.equal(portableName('Data.csv','sources',taken),'Data 2.csv')
 for(const raw of ['aux.instrument.pdf','appendix.','.appendix.pdf','results: round 1.csv','con.txt',' . ']){
  const name=portableName(raw,'sources',new Set())
  assert.ok(name&&!name.startsWith('.')&&!/[.: ]$/.test(name)&&!/^(con|aux)(\.|$)/i.test(name),`${raw} -> ${name}`)
 }
})

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,writeFile,symlink,rename} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {scanProject,readProjectWorksheet,readProjectArtifact,isWithin} from '../src/project.ts';
import {readRegularFile} from '../src/runner.ts';
import {makeWorkbook} from '../src/demo.ts';

async function fixture(){
  const directory=await mkdtemp(join(tmpdir(),'listing-boundary-'));
  const root=join(directory,'project'),outside=join(directory,'outside');
  await mkdir(root);await mkdir(outside);
  await writeFile(join(outside,'note.txt'),'SYNTHETIC_OUTSIDE_CANARY');
  await writeFile(join(outside,'spec.xlsx'),makeWorkbook([{name:'Cover',rows:[['SYNTHETIC_OUTSIDE_CANARY']]}]));
  return {directory,root,outside};
}

test('project reads reject an external intermediate directory junction or symlink',async()=>{
  const {directory,root,outside}=await fixture();
  try{
    await symlink(outside,join(root,'linked'),process.platform==='win32'?'junction':'dir');
    await assert.rejects(readProjectArtifact(root,'linked/note.txt'),/PROJECT_PATH_OUTSIDE_ROOT/);
    await assert.rejects(readProjectWorksheet(root,'linked/spec.xlsx','sheet-1'),/PROJECT_PATH_OUTSIDE_ROOT/);
    assert.equal((await scanProject(root)).total,0);
  }finally{await rm(directory,{recursive:true,force:true});}
});

test('project reads preserve legal nested names, root aliases and actual case semantics',async()=>{
  const {directory,root}=await fixture();
  try{
    await mkdir(join(root,'..legal'));await writeFile(join(root,'..legal','note.txt'),'SYNTHETIC_INSIDE');
    assert.equal(isWithin(root,join(root,'..legal')),true);
    assert.equal(isWithin(root,join(directory,'project-other')),false);
    assert.equal((await readProjectArtifact(root,'..legal/note.txt')).text,'SYNTHETIC_INSIDE');
    await symlink(root,join(directory,'alias'),process.platform==='win32'?'junction':'dir');
    assert.equal((await readProjectArtifact(join(directory,'alias'),'..legal/note.txt')).text,'SYNTHETIC_INSIDE');
    if(process.platform==='win32')assert.equal((await readProjectArtifact(root.toUpperCase(),'..LEGAL/NOTE.TXT')).text,'SYNTHETIC_INSIDE');
    await assert.rejects(readProjectArtifact(root,'../outside/note.txt'),/PROJECT_PATH_OUTSIDE_ROOT/);
  }finally{await rm(directory,{recursive:true,force:true});}
});

test('bounded regular-file read rejects a directory replaced by an external junction',async()=>{
  const {directory,root,outside}=await fixture();
  try{
    const nested=join(root,'data');await mkdir(nested);
    const target=join(nested,'note.txt');await writeFile(target,'SYNTHETIC_INSIDE');
    await rename(nested,join(root,'original'));
    await symlink(outside,nested,process.platform==='win32'?'junction':'dir');
    await assert.rejects(readRegularFile(target,1024,root),/PROJECT_PATH_OUTSIDE_ROOT/);
  }finally{await rm(directory,{recursive:true,force:true});}
});

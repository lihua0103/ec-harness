import { KnowledgeService } from '../src/service.ts';
const [path, principalJson, inputJson] = process.argv.slice(2);
const service = new KnowledgeService(path);
process.send({ready:true});
process.once('message', () => {
  try { process.send({result:service.bindKnowledge(JSON.parse(principalJson),JSON.parse(inputJson))}); }
  catch (error) { process.send({error:String(error)}); process.exitCode=1; }
  finally { service.close(); process.disconnect(); }
});

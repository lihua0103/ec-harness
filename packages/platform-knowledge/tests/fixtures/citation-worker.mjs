// Independent PG writer, coordinated by knowledge-integrity.test.mjs.
import { KnowledgeService } from '../../src/service.ts';
const service = new KnowledgeService(process.argv[2]);
process.once('message', ({ snapshot, runId, actor }) => {
  try {
    const result = service.cite(snapshot.context, runId, snapshot, snapshot.records, actor);
    process.send({ inserted: result.recorded.length });
  } finally {
    service.close();
    process.disconnect();
  }
});
process.send({ ready: true });

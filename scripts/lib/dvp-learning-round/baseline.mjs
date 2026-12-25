/** 人工基线母本登记：查 /templates/by-sha，未注册时才 POST /templates/register。 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { codedError } from './errors.mjs';

export function sha256OfFile(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function resultOf(response) {
  return response?.json && typeof response.json === 'object' && 'result' in response.json
    ? response.json.result
    : response?.json;
}

export async function ensureBaselineTemplate({ client, baselinePath, sourceProject, pluginId = 'dm-dvp', note, sha256 }) {
  const digest = sha256 ?? sha256OfFile(baselinePath);
  const lookup = await client.templateBySha({ pluginId, sha256: digest });
  if (lookup.status >= 300 || lookup.json?.ok === false) {
    throw codedError('TEMPLATE_LOOKUP_FAILED', `HTTP ${lookup.status}`);
  }
  const existing = resultOf(lookup)?.template ?? null;
  if (existing !== null) {
    return { sha256: digest, registered: false, template: existing };
  }
  const bytes = readFileSync(baselinePath);
  const registered = await client.registerTemplate({
    pluginId,
    sourceProject,
    note: note ?? `${sourceProject} DVP 学习轮人工基线`,
    assetBase64: bytes.toString('base64'),
    sha256: digest,
  });
  if (registered.status >= 300 || registered.json?.ok === false) {
    throw codedError('TEMPLATE_REGISTER_FAILED', `HTTP ${registered.status}`);
  }
  return { sha256: digest, registered: true, template: resultOf(registered) ?? null };
}

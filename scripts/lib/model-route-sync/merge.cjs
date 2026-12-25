// 合并运行期 cordis.patch.yml 中界面新增的供应商/模型与默认选择。
const { loadYaml } = require('./yaml.cjs');

const CUSTOM_TAGS = [{ tag: 'tag:yaml.org,2002:js', resolve: (value) => value }];

class LivePatchParseError extends Error {
  constructor(message) {
    super(message);
    this.name = 'LivePatchParseError';
  }
}

function parsePatch(yaml, text, label, ErrorType) {
  const document = yaml.parseDocument(text, { customTags: CUSTOM_TAGS });
  if (document.errors[0] !== undefined) throw new ErrorType(`${label}解析失败: ${document.errors[0].message}`);
  if (!yaml.isSeq(document.contents)) throw new ErrorType(`${label}必须是 YAML 序列`);
  return document;
}

function findEntry(document, yaml, id) {
  return document.contents.items.find((item) => yaml.isMap(item) && item.get('id') === id);
}

function providersOf(document, yaml) {
  const providers = findEntry(document, yaml, 'llm-pi-ai')?.getIn(['config', 'providers']);
  return yaml.isMap(providers) ? providers : undefined;
}

function readDefault(document, yaml) {
  const config = findEntry(document, yaml, 'agent-default-model')?.get('config');
  if (!yaml.isMap(config)) return undefined;
  const provider = config.get('provider');
  const model = config.get('model');
  if (typeof provider !== 'string' || provider.length === 0) return undefined;
  if (typeof model !== 'string' || model.length === 0) return undefined;
  const reasoningEffort = config.get('reasoningEffort');
  return {
    provider,
    model,
    reasoningEffort: typeof reasoningEffort === 'string' && reasoningEffort.length > 0 ? reasoningEffort : undefined,
  };
}

function modelIdsOf(providerValue, yaml) {
  const models = yaml.isMap(providerValue) ? providerValue.get('models') : undefined;
  if (!yaml.isSeq(models)) return [];
  return models.items
    .filter((model) => yaml.isMap(model) && typeof model.get('id') === 'string')
    .map((model) => model.get('id'));
}

function hasProviderModel(providers, yaml, provider, modelId) {
  if (!yaml.isMap(providers)) return false;
  const pair = providers.items.find((item) => item.key?.value === provider);
  if (!pair) return false;
  return modelIdsOf(pair.value, yaml).includes(modelId);
}

// lastSourceDefault：上次同步时源的默认。live 默认等于它=用户没改过，跟随源；不等于它=用户改过，保留。
function mergeWebPatch({ renderedText, liveText, source, lastSourceDefault }) {
  const sourceDefault = source.routes.default;
  const result = {
    text: renderedText,
    default: {
      provider: sourceDefault.provider,
      model: sourceDefault.model,
      reasoningEffort: sourceDefault.reasoningEffort,
    },
    defaultSource: 'source',
    kept: { providers: [], models: [] },
  };
  if (liveText === undefined || liveText === null || liveText.trim() === '') return result;

  const yaml = loadYaml();
  const renderedDoc = parsePatch(yaml, renderedText, '渲染结果', Error);
  const liveDoc = parsePatch(yaml, liveText, '现有 web 补丁', LivePatchParseError);
  const renderedProviders = providersOf(renderedDoc, yaml);
  const liveProviders = providersOf(liveDoc, yaml);
  const kept = { providers: [], models: [] };

  if (renderedProviders && liveProviders) {
    for (const livePair of liveProviders.items) {
      const providerName = livePair.key?.value;
      if (typeof providerName !== 'string') continue;
      if (!Object.hasOwn(source.routes.providers, providerName)) {
        renderedProviders.items.push(new yaml.Pair(livePair.key.clone(), livePair.value.clone()));
        kept.providers.push(providerName);
        kept.models.push(...modelIdsOf(livePair.value, yaml));
        continue;
      }
      const renderedPair = renderedProviders.items.find((item) => item.key?.value === providerName);
      const renderedModels = yaml.isMap(renderedPair?.value) ? renderedPair.value.get('models') : undefined;
      if (!yaml.isSeq(renderedModels)) continue;
      const sourceModels = new Set(source.routes.providers[providerName].models.map((model) => model.id));
      const liveModels = yaml.isMap(livePair.value) ? livePair.value.get('models') : undefined;
      if (!yaml.isSeq(liveModels)) continue;
      const seen = new Set(sourceModels);
      for (const liveModel of liveModels.items) {
        const modelId = yaml.isMap(liveModel) ? liveModel.get('id') : undefined;
        if (typeof modelId !== 'string' || seen.has(modelId)) continue;
        seen.add(modelId);
        renderedModels.items.push(liveModel.clone());
        kept.models.push(modelId);
      }
    }
  }

  const liveDefault = readDefault(liveDoc, yaml);
  const hasLastSource =
    typeof lastSourceDefault?.provider === 'string' && typeof lastSourceDefault?.model === 'string';
  const liveChanged =
    liveDefault !== undefined &&
    hasLastSource &&
    (liveDefault.provider !== lastSourceDefault.provider || liveDefault.model !== lastSourceDefault.model);
  let defaultSource = 'source';
  if (liveChanged && renderedProviders && hasProviderModel(renderedProviders, yaml, liveDefault.provider, liveDefault.model)) {
    defaultSource = 'runtime';
    result.default = {
      provider: liveDefault.provider,
      model: liveDefault.model,
      reasoningEffort: liveDefault.reasoningEffort ?? sourceDefault.reasoningEffort,
    };
    const renderedDefaultConfig = findEntry(renderedDoc, yaml, 'agent-default-model')?.get('config');
    if (!yaml.isMap(renderedDefaultConfig)) throw new Error('渲染结果缺少 agent-default-model config');
    renderedDefaultConfig.set('provider', result.default.provider);
    renderedDefaultConfig.set('model', result.default.model);
    renderedDefaultConfig.set('reasoningEffort', result.default.reasoningEffort);
  }

  if (kept.providers.length === 0 && kept.models.length === 0 && defaultSource === 'source') return result;
  return { text: String(renderedDoc), default: result.default, defaultSource, kept };
}

module.exports = { LivePatchParseError, mergeWebPatch };

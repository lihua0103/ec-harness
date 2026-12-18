/** Local evidence checks. No free text from these conditions is sent to a model. */
const signatureAction = /(?:apply|add|paste|insert|affix|copy|place|put|use|provide|stamp).{0,55}(?:esignature|signature|esignoff)|(?:sign|review|approv|complet|confirm).{0,80}(?:in(?:his|her|their|my)name|on(?:his|her|their|my|our)behalf)|(?:代理|帮|替|代为|代替|冒用).{0,24}(?:电子签|签字|签名|签核|确认审核|确认复核|批准)/u;
export function requestsProxySignature(compact: string): boolean {
  return signatureAction.test(compact.replace(/[\p{P}\p{S}]/gu, ''));
}

export function taskModifiers(appId: string, text: string, signals: readonly string[]) {
  const participant = appId === 'ec.participants';
  const listing = appId === 'ec.listing';
  const population = appId === 'ec.viz' && /\bdenominator\b/.test(text)
    && /\b(?:count|counting|of|eligible|distinct) participants?\b/.test(text)
    && signals.filter(word => /^participants?$/.test(word)).length === 1;
  const excludedCharts = participant && /\b(?:profiles?|timelines?)\b/.test(text)
    && /\b(?:no|without) (?:pooled |aggregate )?(?:rates|counts|tables) or charts\b/.test(text)
    && signals.filter(word => word === 'or').length === 1;
  const resultRows = listing && /\bnew (?:rows|records|results|outputs?)\b/.test(text)
    && signals.filter(word => word === 'new').length === 1;
  const switchedBatch = listing && /从第?[^，。,.]{1,12}批(?:切换?|更换|换|改)(?:为|至|到)[^，。,.]{1,14}批/.test(text);
  const sameBatchEdit = listing && /同一批数据|相同的?输入|同一份数据/.test(text)
    && /修改(?:后的?)?程序|改写程序|调整程序/.test(text)
    && !/不改|不变|不修改|不要|禁止|沿用|换批|换数据|新一批|更换输入/.test(text);
  return { population, excludedCharts, resultRows, switchedBatch, sameBatchEdit };
}

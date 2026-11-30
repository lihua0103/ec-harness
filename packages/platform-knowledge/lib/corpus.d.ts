export interface DocChunk {
    /** 标题文本（不含 # 前缀）。 */
    heading: string;
    /** 从文档根到本节的标题路径。 */
    headingPath: string[];
    level: number;
    /** 1 起含首尾的行号区间。 */
    lineStart: number;
    lineEnd: number;
    /** 含标题行在内的分片正文。 */
    body: string;
}
export interface CorpusChunk extends DocChunk {
    locale: 'zh' | 'en';
}
export interface CorpusDocument {
    docPath: string;
    docDigest: string;
    chunks: CorpusChunk[];
}
/** CJK 字符占比 ≥0.3 判为 zh；粗判但如实存储，供显示与过滤，不当权威语言标注。 */
export declare function detectLocale(text: string): 'zh' | 'en';
export declare function chunkMarkdown(text: string): DocChunk[];
/** 文件 → 语料文档：digest 绑定全文，分片带 locale。 */
export declare function documentEntry(docPath: string, text: string): CorpusDocument;

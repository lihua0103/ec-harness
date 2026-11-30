import { type Bundle, type ChartSpec, type Dataset, type Layout } from './spec.js';
export interface DatasetSummary {
    id: string;
    name: string;
    rowCount: number;
    columns: Array<{
        key: string;
        label: string;
        type: string;
    }>;
}
export declare class VizStore {
    private readonly datasets;
    private readonly specs;
    private readonly layouts;
    putDataset(input: Dataset): Dataset;
    getDataset(id: string): Dataset;
    listDatasets(): DatasetSummary[];
    allDatasets(): Dataset[];
    datasetDigest(id: string): string;
    putSpecs(input: ChartSpec[]): ChartSpec[];
    /** No shared state changes until the entire detached candidate passes. */
    putPage(input: ChartSpec[], inputLayout: Layout): void;
    putLayout(layout: Layout): Layout;
    bundle(pageId: string): Bundle;
    describe(): {
        datasets: DatasetSummary[];
        specs: Array<{
            id: string;
            title: string;
            type: string;
            mode: string;
        }>;
        pages: Array<{
            pageId: string;
            title?: string;
            items: number;
        }>;
    };
}

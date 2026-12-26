/* tslint:disable */
/* eslint-disable */

/**
 * Owns the WebGPU surface, pipelines, and animation state for the page.
 */
export class Stencil {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Draws the analytic field, migrating dust, and native-pixel grade.
     */
    render(timestamp_ms: number): void;
    /**
     * Reconfigures the WebGPU surface at the budgeted physical pixel size.
     */
    resize(width: number, height: number): void;
}

/**
 * Connects a canvas to the browser's WebGPU adapter and builds the renderer.
 *
 * `hue_deg` rotates the brand palette with the standard CSS `hue-rotate`
 * matrix (sRGB); omit or pass 0 for the stock colors. Grays — grain, grade
 * speckle — are hue-invariant, so this equals filtering the whole frame.
 */
export function create_stencil(canvas: HTMLCanvasElement, hue_deg?: number | null): Promise<Stencil>;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_stencil_free: (a: number, b: number) => void;
    readonly create_stencil: (a: number, b: number) => number;
    readonly stencil_render: (a: number, b: number, c: number) => void;
    readonly stencil_resize: (a: number, b: number, c: number) => void;
    readonly __wasm_bindgen_func_elem_1494: (a: number, b: number, c: number, d: number) => void;
    readonly __wasm_bindgen_func_elem_396: (a: number, b: number, c: number, d: number) => void;
    readonly __wasm_bindgen_func_elem_396_2: (a: number, b: number, c: number, d: number) => void;
    readonly __wasm_bindgen_func_elem_396_3: (a: number, b: number, c: number, d: number) => void;
    readonly __wasm_bindgen_func_elem_1496: (a: number, b: number, c: number, d: number) => void;
    readonly __wbindgen_export: (a: number, b: number) => number;
    readonly __wbindgen_export2: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_export3: (a: number) => void;
    readonly __wbindgen_export4: (a: number, b: number, c: number) => void;
    readonly __wbindgen_export5: (a: number, b: number) => void;
    readonly __wbindgen_add_to_stack_pointer: (a: number) => number;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;

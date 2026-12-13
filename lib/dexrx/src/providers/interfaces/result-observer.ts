/**
 * How a node result reached the node's subject.
 *
 * - `compute` — a value produced by the node's `compute`.
 * - `error` — the engine substituted `null` after a compute error.
 * - `restore` — `importState` replayed a saved `currentValue`.
 *
 * @category Providers
 */
export type NodeResultOrigin = 'compute' | 'error' | 'restore';

/**
 * Observer of node results.
 *
 * The engine calls `onResult` once per result emission of a node, at the moment of emission,
 * for `compute` and `error` origins. Restored values (`restore`), the internal flags
 * `INIT_NODE_EXEC` / `SKIP_NODE_EXEC`, and the replay of a `BehaviorSubject` value to a new
 * subscriber do not reach the observer.
 *
 * The call is synchronous and runs on the emission path: an implementation only records the
 * result (e.g. appends it to a buffer). An exception thrown by the observer is logged and
 * does not affect the computation.
 *
 * @category Providers
 */
export interface NodeResultObserver {
  /**
   * @param nodeId - Id of the node that emitted the result
   * @param value - The emitted value as downstream nodes receive it (`null` for `error`)
   * @param origin - `compute` or `error`
   * @param observedAt - Emission time, ms since the Unix epoch
   */
  onResult(
    nodeId: string,
    value: unknown,
    origin: Exclude<NodeResultOrigin, 'restore'>,
    observedAt: number
  ): void;
}

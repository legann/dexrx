import type { GraphOperator } from '../graph';
import type { NodeResultObserver } from '../providers/interfaces/result-observer';

/**
 * Registers a node result observer for the graph.
 *
 * The engine calls the observer on every `compute` and `error` result emission of every node.
 * The observer lives in `graph.providers`: `updateGraph()` carries it to the rebuilt engine.
 *
 * @param observer - Node result observer
 * @category Providers
 *
 * @example
 * ```typescript
 * const points: Array<{ nodeId: string; value: unknown; at: number }> = [];
 * const graph = createGraph(
 *   withResultObserver({
 *     onResult: (nodeId, value, _origin, observedAt) => points.push({ nodeId, value, at: observedAt }),
 *   }),
 *   withNodesConfig({ nodesPlugins, nodes })
 * );
 * ```
 */
export function withResultObserver(observer: NodeResultObserver): GraphOperator {
  return graph => ({
    ...graph,
    providers: {
      ...graph.providers,
      resultObserver: observer,
    },
  });
}

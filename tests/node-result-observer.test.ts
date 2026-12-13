import { Subject, of, throwError } from 'rxjs';
import { ReactiveGraphEngine } from '../lib/dexrx/src/engine/engine';
import { NodeRegistry } from '../lib/dexrx/src/engine/registry';
import { createGraph } from '../lib/dexrx/src/graph';
import { withNodesConfig, withResultObserver } from '../lib/dexrx/src/operators';
import { SKIP_NODE_EXEC } from '../lib/dexrx/src/types/engine-flags';
import type { INodeDefinition } from '../lib/dexrx/src/types/node-definition';
import type { INodePlugin } from '../lib/dexrx/src/types/node-plugin';
import type {
  NodeResultObserver,
  NodeResultOrigin,
} from '../lib/dexrx/src/providers/interfaces/result-observer';

/**
 * Node result observer.
 *
 * Every result write into a node's subject goes through one engine method. The observer
 * sees `compute` and `error` results at the moment of emission. Restored values, the
 * INIT/SKIP flags and the BehaviorSubject replay to a new subscriber stay unobserved.
 *
 * The emission sites live in three methods: `addNode` (running engine), `updateNode`
 * (running engine) and `recreateNodeSubscription` (`start()` from INITIALIZED, `resume()`).
 * Each method has five sites:
 *
 *   zero-input   ─ next ─────────────── compute
 *                ─ error callback ───── error
 *                ─ synchronous throw ── error
 *   with inputs  ─ shared next ──────── compute, or error from catchError / sync throw
 *                ─ outer error ──────── error
 */

interface Observation {
  readonly nodeId: string;
  readonly value: unknown;
  readonly origin: Exclude<NodeResultOrigin, 'restore'>;
  readonly observedAt: number;
}

const wait = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms));

function recorder(): { observations: Observation[]; observer: NodeResultObserver } {
  const observations: Observation[] = [];
  return {
    observations,
    observer: {
      onResult: (nodeId, value, origin, observedAt) => {
        observations.push({ nodeId, value, origin, observedAt });
      },
    },
  };
}

const streams = new Map<string, Subject<unknown>>();

const plugins: INodePlugin[] = [
  { type: 'value', category: 'data', compute: config => config.value },
  {
    type: 'stream',
    category: 'data',
    compute: config => {
      const key = config.key as string;
      let stream = streams.get(key);
      if (!stream) {
        stream = new Subject<unknown>();
        streams.set(key, stream);
      }
      return stream.asObservable();
    },
  },
  {
    type: 'fail-observable',
    category: 'data',
    compute: () => throwError(() => new Error('observable failure')),
  },
  {
    type: 'fail-throw',
    category: 'data',
    compute: () => {
      throw new Error('synchronous failure');
    },
  },
  {
    // Emits a rejected Promise as its value: a consumer's Promise.all(inputs) rejects and
    // errors the consumer's outer pipeline.
    type: 'rejected-promise',
    category: 'data',
    compute: () => {
      const rejected = Promise.reject(new Error('rejected input'));
      rejected.catch(() => undefined);
      return of(rejected);
    },
  },
  { type: 'identity', category: 'operational', compute: (_config, inputs) => inputs[0] },
  {
    type: 'double',
    category: 'operational',
    compute: (_config, inputs) => (inputs[0] as number) * 2,
  },
  {
    type: 'op-throw',
    category: 'operational',
    compute: () => {
      throw new Error('operational synchronous failure');
    },
  },
  {
    type: 'op-reject',
    category: 'operational',
    compute: () => Promise.reject(new Error('operational async failure')),
  },
  { type: 'op-null', category: 'operational', compute: () => null },
  { type: 'op-skip', category: 'operational', compute: () => SKIP_NODE_EXEC },
];

function registry(): NodeRegistry {
  const r = new NodeRegistry();
  plugins.forEach(p => r.register(p));
  return r;
}

type Site = 'addNode' | 'updateNode' | 'recreateNodeSubscription';

/**
 * Mounts `nodes` through one emission site. The last node is the node under test; the
 * observations list is cleared right before that node gets its subscription, so the
 * returned list holds what the site under test emitted for it (and for nothing earlier).
 */
function mount(
  site: Site,
  nodes: INodeDefinition[],
  observer: NodeResultObserver,
  observations: Observation[]
): ReactiveGraphEngine {
  const target = nodes[nodes.length - 1];
  const upstream = nodes.slice(0, -1);

  if (site === 'addNode') {
    const engine = new ReactiveGraphEngine(registry(), { resultObserver: observer, silentErrors: true });
    upstream.forEach(def => engine.addNode(def));
    observations.length = 0;
    engine.addNode(target);
    return engine;
  }

  if (site === 'updateNode') {
    const engine = new ReactiveGraphEngine(registry(), { resultObserver: observer, silentErrors: true });
    upstream.forEach(def => engine.addNode(def));
    const placeholder: INodeDefinition = target.inputs?.length
      ? { id: target.id, type: 'identity', inputs: target.inputs }
      : { id: target.id, type: 'value', config: { value: 'placeholder' } };
    engine.addNode(placeholder);
    observations.length = 0;
    engine.updateNode(target.id, target);
    return engine;
  }

  // recreateNodeSubscription: start() from INITIALIZED subscribes every node through it.
  const engine = new ReactiveGraphEngine(registry(), {
    resultObserver: observer,
    silentErrors: true,
    autoStart: false,
  });
  nodes.forEach(def => engine.addNode(def));
  observations.length = 0;
  engine.start();
  return engine;
}

const SITES: Site[] = ['addNode', 'updateNode', 'recreateNodeSubscription'];

describe.each(SITES)('result observer at %s emission sites', site => {
  let engine: ReactiveGraphEngine | undefined;

  afterEach(() => {
    engine?.destroy();
    engine = undefined;
  });

  async function observe(nodes: INodeDefinition[]): Promise<Observation[]> {
    const { observations, observer } = recorder();
    engine = mount(site, nodes, observer, observations);
    await wait();
    const targetId = nodes[nodes.length - 1].id;
    return observations.filter(o => o.nodeId === targetId);
  }

  const brief = (list: Observation[]) => list.map(({ value, origin }) => ({ value, origin }));

  it('zero-input next: compute result', async () => {
    const seen = await observe([{ id: 'src', type: 'value', config: { value: 7 } }]);
    expect(brief(seen)).toEqual([{ value: 7, origin: 'compute' }]);
    expect(engine?.exportState().nodes.src.currentValue).toBe(7);
  });

  it('zero-input error callback: error with null', async () => {
    const seen = await observe([{ id: 'src', type: 'fail-observable' }]);
    expect(brief(seen)).toEqual([{ value: null, origin: 'error' }]);
    expect(engine?.exportState().nodes.src.currentValue).toBeNull();
  });

  it('zero-input synchronous throw: error with null', async () => {
    const seen = await observe([{ id: 'src', type: 'fail-throw' }]);
    expect(brief(seen)).toEqual([{ value: null, origin: 'error' }]);
    expect(engine?.exportState().nodes.src.currentValue).toBeNull();
  });

  it('inputs, shared next: compute result', async () => {
    const seen = await observe([
      { id: 'src', type: 'value', config: { value: 5 } },
      { id: 'out', type: 'double', inputs: ['src'] },
    ]);
    expect(brief(seen)).toEqual([{ value: 10, origin: 'compute' }]);
    expect(engine?.exportState().nodes.out.currentValue).toBe(10);
  });

  it('inputs, shared next: error from catchError', async () => {
    const seen = await observe([
      { id: 'src', type: 'value', config: { value: 5 } },
      { id: 'out', type: 'op-reject', inputs: ['src'] },
    ]);
    expect(brief(seen)).toEqual([{ value: null, origin: 'error' }]);
    expect(engine?.exportState().nodes.out.currentValue).toBeNull();
  });

  it('inputs, shared next: error from a synchronous throw', async () => {
    const seen = await observe([
      { id: 'src', type: 'value', config: { value: 5 } },
      { id: 'out', type: 'op-throw', inputs: ['src'] },
    ]);
    expect(brief(seen)).toEqual([{ value: null, origin: 'error' }]);
    expect(engine?.exportState().nodes.out.currentValue).toBeNull();
  });

  it('inputs, outer pipeline error: error with null', async () => {
    const seen = await observe([
      { id: 'src', type: 'rejected-promise' },
      { id: 'out', type: 'double', inputs: ['src'] },
    ]);
    expect(brief(seen)).toEqual([{ value: null, origin: 'error' }]);
    expect(engine?.exportState().nodes.out.currentValue).toBeNull();
  });

  it('a valid null result is a compute result', async () => {
    const seen = await observe([
      { id: 'src', type: 'value', config: { value: 5 } },
      { id: 'out', type: 'op-null', inputs: ['src'] },
    ]);
    expect(brief(seen)).toEqual([{ value: null, origin: 'compute' }]);
  });

  it('SKIP_NODE_EXEC reaches the subject, not the observer', async () => {
    const seen = await observe([
      { id: 'src', type: 'value', config: { value: 5 } },
      { id: 'out', type: 'op-skip', inputs: ['src'] },
    ]);
    expect(seen).toEqual([]);
    expect(engine?.exportState().nodes.out.currentValue).toBe('SKIP_NODE_EXEC');
  });
});

describe('result observer semantics', () => {
  let engine: ReactiveGraphEngine | undefined;

  afterEach(() => {
    engine?.destroy();
    engine = undefined;
    streams.clear();
  });

  it('observes every emission, equal values included, with the emission time', async () => {
    const { observations, observer } = recorder();
    engine = new ReactiveGraphEngine(registry(), { resultObserver: observer });
    engine.addNode({ id: 'src', type: 'stream', config: { key: 'repeat' } });
    engine.addNode({ id: 'out', type: 'double', inputs: ['src'] });

    const before = Date.now();
    streams.get('repeat')?.next(10);
    streams.get('repeat')?.next(13);
    streams.get('repeat')?.next(7);
    streams.get('repeat')?.next(7);
    await wait();
    const after = Date.now();

    expect(observations.filter(o => o.nodeId === 'src').map(o => o.value)).toEqual([10, 13, 7, 7]);
    expect(observations.filter(o => o.nodeId === 'out').map(o => o.value)).toEqual([20, 26, 14, 14]);
    for (const o of observations) {
      expect(o.observedAt).toBeGreaterThanOrEqual(before);
      expect(o.observedAt).toBeLessThanOrEqual(after);
    }
  });

  it('observes an upstream result before the downstream result it triggers', async () => {
    const { observations, observer } = recorder();
    engine = new ReactiveGraphEngine(registry(), { resultObserver: observer });
    engine.addNode({ id: 'src', type: 'stream', config: { key: 'order' } });
    engine.addNode({ id: 'out', type: 'double', inputs: ['src'] });

    streams.get('order')?.next(1);
    await wait();

    expect(observations.map(o => o.nodeId)).toEqual(['src', 'out']);
  });

  it('an observer exception leaves the computation intact', async () => {
    const observer: NodeResultObserver = {
      onResult: () => {
        throw new Error('observer failure');
      },
    };
    engine = new ReactiveGraphEngine(registry(), { resultObserver: observer });
    engine.addNode({ id: 'src', type: 'value', config: { value: 4 } });
    engine.addNode({ id: 'out', type: 'double', inputs: ['src'] });
    await wait();

    expect(engine.exportState().nodes.out.currentValue).toBe(8);
  });

  it('importState restores values without observations; a new subscription adds none', async () => {
    const source = new ReactiveGraphEngine(registry());
    source.addNode({ id: 'src', type: 'value', config: { value: 3 } });
    source.addNode({ id: 'out', type: 'double', inputs: ['src'] });
    await wait();
    const snapshot = source.exportState();
    source.destroy();

    const { observations, observer } = recorder();
    engine = new ReactiveGraphEngine(registry(), { resultObserver: observer, autoStart: false });
    await engine.importState(snapshot);

    const replayed: unknown[] = [];
    const sub = engine.observeNode('out')?.subscribe(value => replayed.push(value));
    await wait();
    sub?.unsubscribe();

    expect(replayed).toEqual([6]);
    expect(engine.exportState().nodes.src.currentValue).toBe(3);
    expect(observations).toEqual([]);
  });

  it('importState with replaced options keeps the observer', async () => {
    const source = new ReactiveGraphEngine(registry());
    source.addNode({ id: 'src', type: 'value', config: { value: 3 } });
    await wait();
    const snapshot = source.exportState();
    source.destroy();

    const { observations, observer } = recorder();
    engine = new ReactiveGraphEngine(registry(), { resultObserver: observer, autoStart: false });
    await engine.importState(snapshot, { preserveOptions: false });
    engine.start();
    await wait();

    expect(observations.map(o => [o.nodeId, o.value, o.origin])).toEqual([['src', 3, 'compute']]);
  });

  it('exportState leaves the observer out of the snapshot options', async () => {
    const { observer } = recorder();
    engine = new ReactiveGraphEngine(registry(), { resultObserver: observer, debounceTime: 0 });
    engine.addNode({ id: 'src', type: 'value', config: { value: 1 } });
    await wait();

    const snapshot = engine.exportState();
    expect('resultObserver' in snapshot.options).toBe(false);
    expect(snapshot.options.debounceTime).toBe(0);
  });
});

describe('withResultObserver (Build API)', () => {
  it('observes execute() results', async () => {
    const { observations, observer } = recorder();
    const graph = createGraph(
      withResultObserver(observer),
      withNodesConfig({
        nodesPlugins: plugins,
        nodes: [
          { id: 'src', type: 'value', config: { value: 2 } },
          { id: 'out', type: 'double', inputs: ['src'], config: {} },
        ],
      })
    );

    await graph.execute({ timeout: 1000 });
    graph.destroy();

    expect(observations.map(o => [o.nodeId, o.value, o.origin])).toEqual([
      ['src', 2, 'compute'],
      ['out', 4, 'compute'],
    ]);
  });

  it('importState before execute() observes only the computation', async () => {
    const first = createGraph(
      withNodesConfig({
        nodesPlugins: plugins,
        nodes: [{ id: 'src', type: 'value', config: { value: 2 } }],
      })
    );
    await first.execute({ timeout: 1000 });
    const snapshot = first.exportState();
    first.destroy();

    const { observations, observer } = recorder();
    const graph = createGraph(
      withResultObserver(observer),
      withNodesConfig({ nodesPlugins: plugins, nodes: [] })
    );
    await graph.importState(snapshot);
    expect(observations).toEqual([]);

    await graph.execute({ timeout: 1000 });
    graph.destroy();
    expect(observations.map(o => [o.nodeId, o.value, o.origin])).toEqual([['src', 2, 'compute']]);
  });

  it('updateGraph() carries the observer to the rebuilt engine', async () => {
    const { observations, observer } = recorder();
    const graph = createGraph(
      withResultObserver(observer),
      withNodesConfig({
        nodesPlugins: plugins,
        nodes: [{ id: 'src', type: 'value', config: { value: 1 } }],
      })
    ).run();
    await wait();

    graph.updateGraph([{ id: 'src', type: 'value', config: { value: 9 } }], { autoStart: true });
    await wait();
    graph.destroy();

    expect(observations.map(o => [o.nodeId, o.value])).toEqual([
      ['src', 1],
      ['src', 9],
    ]);
  });
});

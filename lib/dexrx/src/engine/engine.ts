import {
  BehaviorSubject,
  combineLatest,
  Subscription,
  Subject,
  Observable,
  from,
  of,
  finalize,
} from 'rxjs';
import {
  takeUntil,
  distinctUntilChanged,
  debounceTime,
  mergeMap,
  catchError,
  throttleTime,
  skipWhile,
  skip,
  map,
} from 'rxjs/operators';

// Import engine flags from types
import { INIT_NODE_EXEC, SKIP_NODE_EXEC } from '../types/engine-flags';

import { IGraphDefinition } from '../types/graph-definition';
import { IReactiveGraphEngine } from '../types/engine-api';
import type { EngineStateSnapshot, NodeState } from '../types/engine-state-snapshot';
import type { NodeCategory } from '../types/node-plugin';
import { INodeDefinition } from '../types/node-definition';
import { NodeRegistry } from './registry';
import { NodeWrapper, createNodeWrapper } from './node';
import { createNodeError } from '../utils/node-error';
import {
  IEngineOptions,
  DataNodesExecutionMode,
  EngineExecutionMode,
} from '../types/engine-options';
import { CacheStats, ICacheProvider } from '../types/cache-types';
import { NodeCache } from './node-cache';
import { ExecutionContext } from '../types/execution-context';
import { createExecutionContext } from '../utils/execution';
import { LoggerManager } from '../utils/logging';
import { ConsoleLoggerAdapter } from '../utils/logging/console-logger-adapter';
import { LoggerAdapter } from '../utils/logging/logger-adapter';
import { IInputGuardService } from '../types/input-guard';
import { InputGuardService } from '../utils/input-guard/input-guard-service';
import { EngineEventHandlers, EngineEventType, UnsubscribeFn } from '../types/engine-hooks';
import { EngineState } from '../types/engine-state';
import { EngineStats } from '../types/engine-stats';
import { HookManager } from './hook-manager';
import { EngineMemoryStats } from '../types/engine-stats';
import { IEnvironmentAdapter, createEnvironmentAdapter } from '../utils/environment';
import { NodeConfig, isObject } from '../types/utils';
import { getErrorMessage } from '../utils/node-error';
import type {
  NodeResultObserver,
  NodeResultOrigin,
} from '../providers/interfaces/result-observer';

/**
 * A node result on the compute pipeline, tagged with its origin. `catchError` branches emit
 * the `error` tag, so the shared `next` handler delivers both kinds through emitNodeResult.
 */
interface NodeEmission {
  readonly value: unknown;
  readonly origin: Exclude<NodeResultOrigin, 'restore'>;
}

const ERROR_EMISSION: NodeEmission = { value: null, origin: 'error' };

function toComputeEmission(value: unknown): NodeEmission {
  return { value, origin: 'compute' };
}

/** Normalize plugin result to Observable (Observable | Promise | value). Promise only from execution context adapter. */
function toObservable(result: unknown): Observable<unknown> {
  if (result != null && typeof result === 'object' && typeof (result as { subscribe?: unknown }).subscribe === 'function') {
    return result as Observable<unknown>;
  }
  if (result instanceof Promise) {
    return from(result);
  }
  return of(result);
}

// Generate unique identifier for engine instance
function generateUuid(): string {
  const secureId = globalThis.crypto?.randomUUID?.();
  if (secureId !== undefined) {
    return secureId;
  }

  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
    const r = (Math.random() * 16) | 0,
      v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

// Removes runtime fields from node config (shallow)
function stripRuntimeFields(config: NodeConfig): NodeConfig {
  if (!config || typeof config !== 'object') return config;

  // List of runtime fields that should not be exported. __targets is the addressed
  // control-payload marker — reserved, never a legitimate config field or slot key.
  const runtimeFields = [
    '__runtime',
    '__subject',
    '__setControl',
    '__requestConfigUpdate',
    '__targets',
    'triggeredNodeId',
  ];

  // Create new object without runtime fields
  return Object.keys(config).reduce((acc, key) => {
    if (!runtimeFields.includes(key)) {
      acc[key] = config[key];
    }
    return acc;
  }, {} as NodeConfig);
}

// Converts Symbol values to strings for serialization
function serializeValue(value: unknown): unknown {
  if (value === SKIP_NODE_EXEC) return 'SKIP_NODE_EXEC';
  if (value === INIT_NODE_EXEC) return 'INIT_NODE_EXEC';
  return value;
}

// Converts strings back to Symbol values during deserialization
function deserializeValue(value: unknown): unknown {
  if (value === 'SKIP_NODE_EXEC') return SKIP_NODE_EXEC;
  if (value === 'INIT_NODE_EXEC') return INIT_NODE_EXEC;
  return value;
}

/**
 * @internal
 * Imperative API - not exported from public API
 * Use Build API (createGraph, ExecutableGraph) instead
 *
 * This class is exported for internal use only (Build API, tests within package)
 * External code should use Build API instead
 */
export class ReactiveGraphEngine implements IReactiveGraphEngine {
  private readonly defs = new Map<string, INodeDefinition>();
  private readonly wrappers = new Map<string, NodeWrapper>();
  private readonly subjects = new Map<string, BehaviorSubject<unknown>>();
  private readonly subscriptions = new Map<string, Subscription>();
  private readonly nodeDestructors = new Map<string, Subject<void>>();
  /** Control-channel: latest config delta pushed into each target node (keyed by target id). */
  private readonly controlSlots = new Map<string, NodeConfig>();
  /** Control-channel: routing subscription per controller node (keyed by controller id). */
  private readonly controlRoutingSubs = new Map<string, Subscription>();
  /** Triggering control (phase 3): coalesced pending config updates per target. */
  private readonly pendingConfigUpdates = new Map<
    string,
    { delta: NodeConfig; timer: ReturnType<typeof setTimeout> }
  >();
  /** Triggering control: last applied triggering-update timestamp per target (rate guard). */
  private readonly lastTriggeringUpdateAt = new Map<string, number>();
  private readonly destroy$ = new Subject<void>();
  private readonly cacheProvider: ICacheProvider;
  private cacheCleanupInterval: ReturnType<typeof setInterval> | null = null;
  private executionContext?: ExecutionContext;
  private readonly logger: ConsoleLoggerAdapter;
  private readonly inputGuardService: IInputGuardService;
  private readonly dataNodesExecutionMode: DataNodesExecutionMode;

  /** Node ids with an Observable subscription that has not yet completed (for stabilization). */
  private readonly activeObservableNodes = new Set<string>();

  // 🆕 Deferred hooks for SkipInputException
  private readonly pendingSkipComputationHooks = new Set<string>();

  // Replace hooks object with hook manager
  private readonly hookManager = new HookManager();

  // New fields for lifecycle management
  private state: EngineState = EngineState.INITIALIZED;
  private readonly pausedSubscriptions = new Map<string, Subscription>();
  private readonly nodesToUpdateOnResume = new Map<string, INodeDefinition>();
  private statLoggingInterval: ReturnType<typeof setInterval> | null = null;
  // Timer that replays deferred updates after resume(); tracked so teardown can cancel it.
  private resumeUpdateTimer: ReturnType<typeof setTimeout> | null = null;
  private startTime = Date.now();
  private readonly engineId: string;
  private errorCount = 0;
  private computeCount = 0;
  private errorHistoryLastExecution: Array<{
    readonly timestamp: number;
    readonly nodeId: string;
    readonly message: string;
  }> = [];
  private externalSubscriptionsCount = 0;
  private readonly environmentAdapter: IEnvironmentAdapter;
  private exitHandlerUnsubscribe: (() => void) | null = null;
  /** Runtime wiring: survives importState option replacement, stays out of the snapshot. */
  private readonly resultObserver?: NodeResultObserver;

  constructor(
    private readonly registry: NodeRegistry,
    private readonly options: IEngineOptions = {}
  ) {
    // Initialize instance identifier
    this.engineId = options.engineId ?? generateUuid();
    this.resultObserver = options.resultObserver;

    // Initialize data nodes execution mode
    this.dataNodesExecutionMode =
      options.dataNodesExecutionMode ?? DataNodesExecutionMode.SYNC_EXEC_MODE;

    // Initialize loggers
    const loggerManager = LoggerManager.getInstance();

    if (options.logger) {
      loggerManager.setLogger(options.logger);
    }

    // Engine's own structured logs need the ConsoleLoggerAdapter API (logEvent). Use the
    // injected logger directly when it provides that API, so its level actually controls
    // engine output; for another LoggerAdapter mirror its level onto a console adapter;
    // otherwise fall back to a default adapter. (Previously options.logger only reached
    // LoggerManager and the engine kept a private, uncontrollable INFO adapter.)
    if (options.logger instanceof ConsoleLoggerAdapter) {
      this.logger = options.logger;
    } else if (options.logger instanceof LoggerAdapter) {
      this.logger = new ConsoleLoggerAdapter();
      this.logger.setLevel(options.logger.getLevel());
    } else {
      this.logger = new ConsoleLoggerAdapter();
    }

    // Log engine creation with extended information
    this.logger.logEvent('engine', 'creation', {
      engineId: this.engineId,
      executionMode: options.executionMode ?? EngineExecutionMode.SERIAL,
      cacheEnabled: !!options.cacheOptions?.enabled,
      debounceTime: options.debounceTime,
      distinctValues: !!options.distinctValues,
      enableCancelableCompute: !!options.enableCancelableCompute,
      initialState: this.state,
    });

    // Log data nodes execution mode
    this.logger.logEvent('engine', 'data-nodes-execution-mode-initialized', {
      dataNodesExecutionMode: this.dataNodesExecutionMode,
      engineId: this.engineId,
    });

    // Initialize input data validation service
    if (options.inputGuardService) {
      this.inputGuardService = options.inputGuardService;
    } else {
      this.inputGuardService = new InputGuardService();
      this.inputGuardService.setLogger(this.logger);
    }

    // Initialize cache
    if (options.cacheOptions?.provider) {
      // Use user-provided cache provider
      this.cacheProvider = options.cacheOptions.provider;

      this.logger.inputGuardWarn('Using custom cache provider', true);
      this.logger.logEvent('engine', 'custom-cache-provider', {
        stats: this.cacheProvider.getStats() as unknown as import('../types/utils').Serializable,
      });
    } else {
      // Create built-in cache (for compatibility)
      this.cacheProvider = new NodeCache(options.cacheOptions);
      this.logger.logEvent('engine', 'internal-cache-provider', {
        options: options.cacheOptions as unknown as import('../types/utils').Serializable,
      });
    }

    // If automatic cache cleanup is enabled, set up interval
    if (options.cacheOptions?.enabled && (options.cacheOptions.defaultTtl ?? 0) > 0) {
      this.cacheCleanupInterval = setInterval(
        () => {
          this.cacheProvider.cleanup();
          this.logger.logEvent('engine', 'cache-cleanup', {
            stats:
              this.cacheProvider.getStats() as unknown as import('../types/utils').Serializable,
          });
        },
        Math.max((options.cacheOptions.defaultTtl ?? 60000) / 10, 10000)
      );
    }

    // Initialize execution context
    if (options.executionContext) {
      // Use explicitly provided execution context
      this.executionContext = options.executionContext;
      this.logger.logEvent('engine', 'custom-execution-context', {
        type: this.executionContext.constructor.name,
      });
    } else if (options.executionMode === EngineExecutionMode.PARALLEL) {
      // Create context according to settings and mode
      // Pass logger to execution context for debugging
      const parallelOptionsWithLogger = {
        ...options.parallelOptions,
        logger: this.logger,
      };
      this.executionContext = createExecutionContext(
        registry,
        parallelOptionsWithLogger,
        EngineExecutionMode.PARALLEL
      );
      this.logger.logEvent('engine', 'create-parallel-context', {
        parallelOptions:
          options.parallelOptions as unknown as import('../types/utils').Serializable,
      });
    }

    // Call initialization hook
    this.hookManager.emit(EngineEventType.ENGINE_INITIALIZED, options);

    // Initialize environment adapter
    this.environmentAdapter = options.environmentAdapter ?? createEnvironmentAdapter();

    // Set up periodic statistics logging
    this.setupStatsLogging();

    // Auto-start by default if option is not explicitly set
    const shouldAutoStart = options.autoStart !== false; // Default true
    if (shouldAutoStart) {
      this.start();
    }
  }

  /**
   * Structural equality used by distinctUntilChanged. JSON.stringify throws on BigInt and
   * on circular references; on such inputs treat the values as changed (emit) rather than
   * letting the comparator throw and terminate the node's subscription.
   */
  private safeJsonEqual(a: unknown, b: unknown): boolean {
    try {
      return JSON.stringify(a) === JSON.stringify(b);
    } catch {
      return false;
    }
  }

  private detectCycle(
    startId: string,
    visited: Set<string> = new Set(),
    safe: Set<string> = new Set()
  ): boolean {
    // If node was already visited in current path, it's a cycle
    if (visited.has(startId)) {
      return true;
    }

    // Already proven acyclic on another branch of this traversal — skip re-walking it.
    // `visited` is the current DFS path (shared, with backtracking) and `safe` memoizes
    // fully-explored acyclic nodes, so a reconvergent (diamond) node is walked once, not
    // once per path — O(V+E) instead of exponential.
    if (safe.has(startId)) {
      return false;
    }

    // Add node to the current path
    visited.add(startId);

    // Get node definition
    const def = this.defs.get(startId);
    if (!def?.inputs?.length) {
      // Node without inputs cannot create a cycle
      visited.delete(startId);
      safe.add(startId);
      return false;
    }

    // Check all node inputs
    for (const inputId of def.inputs) {
      // If input node is already on the current path or itself contains a cycle,
      // then the current node is also part of a cycle
      if (visited.has(inputId) || this.detectCycle(inputId, visited, safe)) {
        this.logger.logEvent('engine', 'cycle-detection', {
          startNodeId: startId,
          cycleNodeId: inputId,
        });
        return true;
      }
    }

    // No input created a cycle: leave the current path and mark this node acyclic
    visited.delete(startId);
    safe.add(startId);
    return false;
  }

  /**
   * Single delivery point of a node result into the node's subject. Every result write goes
   * through here. `compute` and `error` results also reach the result observer; `restore`
   * and the internal INIT/SKIP flags do not.
   *
   * The observer runs before `subject.next`: `observedAt` is the emission moment, and an
   * upstream result is observed before the downstream results it triggers synchronously.
   * An observer exception is logged and never reaches the computation.
   */
  private emitNodeResult(nodeId: string, value: unknown, origin: NodeResultOrigin): void {
    const subject = this.subjects.get(nodeId);
    if (!subject) {
      return;
    }

    if (
      origin !== 'restore' &&
      this.resultObserver &&
      value !== INIT_NODE_EXEC &&
      value !== SKIP_NODE_EXEC
    ) {
      try {
        this.resultObserver.onResult(nodeId, value, origin, Date.now());
      } catch (error) {
        this.logger.logEvent('engine', 'result-observer-error', {
          nodeId,
          origin,
          errorMessage: getErrorMessage(error),
        });
      }
    }

    subject.next(value);
  }

  /** Engine options for the state snapshot: the result observer is runtime wiring, not state. */
  private snapshotOptions(): Record<string, unknown> {
    const options: IEngineOptions = { ...this.options };
    delete options.resultObserver;
    return options as Record<string, unknown>;
  }

  private handleComputeError(nodeId: string, error: unknown): null {
    const errorName = error instanceof Error ? error.name : undefined;
    const errorMessage = getErrorMessage(error);

    this.logger.logEvent('engine', 'handle-compute-error', {
      nodeId,
      errorName,
      errorMessage,
      errorType: typeof error,
    });

    // If this is SkipInputException — handle differently for SINGLE and BLOCK modes
    if (errorName === 'SkipInputException') {
      this.logger.logEvent('engine', 'skip-input-exception-detected', {
        nodeId,
        engineState: this.state,
        dataNodesExecutionMode: this.dataNodesExecutionMode,
      });

      if (this.dataNodesExecutionMode === DataNodesExecutionMode.ASYNC_EXEC_MODE) {
        // ASYNC mode: stop engine when data node is skipped
        this.logger.logEvent('engine', 'async-mode-pause-on-skip', {
          nodeId,
          engineState: this.state,
        });

        if (this.state === EngineState.RUNNING) {
          this.pause();
        }
      } else if (this.dataNodesExecutionMode === DataNodesExecutionMode.SYNC_EXEC_MODE) {
        // SYNC mode: DO NOT stop engine, continue execution
        this.logger.logEvent('engine', 'sync-mode-continue-on-skip', {
          nodeId,
          engineState: this.state,
          reason: 'SYNC_EXEC_MODE allows engine to continue running after SKIP_NODE_EXEC',
        });

        this.logger.debug(
          `🔄 [ENGINE] SYNC_EXEC_MODE: node ${nodeId} returned SKIP_NODE_EXEC, but engine continues running`
        );
        // DO NOT call this.pause() - engine continues working!
      }

      // 🆕 Call hook only if there are no active Promise tasks
      this.emitSkipComputationHookIfReady(nodeId);

      return null;
    }

    // Account error in statistics
    this.errorCount++;
    this.errorHistoryLastExecution.push({
      timestamp: Date.now(),
      nodeId,
      message: getErrorMessage(error),
    });

    // Limit error history size
    const maxHistorySize = 1000;
    if (this.errorHistoryLastExecution.length > maxHistorySize) {
      this.errorHistoryLastExecution = this.errorHistoryLastExecution.slice(-maxHistorySize);
    }

    // Original logic
    const nodeError = createNodeError(
      `Node computation error: ${getErrorMessage(error)}`,
      nodeId,
      error instanceof Error ? error : undefined
    );

    this.logger.logEvent('engine', 'node-compute-error', {
      nodeId,
      errorMessage,
      errorType: error instanceof Error ? error.constructor.name : typeof error,
      totalErrors: this.errorCount,
    });

    // Emit hook first so listeners (e.g. tests) receive the event even if logging throws
    this.hookManager.emit(EngineEventType.NODE_COMPUTE_ERROR, nodeId, nodeError);

    if (!this.options.silentErrors) {
      this.logger.inputGuardError(`Computation error in node ${nodeId}`, nodeError, false);
    }

    return null;
  }

  /**
   * Validates and sanitizes input data for node
   * @param def Node definition
   * @returns Sanitized definition or original if sanitizeInput = false
   */
  private validateAndSanitizeNode(def: INodeDefinition): INodeDefinition {
    try {
      // Check ID for safety
      if (!def.id || typeof def.id !== 'string') {
        throw new Error('Node identifier must be a string');
      }

      // If sanitizeInput option is enabled, clean data
      if (this.options.sanitizeInput) {
        const maxDepth = this.options.maxDepth ?? 10;

        // Deep sanitization of configuration using inputGuardService
        const sanitizedConfig = def.config
          ? (this.inputGuardService.deepSanitize(def.config, 0, maxDepth) as NodeConfig)
          : def.config;

        // Node-id arrays share one rule (inputs and control-channel targets)
        const sanitizeIdArray = (ids?: readonly string[]): readonly string[] | undefined =>
          Array.isArray(ids)
            ? ids
                .filter(id => typeof id === 'string')
                .map(id =>
                  this.inputGuardService.isSafeString(id)
                    ? id
                    : this.inputGuardService.sanitizeString(id)
                )
            : ids;

        // Return cleaned definition
        return {
          ...def,
          config: sanitizedConfig,
          inputs: sanitizeIdArray(def.inputs),
          controls: sanitizeIdArray(def.controls),
        };
      }

      return def;
    } catch (error) {
      // Log security issue
      this.logger.inputGuardError(
        `Unsafe node definition: ${def.id}`,
        error instanceof Error ? error : undefined
      );

      // Return original definition, but in real scenarios can throw exception
      return def;
    }
  }

  /**
   * Registers handler for event
   * @param eventType Event type
   * @param handler Event handler
   * @returns Function to cancel registration
   */
  on<K extends keyof EngineEventHandlers>(
    eventType: K,
    handler: EngineEventHandlers[K]
  ): UnsubscribeFn {
    return this.hookManager.on(eventType, handler);
  }

  addNode(def: INodeDefinition): void {
    // State check
    if (this.state === EngineState.DESTROYED) {
      const error = new Error(`Cannot add node in destroyed engine`);
      this.logger.inputGuardError(error.message);
      throw error;
    }

    return this.logger.measureTime('engine', 'add-node', () => {
      // Validate and sanitize input data
      const sanitizedDef = this.validateAndSanitizeNode(def);

      if (this.defs.has(sanitizedDef.id)) {
        this.logger.logEvent('engine', 'node-already-exists', { nodeId: sanitizedDef.id });
        throw new Error(`Node with id '${sanitizedDef.id}' already exists.`);
      }

      this.defs.set(sanitizedDef.id, sanitizedDef);
      this.hookManager.emit(EngineEventType.NODE_ADDED, sanitizedDef.id, sanitizedDef);

      if (this.detectCycle(sanitizedDef.id)) {
        this.defs.delete(sanitizedDef.id);
        this.logger.logEvent('engine', 'cycle-detected', { nodeId: sanitizedDef.id });
        const error = new Error(`Cycle detected when adding node '${sanitizedDef.id}'`);
        this.logger.inputGuardError(`Cycle detected when adding node ${sanitizedDef.id}`);
        throw error;
      }

      const plugin = this.registry.get(sanitizedDef.type);

      // Create wrapper with execution context
      const wrapper = createNodeWrapper(
        plugin,
        sanitizedDef.config ?? {},
        this.options.executionMode === EngineExecutionMode.PARALLEL
          ? this.executionContext
          : undefined,
        () => this.controlSlots.get(sanitizedDef.id)
      );

      const subject = new BehaviorSubject<unknown>(INIT_NODE_EXEC);

      // 🔧 ADD subject to config wrapper for data nodes
      // Category comes from plugin, fallback to config for backward compatibility
      const category: NodeCategory | undefined =
        plugin.category ?? (sanitizedDef.config?.category as NodeCategory | undefined);
      if (category === 'data' && wrapper && 'config' in wrapper) {
        const wrapperWithConfig = wrapper as unknown as { config: Record<string, unknown> };
        wrapperWithConfig.config.__subject = subject;
        this.logger.logEvent('engine', 'wrapper-config-initialized', {
          nodeId: sanitizedDef.id,
          type: sanitizedDef.type,
          category,
          hasSubject: !!wrapperWithConfig.config.__subject,
        });
      }

      // Control-channel: imperative writer + broadcast routing for controllers
      this.injectControlRuntime(sanitizedDef, wrapper);
      this.setupControlRouting(sanitizedDef, subject);

      // Set cache options for node if specified
      if (sanitizedDef.cacheOptions) {
        this.cacheProvider.setNodeOptions(sanitizedDef.id, sanitizedDef.cacheOptions);
      }

      // Store wrapper and subject
      this.wrappers.set(sanitizedDef.id, wrapper);
      this.subjects.set(sanitizedDef.id, subject);

      // Create destructor
      const destroy$ = new Subject<void>();
      this.nodeDestructors.set(sanitizedDef.id, destroy$);

      this.logger.logEvent('engine', 'node-setup', {
        nodeId: sanitizedDef.id,
        type: sanitizedDef.type,
        inputsCount: (sanitizedDef.inputs ?? []).length,
        hasConfig: !!sanitizedDef.config,
        hasCacheOptions: !!sanitizedDef.cacheOptions,
        engineState: this.state,
      });

      // If engine is running, create subscriptions
      if (this.state === EngineState.RUNNING) {
        const inputStreams = (sanitizedDef.inputs ?? []).map(
          inputId => this.subjects.get(inputId) ?? new BehaviorSubject<unknown>(INIT_NODE_EXEC)
        );

        if (inputStreams.length === 0) {
          try {
            this.computeCount++;
            const obs = toObservable(wrapper.compute([]));
            this.activeObservableNodes.add(sanitizedDef.id);

            const sub = obs.subscribe({
              next: value => {
                this.emitNodeResult(sanitizedDef.id, value, 'compute');
                this.logger.logEvent('engine', 'compute-success', {
                  nodeId: sanitizedDef.id,
                  type: sanitizedDef.type,
                  valueType: typeof value,
                });
              },
              error: error => {
                this.handleComputeError(sanitizedDef.id, error);
                this.emitNodeResult(sanitizedDef.id, null, 'error');
                this.activeObservableNodes.delete(sanitizedDef.id);
                this.checkAndEmitPendingSkipComputationHooks();
              },
              complete: () => {
                this.activeObservableNodes.delete(sanitizedDef.id);
                this.logger.logEvent('engine', 'observable-completed', {
                  nodeId: sanitizedDef.id,
                  type: sanitizedDef.type,
                });
                this.checkAndEmitPendingSkipComputationHooks();
              },
            });
            this.subscriptions.set(sanitizedDef.id, sub);
          } catch (error) {
            try {
              this.handleComputeError(sanitizedDef.id, error);
            } catch (handleError) {
              this.logger.error('Error in handleComputeError', handleError);
            }
            this.emitNodeResult(sanitizedDef.id, null, 'error');
          }
          return;
        }

        // Inputs pipeline: emits resolved input arrays
        let inputPipeline: Observable<unknown[]> = combineLatest(inputStreams).pipe(
          takeUntil(this.destroy$),
          takeUntil(destroy$),
          skipWhile(values => values.includes(INIT_NODE_EXEC)), // Wait until all nodes are initialized
          mergeMap(values => Promise.all(values)) // Wait until all promises resolve
        );

        // Apply optional debounce. A plugin may override the engine-wide value for its type;
        // `0` disables it for event-consuming nodes, where last-value-wins would drop emissions.
        const nodeDebounceTime = plugin.debounceTime ?? this.options.debounceTime;
        if (nodeDebounceTime && nodeDebounceTime > 0) {
          inputPipeline = inputPipeline.pipe(debounceTime(nodeDebounceTime));
        }

        // Apply optional throttle
        if (this.options.throttleTime && this.options.throttleTime > 0) {
          inputPipeline = inputPipeline.pipe(throttleTime(this.options.throttleTime));
        }

        // Apply optional distinctUntilChanged
        if (this.options.distinctValues) {
          inputPipeline = inputPipeline.pipe(
            distinctUntilChanged((prev, curr) => this.safeJsonEqual(prev, curr))
          );
        }

        // Computation pipeline: emits computed values tagged with their origin
        const pipeline = inputPipeline.pipe(
          mergeMap(values => {
            try {
              this.computeCount++;
              this.logger.logEvent('engine', 'node-inputs-changed', {
                nodeId: sanitizedDef.id,
                inputCount: values.length,
              });

              const result = wrapper.compute(values);
              const obs = toObservable(result);
              this.activeObservableNodes.add(sanitizedDef.id);

              return obs.pipe(
                map(toComputeEmission),
                catchError(error => {
                  this.logger.logEvent('engine', 'observable-error', {
                    nodeId: sanitizedDef.id,
                    error: error instanceof Error ? error.message : String(error),
                  });
                  this.handleComputeError(sanitizedDef.id, error);
                  return from([ERROR_EMISSION]);
                }),
                finalize(() => {
                  this.activeObservableNodes.delete(sanitizedDef.id);
                  this.checkAndEmitPendingSkipComputationHooks();
                })
              );
            } catch (error) {
              this.handleComputeError(sanitizedDef.id, error);
              return from([ERROR_EMISSION]);
            }
          })
        );

        // Subscribe and store subscription
        const sub = pipeline.subscribe({
          next: ({ value, origin }) => {
            this.logger.logEvent('engine', 'node-value-update', {
              nodeId: sanitizedDef.id,
              hasValue: value !== null && value !== undefined,
              valueType: typeof value,
              isPromise: value instanceof Promise,
            });
            this.emitNodeResult(sanitizedDef.id, value, origin);
          },
          error: error => {
            // Guard the terminal subscription: an error on the outer stream would otherwise
            // go unhandled and permanently stop this node.
            this.handleComputeError(sanitizedDef.id, error);
            this.emitNodeResult(sanitizedDef.id, null, 'error');
          },
        });

        this.subscriptions.set(sanitizedDef.id, sub);
      } else {
        // If engine is not running, log but don't create subscriptions
        this.logger.logEvent('engine', 'node-added-while-not-running', {
          nodeId: sanitizedDef.id,
          engineState: this.state,
        });
      }
    });
  }

  updateNode(id: string, def: INodeDefinition): void {
    // State check
    if (this.state === EngineState.DESTROYED) {
      const error = new Error(`Cannot update node in destroyed engine`);
      this.logger.inputGuardError(error.message);
      throw error;
    }

    // If engine is paused, save update for application on resume
    if (this.state === EngineState.PAUSED) {
      this.nodesToUpdateOnResume.set(id, def);
      this.logger.logEvent('engine', 'update-deferred', {
        nodeId: id,
        engineState: this.state,
      });
      return;
    }

    return this.logger.measureTime('engine', 'update-node', () => {
      // Validate and sanitize input data
      const sanitizedDef = this.validateAndSanitizeNode(def);

      this.logger.logEvent('engine', 'node-update-start', {
        nodeId: id,
        newType: sanitizedDef.type,
        inputsCount: sanitizedDef.inputs?.length ?? 0,
        hasConfig: !!sanitizedDef.config,
        engineState: this.state,
      });

      const oldSubject = this.subjects.get(id);

      if (!oldSubject) {
        this.logger.logEvent('engine', 'node-update-error', {
          nodeId: id,
          error: 'Subject not found',
        });
        const error = new Error(`Subject for node '${id}' not found`);
        this.logger.inputGuardError(`Subject not found for node: ${id}`);
        throw error;
      }

      // Save old definition for cycle check
      const oldDef = this.defs.get(id);

      if (!oldDef) {
        this.logger.logEvent('engine', 'node-update-error', {
          nodeId: id,
          error: 'Definition not found',
        });
        this.logger.inputGuardError(`Node definition not found: ${id}`);
        throw new Error(`Definition for node '${id}' not found`);
      }

      // Update definition for cycle check
      this.defs.set(id, sanitizedDef);

      // Check if cycle appeared after update
      if (this.detectCycle(id)) {
        // If cycle detected, restore previous definition
        this.defs.set(id, oldDef);

        this.logger.logEvent('engine', 'cycle-detected-on-update', { nodeId: id });
        const error = new Error(`Cycle detected when updating node '${id}'`);
        this.logger.inputGuardError(`Cycle detected when updating node ${id}`);
        throw error;
      }

      this.hookManager.emit(EngineEventType.NODE_UPDATED, id, oldDef, sanitizedDef);

      // Clean up old node resources but preserve subject
      this.cleanupNode(id, true);

      const plugin = this.registry.get(sanitizedDef.type);

      // Create wrapper with execution context
      const wrapper = createNodeWrapper(
        plugin,
        sanitizedDef.config ?? {},
        this.options.executionMode === EngineExecutionMode.PARALLEL
          ? this.executionContext
          : undefined,
        () => this.controlSlots.get(id)
      );

      // 🔧 ADD subject to config wrapper for data nodes
      // Category comes from plugin, fallback to config for backward compatibility
      const category: NodeCategory | undefined =
        plugin.category ?? (sanitizedDef.config?.category as NodeCategory | undefined);
      if (category === 'data' && wrapper && 'config' in wrapper) {
        const wrapperWithConfig = wrapper as unknown as { config: Record<string, unknown> };
        wrapperWithConfig.config.__subject = oldSubject;
        this.logger.logEvent('engine', 'wrapper-config-updated', {
          nodeId: id,
          type: sanitizedDef.type,
          category,
          hasSubject: !!wrapperWithConfig.config.__subject,
        });
      }

      // Control-channel: re-inject writer and re-create routing from the NEW definition
      // (cleanupNode above dropped the old routing subscription; targets may have changed).
      // skipCurrent: the existing subject would replay the stale last payload on subscribe;
      // retargeted/new targets warm up on the controller's next real emission instead.
      this.injectControlRuntime(sanitizedDef, wrapper);
      this.setupControlRouting(sanitizedDef, oldSubject, true);

      // Set cache options for node if specified
      if (sanitizedDef.cacheOptions) {
        this.cacheProvider.setNodeOptions(id, sanitizedDef.cacheOptions);
      }

      // Create destructor for new node
      const destroy$ = new Subject<void>();

      // Store wrapper and destructor
      this.wrappers.set(id, wrapper);
      this.nodeDestructors.set(id, destroy$);

      // If engine is running, create subscriptions
      if (this.state === EngineState.RUNNING) {
        const inputStreams = (sanitizedDef.inputs ?? []).map(
          inputId => this.subjects.get(inputId) ?? new BehaviorSubject<unknown>(INIT_NODE_EXEC)
        );

        // Zero input case
        if (inputStreams.length === 0) {
          try {
            this.computeCount++;
            const obs = toObservable(wrapper.compute([]));
            this.activeObservableNodes.add(id);

            const sub = obs.subscribe({
              next: value => this.emitNodeResult(id, value, 'compute'),
              error: error => {
                this.handleComputeError(id, error);
                this.emitNodeResult(id, null, 'error');
                this.activeObservableNodes.delete(id);
                this.checkAndEmitPendingSkipComputationHooks();
              },
              complete: () => {
                this.activeObservableNodes.delete(id);
                this.checkAndEmitPendingSkipComputationHooks();
              },
            });
            this.subscriptions.set(id, sub);
          } catch (error) {
            try {
              this.handleComputeError(id, error);
            } catch (handleError) {
              this.logger.error('Error in handleComputeError', handleError);
            }
            this.emitNodeResult(id, null, 'error');
          }
          return;
        }

        // Inputs pipeline: emits resolved input arrays
        let inputPipeline: Observable<unknown[]> = combineLatest(inputStreams).pipe(
          takeUntil(this.destroy$),
          takeUntil(destroy$),
          skipWhile(values => values.includes(INIT_NODE_EXEC)), // Wait until all nodes are initialized
          mergeMap(values => Promise.all(values)) // Wait until all promises resolve
        );

        // Plugin-level override, see addNode.
        const nodeDebounceTime = plugin.debounceTime ?? this.options.debounceTime;
        if (nodeDebounceTime && nodeDebounceTime > 0) {
          inputPipeline = inputPipeline.pipe(debounceTime(nodeDebounceTime));
        }

        if (this.options.throttleTime && this.options.throttleTime > 0) {
          inputPipeline = inputPipeline.pipe(throttleTime(this.options.throttleTime));
        }

        if (this.options.distinctValues) {
          inputPipeline = inputPipeline.pipe(
            distinctUntilChanged((prev, curr) => this.safeJsonEqual(prev, curr))
          );
        }

        // Computation pipeline: emits computed values tagged with their origin
        const pipeline = inputPipeline.pipe(
          mergeMap(values => {
            try {
              this.computeCount++;
              const result = wrapper.compute(values);
              const obs = toObservable(result);
              this.activeObservableNodes.add(id);

              return obs.pipe(
                map(toComputeEmission),
                catchError(error => {
                  this.handleComputeError(id, error);
                  return from([ERROR_EMISSION]);
                }),
                finalize(() => {
                  this.activeObservableNodes.delete(id);
                  this.checkAndEmitPendingSkipComputationHooks();
                })
              );
            } catch (error) {
              this.handleComputeError(id, error);
              return from([ERROR_EMISSION]);
            }
          })
        );

        // Subscribe and store subscription
        const sub = pipeline.subscribe({
          next: ({ value, origin }) => {
            this.logger.logEvent('engine', 'node-value-update', {
              nodeId: id,
              hasValue: value !== null && value !== undefined,
              valueType: typeof value,
              isPromise: value instanceof Promise,
            });
            this.emitNodeResult(id, value, origin);
          },
          error: error => {
            this.handleComputeError(id, error);
            this.emitNodeResult(id, null, 'error');
          },
        });

        this.subscriptions.set(id, sub);
      } else {
        // If engine is not running, log but don't create subscriptions
        this.logger.logEvent('engine', 'node-updated-while-not-running', {
          nodeId: id,
          engineState: this.state,
        });
      }
    });
  }

  private cleanupNode(id: string, preserveSubject = false): void {
    this.logger.logEvent('engine', 'node-cleanup', {
      nodeId: id,
      preserveSubject,
    });

    // Cancel existing subscription
    this.subscriptions.get(id)?.unsubscribe();
    this.subscriptions.delete(id);

    // Signal node destruction
    const destroyer = this.nodeDestructors.get(id);
    if (destroyer) {
      destroyer.next();
      destroyer.complete();
      this.nodeDestructors.delete(id);
    }

    // Cleanup wrapper
    this.wrappers.get(id)?.destroy();
    this.wrappers.delete(id);

    // Optionally complete the subject
    if (!preserveSubject) {
      this.subjects.get(id)?.complete();
      this.subjects.delete(id);
    }

    this.activeObservableNodes.delete(id);

    // Control-channel teardown: drop this node's routing subscription (it will be
    // re-created by updateNode from the new definition). The node's own control-slot
    // survives updateNode (preserveSubject=true) and is dropped on real removal.
    this.controlRoutingSubs.get(id)?.unsubscribe();
    this.controlRoutingSubs.delete(id);
    if (!preserveSubject) {
      this.controlSlots.delete(id);
      // Triggering control: drop the pending update and the rate history on real
      // removal only — updateNode (preserveSubject=true) must keep both (the rate
      // guard spans triggering updates, which themselves run through updateNode).
      const pendingUpdate = this.pendingConfigUpdates.get(id);
      if (pendingUpdate) {
        clearTimeout(pendingUpdate.timer);
        this.pendingConfigUpdates.delete(id);
      }
      this.lastTriggeringUpdateAt.delete(id);
    }

    // 🆕 Cleanup deferred hooks for this node
    if (this.pendingSkipComputationHooks.has(id)) {
      this.pendingSkipComputationHooks.delete(id);
      this.logger.logEvent('engine', 'pending-hook-cleanup', {
        nodeId: id,
        reason: 'node-cleanup',
      });
    }
  }

  /**
   * Merges a control delta into the target's control-slot (last-write-wins per key).
   * The write does NOT trigger the target: it applies the merged slot on its next
   * compute (the wrapper overlays the slot on the captured config). Runtime fields
   * are stripped so a controller cannot overwrite `__subject`/`__runtime` of the target.
   */
  private setControlSlot(targetId: string, delta: NodeConfig): void {
    if (this.state === EngineState.DESTROYED) return;
    if (typeof targetId !== 'string' || !targetId) return;
    if (!isObject(delta)) return;

    let stripped = stripRuntimeFields(delta);
    // Same built-in sanitizer the base config passes through in validateAndSanitizeNode:
    // when sanitizeInput is on, the slot overlay must not be a side door around it.
    if (this.options.sanitizeInput) {
      const maxDepth = this.options.maxDepth ?? 10;
      stripped = this.inputGuardService.deepSanitize(stripped, 0, maxDepth) as NodeConfig;
    }
    this.controlSlots.set(targetId, { ...this.controlSlots.get(targetId), ...stripped });
    this.logger.logEvent('engine', 'control-slot-written', {
      targetId,
      keys: Object.keys(stripped),
    });
  }

  /**
   * Routes a controller emission into the control-slots of its declared targets.
   * Non-object payloads (including INIT_NODE_EXEC / SKIP_NODE_EXEC symbols and
   * null) are ignored.
   *
   * Two payload shapes, disambiguated by the explicit `__targets` marker:
   * - broadcast (no marker): the whole payload is one delta, written to EVERY
   *   declared target;
   * - addressed (`{ __targets: { targetId: delta, ... } }`): each listed target
   *   gets its own delta. Addressing is confined to `def.controls` — the declared
   *   list is the controller's authority; ids outside it are dropped (logged).
   *   Non-object deltas and other payload keys next to `__targets` are ignored.
   */
  private routeControl(def: INodeDefinition, payload: unknown): void {
    if (!isObject(payload)) return;

    const targets = def.controls ?? [];
    const addressed = payload.__targets;

    if (addressed !== undefined) {
      if (!isObject(addressed)) return;

      for (const [targetId, delta] of Object.entries(addressed)) {
        if (!targets.includes(targetId)) {
          this.logger.logEvent('engine', 'control-target-not-declared', {
            controllerId: def.id,
            targetId,
          });
          continue;
        }
        if (!isObject(delta)) continue;
        this.setControlSlot(targetId, delta as NodeConfig);
      }
      return;
    }

    for (const targetId of targets) {
      this.setControlSlot(targetId, payload as NodeConfig);
    }
  }

  /**
   * (Re)creates the routing subscription for a controller node: every emission of
   * its subject is broadcast into the control-slots of `def.controls`. The
   * subscription lives on the subject (survives stop/resume) and is torn down in
   * cleanupNode; updateNode re-creates it from the new definition.
   *
   * `skipCurrent` must be true when re-wiring an EXISTING subject (updateNode):
   * a BehaviorSubject replays its current value synchronously on subscribe, which
   * would re-broadcast the controller's stale last payload with no new emission —
   * breaking last-write-wins ordering across controllers and seeding retargeted
   * nodes with a payload computed for the old target set. Fresh subjects hold
   * INIT_NODE_EXEC (rejected by routeControl), so add/build/import paths keep the
   * plain subscribe — importState relies on it to restore slots from currentValue.
   */
  private setupControlRouting(
    def: INodeDefinition,
    subject: BehaviorSubject<unknown>,
    skipCurrent = false
  ): void {
    this.controlRoutingSubs.get(def.id)?.unsubscribe();
    this.controlRoutingSubs.delete(def.id);

    if (!def.controls || def.controls.length === 0) return;

    const source = skipCurrent ? subject.pipe(skip(1)) : subject;
    const sub = source.subscribe(payload => this.routeControl(def, payload));
    this.controlRoutingSubs.set(def.id, sub);
    this.logger.logEvent('engine', 'control-routing-created', {
      nodeId: def.id,
      targets: [...def.controls],
      skipCurrent,
    });
  }

  /**
   * Injects the imperative `__setControl` writer into the wrapper config of a node
   * that declares `controls` (the `__subject` injection pattern). Declaring
   * `controls: []` marks a controller with dynamic targets only.
   */
  private injectControlRuntime(def: INodeDefinition, wrapper: NodeWrapper): void {
    if (!def.controls || !wrapper || !('config' in wrapper)) return;

    // Guard on the owner still existing: a plugin-retained reference (leaked timer,
    // stale closure) must not keep steering live targets after its node is removed.
    const ownerId = def.id;
    const wrapperWithConfig = wrapper as unknown as { config: Record<string, unknown> };
    wrapperWithConfig.config.__setControl = (targetId: string, delta: NodeConfig) => {
      if (!this.defs.has(ownerId)) return;
      this.setControlSlot(targetId, delta);
    };
    // Triggering escape hatch for subscribe-time fields (e.g. a live poller's
    // interval): the slot overlay only applies on compute, which a stream source
    // never re-enters. The plugin path enforces a 1000ms-per-target floor — the
    // triggering path re-creates the target's subscription, so runaway is costly.
    wrapperWithConfig.config.__requestConfigUpdate = (
      targetId: string,
      delta: NodeConfig,
      options?: { minIntervalMs?: number }
    ) => {
      if (!this.defs.has(ownerId)) return;
      this.requestConfigUpdate(targetId, delta, {
        minIntervalMs: Math.max(1000, options?.minIntervalMs ?? 1000),
      });
    };
  }

  /**
   * Triggering control (phase 3): schedules a config-delta update of the target that
   * RECOMPUTES it immediately (unlike the non-triggering control-slot). The base
   * `def.config` is rewritten via updateNode; input BehaviorSubjects replay their
   * latest values, so the target recomputes without waiting for a new data tick.
   *
   * Runaway protection:
   * - always deferred to a macrotask — safe to call from subscription handlers
   *   (never re-enters the engine inside an emission stack);
   * - rate guard: at most one updateNode per `minIntervalMs` per target; calls
   *   inside the window COALESCE (deltas merge per key, one trailing update).
   *
   * Non-object deltas are ignored; runtime fields are stripped. If the target is
   * removed before the flush, the pending update is dropped.
   */
  requestConfigUpdate(
    targetId: string,
    delta: NodeConfig,
    options?: { minIntervalMs?: number }
  ): void {
    if (this.state === EngineState.DESTROYED) return;
    if (typeof targetId !== 'string' || !targetId) return;
    if (!isObject(delta)) return;

    const stripped = stripRuntimeFields(delta);
    const pending = this.pendingConfigUpdates.get(targetId);
    if (pending) {
      // Coalesce into the already-scheduled update (per-key merge, last-write-wins).
      pending.delta = { ...pending.delta, ...stripped };
      return;
    }

    const minIntervalMs = options?.minIntervalMs ?? 0;
    const elapsed = Date.now() - (this.lastTriggeringUpdateAt.get(targetId) ?? 0);
    const delay = Math.max(0, minIntervalMs - elapsed);
    const timer = setTimeout(() => this.flushConfigUpdate(targetId), delay);
    this.pendingConfigUpdates.set(targetId, { delta: stripped, timer });
    this.logger.logEvent('engine', 'config-update-scheduled', {
      targetId,
      delayMs: delay,
      keys: Object.keys(stripped),
    });
  }

  private flushConfigUpdate(targetId: string): void {
    const pending = this.pendingConfigUpdates.get(targetId);
    if (!pending) return;

    // PAUSED: do NOT fall through to updateNode — its deferred replay
    // (nodesToUpdateOnResume) replaces wholesale, so a second delta scheduled in
    // the same pause window would clobber the first, breaking the coalescing
    // contract across the two deferred mechanisms. Keep the pending entry (later
    // requestConfigUpdate calls keep merging into it) and retry after resume.
    if (this.state === EngineState.PAUSED) {
      pending.timer = setTimeout(() => this.flushConfigUpdate(targetId), 50);
      return;
    }

    this.pendingConfigUpdates.delete(targetId);

    if (this.state === EngineState.DESTROYED) return;
    const def = this.defs.get(targetId);
    if (!def) {
      this.logger.logEvent('engine', 'config-update-dropped', {
        targetId,
        reason: 'node-removed',
      });
      return;
    }

    const updatedDef: INodeDefinition = {
      ...def,
      config: { ...def.config, ...pending.delta },
    };
    try {
      this.updateNode(targetId, updatedDef);
      // Stamp the rate guard only when the update actually applied.
      this.lastTriggeringUpdateAt.set(targetId, Date.now());
    } catch (error) {
      this.logger.logEvent('engine', 'config-update-failed', {
        targetId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  removeNode(id: string, preserveSubject = false): void {
    this.logger.measureTime('engine', 'remove-node', () => {
      // Check node existence
      if (!this.defs.has(id)) {
        this.logger.logEvent('engine', 'remove-nonexistent-node', { nodeId: id });
        this.logger.inputGuardWarn(`Attempt to remove non-existent node: ${id}`);
      } else {
        this.logger.logEvent('engine', 'node-removed', {
          nodeId: id,
          preserveSubject,
        });
      }

      this.cleanupNode(id, preserveSubject);
      this.defs.delete(id);
      this.hookManager.emit(EngineEventType.NODE_REMOVED, id);

      // Update dependent nodes: strip the removed id from inputs AND from controls —
      // otherwise a controller would keep broadcasting into the dead id's slot,
      // resurrecting the slot cleanupNode just deleted (a later node re-added under
      // the same id would inherit the zombie delta on its first compute).
      for (const [nodeId, def] of this.defs.entries()) {
        const dependsAsInput = (def.inputs ?? []).includes(id);
        const dependsAsControl = (def.controls ?? []).includes(id);
        if (dependsAsInput || dependsAsControl) {
          const updatedInputs = (def.inputs ?? []).filter(inputId => inputId !== id);
          const updatedControls = def.controls
            ? def.controls.filter(targetId => targetId !== id)
            : undefined;
          const updatedDef: INodeDefinition = {
            ...def,
            inputs: updatedInputs,
            controls: updatedControls,
          };

          this.logger.logEvent('engine', 'update-dependent-node', {
            nodeId,
            removedInputId: id,
            remainingInputsCount: updatedInputs.length,
          });

          this.updateNode(nodeId, updatedDef);
        }
      }
    });
  }

  observeNode<T = unknown>(id: string): Observable<T> | undefined {
    // Check node existence
    if (!this.subjects.has(id)) {
      this.logger.logEvent('engine', 'observe-nonexistent-node', { nodeId: id });
      this.logger.inputGuardWarn(`Attempt to observe non-existent node: ${id}`, true);
      return undefined;
    } else {
      this.logger.logEvent('engine', 'node-observed', { nodeId: id });

      // Return Observable tracking external subscriptions
      const subject = this.subjects.get(id);
      if (subject) {
        // Wrap original Observable for subscription tracking. Increment inside the subscribe
        // factory (symmetric with the teardown decrement) so calling observeNode without
        // subscribing, or subscribing more than once, keeps the counter accurate.
        return new Observable<T>(observer => {
          this.externalSubscriptionsCount++;
          const subscription = (subject.asObservable() as Observable<T>).subscribe(observer);

          // On unsubscribe decrease counter
          return () => {
            subscription.unsubscribe();
            this.externalSubscriptionsCount--;
          };
        });
      }

      return undefined;
    }
  }

  /**
   * Releases process-level and runtime resources shared by stop() and destroy():
   * the cache-cleanup timer, stats timer, deferred-resume timer, execution context
   * (workers), and the process exit handler. Each field is guarded, so calling this
   * from stop() and again from a later destroy() frees each resource exactly once.
   */
  private releaseRuntimeResources(): void {
    if (this.cacheCleanupInterval) {
      clearInterval(this.cacheCleanupInterval);
      this.cacheCleanupInterval = null;
    }
    if (this.statLoggingInterval) {
      clearInterval(this.statLoggingInterval);
      this.statLoggingInterval = null;
    }
    if (this.resumeUpdateTimer) {
      clearTimeout(this.resumeUpdateTimer);
      this.resumeUpdateTimer = null;
    }
    if (this.executionContext) {
      try {
        this.executionContext.terminate();
        // NodeWorkerContext exposes waitForTermination; fire-and-forget so teardown does not block.
        const contextWithWait = this.executionContext as ExecutionContext & {
          waitForTermination?: (timeoutMs: number) => Promise<void>;
        };
        if (typeof contextWithWait.waitForTermination === 'function') {
          contextWithWait.waitForTermination(1000).catch(() => {
            // Ignore errors
          });
        }
        this.logger.logEvent('engine', 'execution-context-terminated', {
          type: this.executionContext.constructor.name,
        });
      } catch (error) {
        this.logger.logEvent('engine', 'execution-context-error', {
          error: error instanceof Error ? error.message : String(error),
        });
        this.logger.inputGuardError(
          'Error releasing execution context',
          error instanceof Error ? error : undefined
        );
      }
      this.executionContext = undefined;
    }
    if (this.exitHandlerUnsubscribe) {
      this.exitHandlerUnsubscribe();
      this.exitHandlerUnsubscribe = null;
    }
    // Control-channel teardown shared by stop() and destroy(): stop() is terminal
    // (state becomes DESTROYED, so a later destroy() early-returns and would never
    // reach its own cleanup) — release routing subscriptions and slots here.
    this.controlRoutingSubs.forEach(s => s.unsubscribe());
    this.controlRoutingSubs.clear();
    this.controlSlots.clear();
    this.pendingConfigUpdates.forEach(p => clearTimeout(p.timer));
    this.pendingConfigUpdates.clear();
    this.lastTriggeringUpdateAt.clear();
  }

  destroy(): void {
    if (this.state === EngineState.DESTROYED) {
      this.logger.logEvent('engine', 'destroy-skipped', {
        reason: 'already-destroyed',
        engineId: this.engineId,
      });
      return;
    }

    const previousState = this.state;
    this.state = EngineState.STOPPING;

    // Call hook before destruction
    this.hookManager.emit(EngineEventType.BEFORE_DESTROY);

    this.logger.logEvent('engine', 'destroy', {
      engineId: this.engineId,
      previousState,
      nodesCount: this.defs.size,
      hasExecutionContext: !!this.executionContext,
      activeTasksCount: this.activeObservableNodes.size,
    });

    // Log engine destruction
    this.logger.inputGuardWarn(`Destroying ReactiveGraphEngine with ${this.defs.size} nodes`, true);

    // Release timers, execution context (workers) and the exit handler. Shared with
    // stop() so a destroy() after stop() is no longer a leaky no-op.
    this.releaseRuntimeResources();

    this.activeObservableNodes.clear();

    // 🆕 Cleanup pending hooks
    if (this.pendingSkipComputationHooks.size > 0) {
      this.logger.logEvent('engine', 'pending-hooks-cleanup', {
        hookCount: this.pendingSkipComputationHooks.size,
        reason: 'engine-destroy',
      });
      this.pendingSkipComputationHooks.clear();
    }

    // Cancel all deferred updates
    this.nodesToUpdateOnResume.clear();

    // Trigger global destruction signal
    this.destroy$.next();
    this.destroy$.complete();

    // Clean up node-specific resources
    this.nodeDestructors.forEach(destroyer => {
      destroyer.next();
      destroyer.complete();
    });

    // Clean up remaining subscriptions. Control-channel teardown (routing subs,
    // slots, pending timers) already ran inside releaseRuntimeResources() above.
    this.subscriptions.forEach(s => s.unsubscribe());
    this.pausedSubscriptions.forEach(s => s.unsubscribe());
    this.wrappers.forEach(w => w.destroy());

    // Clear all collections
    this.defs.clear();
    this.wrappers.clear();
    this.subjects.clear();
    this.subscriptions.clear();
    this.pausedSubscriptions.clear();
    this.nodeDestructors.clear();

    // Update state to DESTROYED
    this.state = EngineState.DESTROYED;

    // Call hook after destruction
    this.hookManager.emit(EngineEventType.AFTER_DESTROY);

    // Call state change hook
    this.hookManager.emit(EngineEventType.ENGINE_STATE_CHANGED, previousState, this.state);

    // Clear all hooks
    this.hookManager.clearAllEvents();
  }

  /**
   * Gets cache usage statistics
   * @returns Cache statistics or null if caching is disabled
   */
  public getCacheStats(): CacheStats | null {
    const stats = this.cacheProvider ? this.cacheProvider.getStats() : null;

    this.logger.logEvent('engine', 'cache-stats-requested', {
      hasStats: !!stats,
      ...stats,
    });

    return stats;
  }

  /**
   * Clears cache for all nodes or for specific node
   * @param nodeId Node identifier (if not specified, entire cache is cleared)
   */
  public clearCache(nodeId?: string): void {
    if (!this.cacheProvider) {
      this.logger.logEvent('engine', 'cache-clear-skipped', {
        reason: 'Cache provider not available',
        targetNodeId: nodeId,
      });
      return;
    }

    this.logger.logEvent('engine', 'cache-clear', {
      targetNodeId: nodeId ?? 'all',
      statsBeforeClear:
        this.cacheProvider.getStats() as unknown as import('../types/utils').Serializable,
    });

    if (nodeId) {
      this.cacheProvider.invalidate(nodeId);
    } else {
      this.cacheProvider.invalidateAll();
    }
  }

  /**
   * Precomputes and caches node value with specified input data
   * @param nodeId Node identifier
   * @param inputs Input data for precomputation
   * @returns Promise that resolves when precomputation is complete
   */
  public async precomputeNode(nodeId: string, inputs: unknown[]): Promise<void> {
    return this.logger.measureTime('engine', 'precompute-node', async () => {
      this.logger.logEvent('engine', 'precompute-start', {
        nodeId,
        inputsCount: inputs.length,
      });

      if (!this.defs.has(nodeId)) {
        this.logger.logEvent('engine', 'precompute-error', {
          nodeId,
          error: 'Node not found',
        });
        throw new Error(`Node with id '${nodeId}' not found`);
      }

      const def = this.defs.get(nodeId);
      if (!def) {
        this.logger.logEvent('engine', 'precompute-error', {
          nodeId,
          error: 'Node definition not found',
        });
        throw new Error(`Node with id '${nodeId}' not found`);
      }
      const wrapper = this.wrappers.get(nodeId);

      if (!wrapper) {
        this.logger.logEvent('engine', 'precompute-error', {
          nodeId,
          error: 'Node wrapper not found',
        });
        throw new Error(`Wrapper for node '${nodeId}' not found`);
      }

      // Generate cache key
      // Include the control-slot overlay: the wrapper computes with base+slot, so a
      // slot-influenced value must not be cached under the bare base-config key.
      const cacheKey = this.cacheProvider.generateCacheKey(nodeId, inputs, {
        ...(def.config ?? {}),
        ...this.controlSlots.get(nodeId),
      });

      try {
        // Compute and cache result
        const result = wrapper.compute(inputs);

        // If result is Promise, wait for it to resolve
        if (result instanceof Promise) {
          const value = await result;
          this.cacheProvider.set(nodeId, cacheKey, value);
          this.logger.logEvent('engine', 'precompute-async-success', {
            nodeId,
            valueType: typeof value,
          });
        } else {
          this.cacheProvider.set(nodeId, cacheKey, result);
          this.logger.logEvent('engine', 'precompute-sync-success', {
            nodeId,
            valueType: typeof result,
          });
        }
      } catch (error) {
        this.logger.logEvent('engine', 'precompute-error', {
          nodeId,
          error: error instanceof Error ? error.message : String(error),
        });
        this.handleComputeError(nodeId, error);
        throw error;
      }
    });
  }

  /**
   * Exports graph structure to serializable object
   * @param metadata Additional metadata to include in export
   * @returns Object with graph structure description
   */
  public exportGraph(
    metadata?: Readonly<Record<string, import('../types/utils').Serializable>>
  ): IGraphDefinition {
    return this.logger.measureTime('engine', 'export-graph', () => {
      this.logger.inputGuardWarn(`Exporting graph with ${this.defs.size} nodes`, true);

      const nodes: INodeDefinition[] = [];

      // Export all node definitions
      for (const nodeDef of this.defs.values()) {
        nodes.push({
          id: nodeDef.id,
          type: nodeDef.type,
          // Strip runtime fields explicitly (symmetric with exportState) instead of
          // relying on JSON.stringify silently dropping the __setControl function.
          config: nodeDef.config
            ? JSON.parse(JSON.stringify(stripRuntimeFields(nodeDef.config)))
            : undefined,
          inputs: nodeDef.inputs ? [...nodeDef.inputs] : undefined,
          controls: nodeDef.controls ? [...nodeDef.controls] : undefined,
          cacheOptions: nodeDef.cacheOptions ? { ...nodeDef.cacheOptions } : undefined,
        });
      }

      const result = {
        nodes,
        metadata: {
          version: '1.0',
          exportDate: new Date().toISOString(),
          nodesCount: nodes.length,
          ...metadata,
        },
      };

      this.logger.logEvent('engine', 'graph-exported', {
        nodesCount: nodes.length,
        metadataKeys: metadata ? Object.keys(metadata) : [],
      });

      return result;
    });
  }

  /**
   * Imports graph structure from serialized object
   * @param graphDef Graph definition
   * @param options Additional import options
   * @returns Array of added node identifiers
   */
  public importGraph(
    graphDef: IGraphDefinition,
    options: {
      checkCycles?: boolean;
      conflictStrategy?: 'skip' | 'replace' | 'throw';
    } = {}
  ): string[] {
    return this.logger.measureTime('engine', 'import-graph', () => {
      const { checkCycles = true, conflictStrategy = 'throw' } = options;

      this.logger.logEvent('engine', 'graph-import-start', {
        nodesCount: graphDef.nodes.length,
        strategy: conflictStrategy,
        checkCycles,
      });

      this.logger.inputGuardWarn(
        `Importing graph with ${graphDef.nodes.length} nodes (strategy: ${conflictStrategy})`,
        true
      );

      // Check availability of all node types
      const allNodeTypes = new Set<string>();
      for (const node of graphDef.nodes) {
        allNodeTypes.add(node.type);
      }

      // Check if all node types are registered
      const missingTypes: string[] = [];
      for (const nodeType of allNodeTypes) {
        try {
          this.registry.get(nodeType);
        } catch (error) {
          missingTypes.push(nodeType);
        }
      }

      if (missingTypes.length > 0) {
        const errorMessage = `Plugins not found for following node types: ${missingTypes.join(', ')}`;
        this.logger.logEvent('engine', 'import-missing-plugins', {
          missingTypes,
        });
        this.logger.inputGuardError(errorMessage);
        throw new Error(errorMessage);
      }

      // Determine order of node addition: first nodes without inputs
      const nodesWithoutInputs = graphDef.nodes.filter(
        node => !node.inputs || node.inputs.length === 0
      );
      const nodesWithInputs = graphDef.nodes.filter(node => node.inputs && node.inputs.length > 0);

      const orderedNodes = [...nodesWithoutInputs, ...nodesWithInputs];
      const addedNodeIds: string[] = [];
      const failedNodes: string[] = [];

      this.logger.logEvent('engine', 'import-ordered-nodes', {
        sourceNodesCount: nodesWithoutInputs.length,
        dependentNodesCount: nodesWithInputs.length,
      });

      // Add nodes in specific order
      for (const nodeDef of orderedNodes) {
        try {
          // Check if node with this ID exists
          const nodeExists = this.defs.has(nodeDef.id);

          if (nodeExists) {
            if (conflictStrategy === 'throw') {
              this.logger.logEvent('engine', 'import-node-conflict', {
                nodeId: nodeDef.id,
                action: 'throw',
              });
              throw new Error(`Node with ID '${nodeDef.id}' already exists`);
            } else if (conflictStrategy === 'skip') {
              this.logger.logEvent('engine', 'import-node-conflict', {
                nodeId: nodeDef.id,
                action: 'skip',
              });
              this.logger.inputGuardWarn(`Skipping existing node: ${nodeDef.id}`, true);
              continue;
            } else if (conflictStrategy === 'replace') {
              this.logger.logEvent('engine', 'import-node-conflict', {
                nodeId: nodeDef.id,
                action: 'replace',
              });
              this.logger.inputGuardWarn(`Replacing existing node: ${nodeDef.id}`, true);
              this.removeNode(nodeDef.id);
            }
          }

          // Check presence of all input nodes
          if (nodeDef.inputs && nodeDef.inputs.length > 0) {
            for (const inputId of nodeDef.inputs) {
              if (!this.defs.has(inputId) && !addedNodeIds.includes(inputId)) {
                this.logger.logEvent('engine', 'import-missing-input', {
                  nodeId: nodeDef.id,
                  missingInputId: inputId,
                });
                throw new Error(`Input node '${inputId}' not found for node '${nodeDef.id}'`);
              }
            }
          }

          // Add node
          this.addNode(nodeDef);
          addedNodeIds.push(nodeDef.id);
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error);
          this.logger.logEvent('engine', 'import-node-failed', {
            nodeId: nodeDef.id,
            type: nodeDef.type,
            error: errorMessage,
          });
          this.logger.inputGuardError(`Error importing node '${nodeDef.id}': ${errorMessage}`);
          failedNodes.push(nodeDef.id);

          // Don't continue if cycle check is enabled
          if (checkCycles) {
            throw error;
          }
        }
      }

      // Check for cycles after import (if required)
      if (checkCycles && addedNodeIds.length > 0) {
        for (const nodeId of addedNodeIds) {
          // If cycle detected, remove all added nodes and throw error
          if (this.detectCycle(nodeId)) {
            const errorMessage = `Cycle detected in imported graph. Node '${nodeId}' is part of cycle.`;

            this.logger.logEvent('engine', 'import-cycle-detected', {
              nodeId,
              nodesAdded: addedNodeIds.length,
            });

            this.logger.inputGuardError(errorMessage);

            // Remove all added nodes
            for (const id of addedNodeIds) {
              if (this.defs.has(id)) {
                this.removeNode(id);
              }
            }

            throw new Error(errorMessage);
          }
        }
      }

      if (failedNodes.length > 0) {
        this.logger.logEvent('engine', 'import-partial-success', {
          addedCount: addedNodeIds.length,
          failedCount: failedNodes.length,
          failedNodes,
        });
        this.logger.inputGuardWarn(
          `Failed to import following nodes: ${failedNodes.join(', ')}`,
          true
        );
      } else {
        this.logger.logEvent('engine', 'import-complete-success', {
          addedCount: addedNodeIds.length,
          totalCount: graphDef.nodes.length,
        });
      }

      this.logger.inputGuardWarn(
        `Successfully imported ${addedNodeIds.length} of ${graphDef.nodes.length} nodes`,
        true
      );
      return addedNodeIds;
    });
  }

  /**
   * Starts engine
   */
  start(): void {
    if (this.state !== EngineState.INITIALIZED && this.state !== EngineState.PAUSED) {
      const error = new Error(`Cannot start engine in state: ${this.state}`);
      this.logger.inputGuardError(error.message);
      throw error;
    }

    // 🧹 Clear errorHistoryLastExecution at start of each start (keep errorCount for cumulative statistics)
    this.reseterrorHistoryLastExecution();

    const previousState = this.state;
    this.state = EngineState.RUNNING;

    this.logger.logEvent('engine', 'start', {
      previousState,
      engineId: this.engineId,
      nodesCount: this.defs.size,
    });

    // If was paused, restore subscriptions
    if (previousState === EngineState.PAUSED) {
      this.logger.logEvent('engine', 'resuming-from-paused', {
        previousState,
        currentState: this.state,
      });
      this.resumeAllSubscriptions();
    } else if (previousState === EngineState.INITIALIZED) {
      // If first start - update start time and create subscriptions for all nodes
      this.logger.logEvent('engine', 'starting-from-initialized', {
        previousState,
        currentState: this.state,
      });
      this.startTime = Date.now();
      this.recreateNodeSubscriptions(); // Create subscriptions for all nodes
    }

    // Call hooks
    this.hookManager.emit(EngineEventType.ENGINE_STARTED, previousState);
    this.hookManager.emit(EngineEventType.ENGINE_STATE_CHANGED, previousState, this.state);
  }

  /**
   * Pauses engine
   */
  pause(): void {
    if (this.state !== EngineState.RUNNING) {
      const error = new Error(`Cannot pause engine in state: ${this.state}`);
      this.logger.inputGuardError(error.message);
      throw error;
    }

    const previousState = this.state;
    this.state = EngineState.PAUSED;

    // Pause subscriptions
    this.pauseAllSubscriptions();

    this.logger.logEvent('engine', 'pause', {
      engineId: this.engineId,
      nodesCount: this.defs.size,
      savedSubscriptions: this.pausedSubscriptions.size,
    });

    // Call hooks
    this.hookManager.emit(EngineEventType.ENGINE_PAUSED);
    this.hookManager.emit(EngineEventType.ENGINE_STATE_CHANGED, previousState, this.state);
  }

  /**
   * Resumes engine after pause
   */
  resume(): void {
    if (this.state !== EngineState.PAUSED) {
      const error = new Error(`Cannot resume engine in state: ${this.state}`);
      this.logger.inputGuardError(error.message);
      throw error;
    }

    const previousState = this.state;
    this.state = EngineState.RUNNING;

    // Restore subscriptions - this will also apply deferred updates
    this.resumeAllSubscriptions();

    this.logger.logEvent('engine', 'resume', {
      engineId: this.engineId,
      nodesCount: this.defs.size,
      restoredSubscriptions: this.pausedSubscriptions.size,
      pendingUpdates: this.nodesToUpdateOnResume.size,
    });

    // Call hooks
    this.hookManager.emit(EngineEventType.ENGINE_RESUMED);
    this.hookManager.emit(EngineEventType.ENGINE_STATE_CHANGED, previousState, this.state);
  }

  /**
   * Stops engine
   */
  stop(): void {
    if (this.state === EngineState.DESTROYED) {
      const error = new Error('Engine already destroyed');
      this.logger.inputGuardError(error.message);
      throw error;
    }

    const previousState = this.state;
    this.state = EngineState.STOPPING;

    if (this.hookManager.hasHandlers(EngineEventType.BEFORE_DESTROY)) {
      this.hookManager.emit(EngineEventType.BEFORE_DESTROY);
    }

    this.logger.logEvent('engine', 'stop', {
      engineId: this.engineId,
      previousState,
      nodesCount: this.defs.size,
    });

    // Cancel all subscriptions and tasks
    this.cancelAllSubscriptions();
    this.cancelAllTasks();

    // Release timers, execution context (workers) and the exit handler. stop() is
    // terminal (it sets DESTROYED), so it must free the same resources as destroy().
    this.releaseRuntimeResources();

    this.state = EngineState.DESTROYED;

    if (this.hookManager.hasHandlers(EngineEventType.AFTER_DESTROY)) {
      this.hookManager.emit(EngineEventType.AFTER_DESTROY);
    }

    if (this.hookManager.hasHandlers(EngineEventType.ENGINE_STATE_CHANGED)) {
      this.hookManager.emit(EngineEventType.ENGINE_STATE_CHANGED, previousState, this.state);
    }
  }

  /**
   * Returns current engine state
   */
  getState(): EngineState {
    return this.state;
  }

  /**
   * Returns current engine statistics
   */
  getStats(): EngineStats {
    return this.collectEngineStats();
  }

  /**
   * Resets error counters and statistics
   */
  resetStats(): void {
    this.errorCount = 0;
    this.computeCount = 0;
    this.errorHistoryLastExecution = [];

    this.logger.logEvent('engine', 'stats-reset', {
      engineId: this.engineId,
    });
  }

  /**
   * Clears only error history (keeps errorCount for cumulative statistics)
   */
  reseterrorHistoryLastExecution(): void {
    this.errorHistoryLastExecution = [];

    this.logger.logEvent('engine', 'error-history-reset', {
      engineId: this.engineId,
      errorCountPreserved: this.errorCount,
    });
  }

  /**
   * Returns list of all node identifiers in graph
   */
  getNodeIds(): string[] {
    return Array.from(this.defs.keys());
  }

  /**
   * Cancels all subscriptions
   */
  private cancelAllSubscriptions(): void {
    // Cancel existing subscriptions
    for (const subscription of this.subscriptions.values()) {
      subscription.unsubscribe();
    }
    this.subscriptions.clear();

    // Cancel saved subscriptions
    for (const subscription of this.pausedSubscriptions.values()) {
      subscription.unsubscribe();
    }
    this.pausedSubscriptions.clear();
  }

  /**
   * Clears active observable task tracking (subscriptions are unsubscribed separately)
   */
  private cancelAllTasks(): void {
    if (this.activeObservableNodes.size > 0) {
      this.logger.logEvent('engine', 'observable-tasks-cleanup', {
        taskCount: this.activeObservableNodes.size,
        reason: 'engine-stop',
      });
      this.activeObservableNodes.clear();
    }

    // Cleanup deferred hooks
    if (this.pendingSkipComputationHooks.size > 0) {
      this.logger.logEvent('engine', 'pending-hooks-cleanup', {
        hookCount: this.pendingSkipComputationHooks.size,
        reason: 'engine-stop',
      });
      this.pendingSkipComputationHooks.clear();
    }
  }

  /**
   * Pauses all subscriptions
   */
  private pauseAllSubscriptions(): void {
    for (const [nodeId, subscription] of this.subscriptions.entries()) {
      this.pausedSubscriptions.set(nodeId, subscription);
      subscription.unsubscribe();
    }
    this.subscriptions.clear();

    this.logger.logEvent('engine', 'subscriptions-paused', {
      pausedCount: this.pausedSubscriptions.size,
    });
  }

  /**
   * Restores subscriptions after pause
   */
  private resumeAllSubscriptions(): void {
    // Recreate all subscriptions
    const createdCount = this.recreateNodeSubscriptions();

    this.logger.logEvent('engine', 'subscriptions-resumed', {
      createdCount,
      previouslyPaused: this.pausedSubscriptions.size,
    });

    this.pausedSubscriptions.clear();

    // Apply deferred updates after restoring subscriptions
    if (this.nodesToUpdateOnResume.size > 0) {
      const updates = [...this.nodesToUpdateOnResume.entries()];
      this.nodesToUpdateOnResume.clear();

      // Give small delay before applying updates. Track the timer so teardown can
      // cancel it, and guard the callback so a resume()->destroy() race cannot throw
      // "Cannot update node in destroyed engine" from an untracked timer.
      this.resumeUpdateTimer = setTimeout(() => {
        this.resumeUpdateTimer = null;
        if (this.state === EngineState.DESTROYED || this.state === EngineState.STOPPING) {
          return;
        }
        for (const [nodeId, nodeDef] of updates) {
          try {
            this.logger.logEvent('engine', 'apply-deferred-update', { nodeId });
            this.updateNode(nodeId, nodeDef);
          } catch (error) {
            this.logger.logEvent('engine', 'apply-deferred-update-error', {
              nodeId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }, 10);
    }
  }

  /**
   * Recreates subscriptions for all nodes
   * @returns Number of recreated subscriptions
   */
  private recreateNodeSubscriptions(): number {
    let createdCount = 0;

    for (const [nodeId, def] of this.defs.entries()) {
      this.recreateNodeSubscription(nodeId, def);
      createdCount++;
    }

    this.logger.logEvent('engine', 'subscriptions-recreated', {
      count: createdCount,
    });

    return createdCount;
  }

  /**
   * Recreates subscription for specific node
   */
  private recreateNodeSubscription(nodeId: string, def: INodeDefinition): void {
    const wrapper = this.wrappers.get(nodeId);
    const subject = this.subjects.get(nodeId);

    this.logger.logEvent('engine', 'recreating-subscription', {
      nodeId,
      hasWrapper: !!wrapper,
      hasSubject: !!subject,
      subjectValue: subject?.getValue() as import('../types/utils').Serializable,
      subjectValueType: typeof subject?.getValue(),
      inputsCount: def.inputs?.length ?? 0,
    });

    if (!wrapper || !subject) {
      this.logger.logEvent('engine', 'recreate-subscription-failed', {
        nodeId,
        hasWrapper: !!wrapper,
        hasSubject: !!subject,
      });
      return;
    }

    // 🔧 UPDATE config wrapper with subject for data nodes
    // Category comes from plugin, fallback to config for backward compatibility
    const plugin = this.registry.get(def.type);
    const category: NodeCategory | undefined =
      plugin.category ?? (def.config?.category as NodeCategory | undefined);
    if (category === 'data' && wrapper && 'config' in wrapper) {
      const wrapperWithConfig = wrapper as unknown as { config: Record<string, unknown> };
      wrapperWithConfig.config.__subject = subject;
      this.logger.logEvent('engine', 'wrapper-config-updated', {
        nodeId,
        type: def.type,
        category,
        hasSubject: !!wrapperWithConfig.config.__subject,
      });
    }

    // Control-channel: keep the imperative writer present after resume paths
    // (routing subscriptions live on the subject and survive stop/resume untouched)
    this.injectControlRuntime(def, wrapper);

    // Create new destructor
    const destroy$ = new Subject<void>();
    this.nodeDestructors.set(nodeId, destroy$);

    const inputStreams = (def.inputs ?? []).map(
      inputId => this.subjects.get(inputId) ?? new BehaviorSubject<unknown>(INIT_NODE_EXEC)
    );

    // For nodes without inputs just execute computation
    if (inputStreams.length === 0) {
      try {
        this.computeCount++;
        const obs = toObservable(wrapper.compute([]));
        this.activeObservableNodes.add(nodeId);

        const sub = obs.subscribe({
          next: value => this.emitNodeResult(nodeId, value, 'compute'),
          error: error => {
            this.handleComputeError(nodeId, error);
            this.emitNodeResult(nodeId, null, 'error');
            this.activeObservableNodes.delete(nodeId);
            this.checkAndEmitPendingSkipComputationHooks();
          },
          complete: () => {
            this.activeObservableNodes.delete(nodeId);
            this.checkAndEmitPendingSkipComputationHooks();
          },
        });
        this.subscriptions.set(nodeId, sub);
      } catch (error) {
        try {
          this.handleComputeError(nodeId, error);
        } catch (handleError) {
          this.logger.error('Error in handleComputeError', handleError);
        }
        this.emitNodeResult(nodeId, null, 'error');
      }
      return;
    }

    // Inputs pipeline: emits resolved input arrays
    let inputPipeline: Observable<unknown[]> = combineLatest(inputStreams).pipe(
      takeUntil(this.destroy$),
      takeUntil(destroy$),
      skipWhile(values => values.includes(INIT_NODE_EXEC)), // Wait until all nodes are initialized
      mergeMap(values => Promise.all(values)) // Wait until all promises resolve
    );

    // Plugin-level override, see addNode.
    const nodeDebounceTime = plugin.debounceTime ?? this.options.debounceTime;
    if (nodeDebounceTime && nodeDebounceTime > 0) {
      inputPipeline = inputPipeline.pipe(debounceTime(nodeDebounceTime));
    }

    if (this.options.throttleTime && this.options.throttleTime > 0) {
      inputPipeline = inputPipeline.pipe(throttleTime(this.options.throttleTime));
    }

    if (this.options.distinctValues) {
      inputPipeline = inputPipeline.pipe(
        distinctUntilChanged((prev, curr) => this.safeJsonEqual(prev, curr))
      );
    }

    // Computation pipeline: emits computed values tagged with their origin
    const pipeline = inputPipeline.pipe(
      mergeMap(values => {
        try {
          this.computeCount++;
          const result = wrapper.compute(values);
          const obs = toObservable(result);
          this.activeObservableNodes.add(nodeId);

          return obs.pipe(
            map(toComputeEmission),
            catchError(error => {
              this.handleComputeError(nodeId, error);
              return from([ERROR_EMISSION]);
            }),
            finalize(() => {
              this.activeObservableNodes.delete(nodeId);
              this.checkAndEmitPendingSkipComputationHooks();
            })
          );
        } catch (error) {
          this.handleComputeError(nodeId, error);
          return from([ERROR_EMISSION]);
        }
      })
    );

    const sub = pipeline.subscribe({
      next: ({ value, origin }) => {
        this.emitNodeResult(nodeId, value, origin);
      },
      error: error => {
        this.handleComputeError(nodeId, error);
        this.emitNodeResult(nodeId, null, 'error');
      },
    });

    this.subscriptions.set(nodeId, sub);
  }

  /**
   * Collects current engine statistics
   */
  private collectEngineStats(): EngineStats {
    const memUsage = this.environmentAdapter.getMemoryUsage();

    // Count internal engine subscriptions
    const internalSubscriptions = this.subscriptions.size;

    // Count external subscriptions to nodes
    const externalSubscriptions = this.externalSubscriptionsCount;

    let activeDataNodes = 0;
    for (const [, def] of this.defs.entries()) {
      // Category comes from plugin, fallback to config for backward compatibility
      const plugin = this.registry.get(def.type);
      const category: NodeCategory | undefined =
        plugin.category ?? (def.config?.category as NodeCategory | undefined);
      if (category === 'data' && def.config?.isSubscribed === true) {
        activeDataNodes++;
      }
    }

    const totalSubscriptions = internalSubscriptions + externalSubscriptions + activeDataNodes;

    const totalActiveTasks = this.activeObservableNodes.size;

    return {
      timestamp: Date.now(),
      state: this.state,
      nodesCount: this.defs.size,
      activeSubscriptions: totalSubscriptions,
      activeTasks: totalActiveTasks,
      pendingHooks: this.pendingSkipComputationHooks.size,
      errorCount: this.errorCount,
      computeCount: this.computeCount,
      memoryUsage: {
        heapUsed: memUsage.heapUsed,
        heapTotal: memUsage.heapTotal,
        external: memUsage.external,
        rss: memUsage.rss,
      },
      uptime: Date.now() - this.startTime,
      cacheStats: this.cacheProvider?.getStats() || null,
      errorHistoryLastExecution: [...this.errorHistoryLastExecution], // 🆕 Add error history to statistics (only for getStats, NOT for state saving)
    };
  }

  /**
   * Collects memory usage statistics
   */
  private collectMemoryStats(): EngineMemoryStats {
    const memUsage = this.environmentAdapter.getMemoryUsage();

    return {
      heapUsed: memUsage.heapUsed,
      heapTotal: memUsage.heapTotal,
      external: memUsage.external,
      rss: memUsage.rss,
    };
  }

  /**
   * Sets up periodic statistics logging
   */
  private setupStatsLogging(): void {
    // Clear previous timer if it exists
    if (this.statLoggingInterval) {
      clearInterval(this.statLoggingInterval);
      this.statLoggingInterval = null;
    }

    if (this.options.statLoggingInterval && this.options.statLoggingInterval > 0) {
      this.statLoggingInterval = setInterval(() => {
        if (this.state === EngineState.RUNNING) {
          const stats = this.collectEngineStats();

          this.logger.logEvent(
            'engine',
            'periodic-stats',
            stats as unknown as Readonly<Record<string, import('../types/utils').Serializable>>
          );

          // Fix HEALTH_CHECK hook call
          if (this.hookManager.hasHandlers(EngineEventType.HEALTH_CHECK)) {
            const memoryStats = this.collectMemoryStats();
            this.hookManager.emit(EngineEventType.HEALTH_CHECK, {
              engineId: this.engineId,
              stats,
              memory: memoryStats,
              state: this.state,
            });
          }

          // Check threshold values
          this.checkErrorThreshold();
          this.checkMemoryThreshold();
        }
      }, this.options.statLoggingInterval);

      // Register exit handler to clear timer
      this.exitHandlerUnsubscribe = this.environmentAdapter.onExit(() => {
        if (this.statLoggingInterval) {
          clearInterval(this.statLoggingInterval);
          this.statLoggingInterval = null;
        }
      });
    }
  }

  /**
   * Checks if error threshold is exceeded
   */
  private checkErrorThreshold(): void {
    if (!this.options.errorThreshold) return;

    const timeWindow = this.options.errorTimeWindow ?? 60000; // Default 1 minute
    const now = Date.now();
    const recentErrors = this.errorHistoryLastExecution.filter(e => now - e.timestamp < timeWindow);

    if (recentErrors.length >= this.options.errorThreshold) {
      this.logger.logEvent('engine', 'error-threshold-exceeded', {
        errorCount: recentErrors.length,
        threshold: this.options.errorThreshold,
        timeWindow,
      });

      // Fix ERROR_THRESHOLD_EXCEEDED hook call
      if (this.hookManager.hasHandlers(EngineEventType.ERROR_THRESHOLD_EXCEEDED)) {
        this.hookManager.emit(EngineEventType.ERROR_THRESHOLD_EXCEEDED, {
          errorCount: recentErrors.length,
          threshold: this.options.errorThreshold,
          timeWindowMs: timeWindow,
        });
      }
    }
  }

  /**
   * Checks if memory usage threshold is exceeded
   */
  private checkMemoryThreshold(): void {
    if (!this.options.memoryThreshold) return;

    const memoryUsage = this.environmentAdapter.getMemoryUsage().heapUsed;

    if (memoryUsage > this.options.memoryThreshold) {
      this.logger.logEvent('engine', 'memory-threshold-exceeded', {
        memoryUsage,
        threshold: this.options.memoryThreshold,
        mbUsed: Math.round((memoryUsage / 1024 / 1024) * 100) / 100,
      });

      // Fix MEMORY_THRESHOLD_EXCEEDED hook call
      if (this.hookManager.hasHandlers(EngineEventType.MEMORY_THRESHOLD_EXCEEDED)) {
        this.hookManager.emit(EngineEventType.MEMORY_THRESHOLD_EXCEEDED, {
          usedMemory: memoryUsage,
          threshold: this.options.memoryThreshold,
          memoryLimit: undefined, // Can be added if memory limit data is available
        });
      }
    }
  }

  /**
   * Exports full engine state for serialization
   * @param includeMetadata Whether to include additional metadata
   * @returns Serializable state object
   */
  public exportState(includeMetadata = false): EngineStateSnapshot {
    this.logger.logEvent('engine', 'state-export-started', {
      engineId: this.engineId,
      nodeCount: this.defs.size,
      includeMetadata,
    });

    // Per-node error count from last execution history (so exported state reflects which nodes had errors)
    const nodeErrorCounts = new Map<string, number>();
    for (const entry of this.errorHistoryLastExecution) {
      const n = nodeErrorCounts.get(entry.nodeId) ?? 0;
      nodeErrorCounts.set(entry.nodeId, n + 1);
    }

    // Collect node states
    const nodes: Record<string, NodeState> = {};

    for (const [nodeId, nodeDef] of this.defs.entries()) {
      const subject = this.subjects.get(nodeId);
      if (!subject) continue;

      // Save cache state for this node
      const nodeCacheData = this.cacheProvider.exportNodeCache?.(nodeId) as unknown;

      // Clear runtime fields from config with safe serialization
      let cleanConfig: NodeConfig | undefined = undefined;
      if (nodeDef.config) {
        try {
          // First clear runtime fields
          const strippedConfig = stripRuntimeFields(nodeDef.config);
          // Then safely serialize
          cleanConfig = JSON.parse(JSON.stringify(strippedConfig));
        } catch (error) {
          // If serialization failed due to circular references,
          // use stripRuntimeFields to create copy without problematic fields
          cleanConfig = stripRuntimeFields(nodeDef.config);
        }
      }

      // Create state object for node
      const nodeState: NodeState = {
        id: nodeId,
        type: nodeDef.type,
        inputs: nodeDef.inputs ?? [],
        controls: nodeDef.controls ? [...nodeDef.controls] : undefined,
        config: cleanConfig,
        currentValue: serializeValue(subject.getValue()), // Convert Symbol to strings
        errorCount: nodeErrorCounts.get(nodeId) ?? 0,
        cacheData: nodeCacheData,
      };

      nodes[nodeId] = nodeState;
    }

    // Collect statistics
    const stats = this.getStats();

    // Collect metadata if needed
    const metadata: Record<string, unknown> = {};
    if (includeMetadata) {
      metadata.exportTime = new Date().toISOString();
      metadata.nodeTypes = [...new Set(Object.values(nodes).map(n => n.type))];
      metadata.externalSubscriptionsCount = this.externalSubscriptionsCount;
      metadata.version = '1.0'; // Export format version
    }

    // Create state object with safe serialization
    // Always export state as STOPPED for correct import
    // Control-channel slots (already runtime-stripped plain objects). Serialized so an
    // addressed controller's per-target state survives restarts — its last payload may
    // cover only a subset of targets, so the currentValue replay alone is not enough.
    // Omitted entirely when empty: persisted snapshots of controls-less graphs stay
    // byte-identical to the pre-channel format.
    let controlSlotsSnapshot: Record<string, NodeConfig> | undefined;
    if (this.controlSlots.size > 0) {
      controlSlotsSnapshot = {};
      for (const [targetId, slot] of this.controlSlots.entries()) {
        controlSlotsSnapshot[targetId] = { ...slot };
      }
    }

    const stateSnapshot: EngineStateSnapshot = {
      engineId: this.engineId,
      createdAt: this.startTime,
      exportedAt: Date.now(),
      state: EngineState.INITIALIZED, // Always export as INITIALIZED for correct import
      options: this.snapshotOptions(),
      stats,
      nodes,
      controlSlots: controlSlotsSnapshot,
      metadata: includeMetadata
        ? (metadata as Readonly<Record<string, import('../types/utils').Serializable>>)
        : undefined,
    };

    // Check if state can be serialized
    try {
      JSON.stringify(stateSnapshot);
    } catch (error) {
      this.logger.logEvent('engine', 'state-export-warning', {
        engineId: this.engineId,
        error: 'Circular reference detected, using fallback serialization',
      });

      // If there are circular references, create simplified version
      const fallbackSnapshot: EngineStateSnapshot = {
        engineId: this.engineId,
        createdAt: this.startTime,
        exportedAt: Date.now(),
        state: EngineState.INITIALIZED, // Always export as INITIALIZED
        options: this.snapshotOptions(),
        stats: {
          ...stats,
          // Remove fields that may contain circular references
          errorHistoryLastExecution: [],
        },
        nodes,
        controlSlots: controlSlotsSnapshot,
        metadata: includeMetadata
          ? (metadata as Readonly<Record<string, import('../types/utils').Serializable>>)
          : undefined,
      };

      return fallbackSnapshot;
    }

    this.logger.logEvent('engine', 'state-exported', {
      engineId: this.engineId,
      nodeCount: Object.keys(nodes).length,
      state: this.state,
      exportedAt: stateSnapshot.exportedAt,
    });

    return stateSnapshot;
  }

  /**
   * Imports full engine state from serialized object
   * @param state Serialized state
   * @param options Import options
   * @returns Promise that resolves when state is imported
   */
  public async importState(
    state: EngineStateSnapshot,
    options: {
      preserveOptions?: boolean;
      validateTypes?: boolean;
    } = {}
  ): Promise<void> {
    const { preserveOptions = true, validateTypes = true } = options;

    // Check that engine is not destroyed
    if (this.state === EngineState.DESTROYED) {
      throw new Error('Cannot import state into destroyed engine');
    }

    this.logger.logEvent('engine', 'state-import-started', {
      engineId: state.engineId,
      nodesCount: Object.keys(state.nodes).length,
      importState: state.state,
      currentState: this.state,
    });

    // Save current engine state
    const currentState = this.state;

    // If engine is currently running, stop it first
    if (currentState === EngineState.RUNNING) {
      this.pause();
    }

    try {
      // Clear current state, preserving options if needed
      this.clearAllData(preserveOptions);

      // Restore basic properties (use cast to bypass readonly)
      (this as unknown as { engineId: string }).engineId = state.engineId;
      this.startTime = state.createdAt;

      // Restore options if not preserving current ones
      if (!preserveOptions) {
        (this as unknown as { options: IEngineOptions }).options = { ...state.options };
      }

      // Restore statistics
      this.computeCount = state.stats?.computeCount ?? 0;
      this.errorCount = state.stats?.errorCount ?? 0;

      if (state.stats?.errorHistoryLastExecution) {
        this.errorHistoryLastExecution = [...state.stats.errorHistoryLastExecution];
      }

      // Create nodes in correct order (first without input data)
      const nodeIds = Object.keys(state.nodes);

      // First nodes without inputs
      const nodesWithoutInputs = nodeIds.filter(
        id => !state.nodes[id]?.inputs || state.nodes[id]?.inputs.length === 0
      );

      // Then other nodes
      const nodesWithInputs = nodeIds.filter(
        id => state.nodes[id]?.inputs && (state.nodes[id]?.inputs.length ?? 0) > 0
      );

      // Create nodes without computing their values
      const orderedNodes = [...nodesWithoutInputs, ...nodesWithInputs];

      for (const nodeId of orderedNodes) {
        const nodeState = state.nodes[nodeId];

        // Skip if nodeState is undefined
        if (!nodeState) {
          this.logger.logEvent('engine', 'import-node-skip', {
            nodeId,
            reason: 'Node state not found',
          });
          continue;
        }

        // Check that node type is registered
        if (validateTypes) {
          try {
            this.registry.get(nodeState.type);
          } catch (error) {
            this.logger.logEvent('engine', 'import-node-error', {
              nodeId,
              type: nodeState.type,
              error: 'Plugin not found',
            });
            throw new Error(`Plugin for node type '${nodeState.type}' not found`);
          }
        }

        // Create node definition
        const nodeDef: INodeDefinition = {
          id: nodeState.id,
          type: nodeState.type,
          inputs: [...nodeState.inputs],
          controls: nodeState.controls ? [...nodeState.controls] : undefined,
          config: nodeState.config ? JSON.parse(JSON.stringify(nodeState.config)) : undefined,
        };

        // Add node without computation
        this.addNodeWithoutCompute(nodeDef);

        // Restore cache for node if it exists
        if (nodeState.cacheData && this.cacheProvider.importNodeCache) {
          await this.cacheProvider.importNodeCache(nodeId, nodeState.cacheData as never);
        }

        // Restore node value if it exists
        if (nodeState.currentValue !== undefined) {
          const subject = this.subjects.get(nodeId);
          if (subject) {
            // Convert strings back to Symbol values
            const restoredValue = deserializeValue(nodeState.currentValue);

            this.logger.logEvent('engine', 'state-value-restored', {
              nodeId,
              hasValue: restoredValue !== null && restoredValue !== undefined,
              valueType: typeof restoredValue,
              isINIT_NODE_EXEC: restoredValue === INIT_NODE_EXEC,
              isSKIP_NODE_EXEC: restoredValue === SKIP_NODE_EXEC,
            });
            this.emitNodeResult(nodeId, restoredValue, 'restore');
          } else {
            this.logger.logEvent('engine', 'state-restore-warning', {
              nodeId,
              error: 'Subject not found during state restoration',
            });
          }
        } else {
          this.logger.logEvent('engine', 'state-no-value', {
            nodeId,
            reason: 'currentValue is undefined',
          });
        }
      }

      // Restore control-channel slots through the SAME writer as live pushes
      // (setControlSlot: guards, strip, deepSanitize when sanitizeInput is on, log) —
      // authoritative over the currentValue replay that ran during the node loop
      // (addressed routing: the last payload covers a subset of targets; a 'hold'
      // last emission covers none; per-key merge over replay equals replace here).
      // Older snapshots without the field keep the replay-derived slots (compat).
      if (state.controlSlots) {
        for (const [targetId, slot] of Object.entries(state.controlSlots)) {
          this.setControlSlot(targetId, slot as NodeConfig);
        }
      }

      // Set engine state
      if (state.state === EngineState.RUNNING) {
        // If imported state was RUNNING, start engine
        this.start();
      } else {
        // Otherwise set imported state
        this.state = state.state;
      }

      this.logger.logEvent('engine', 'state-imported', {
        engineId: this.engineId,
        nodesRestored: orderedNodes.length,
        currentState: this.state,
      });

      // Notify about restoration
      if (this.hookManager.hasHandlers(EngineEventType.ENGINE_RESTORED)) {
        this.hookManager.emit(EngineEventType.ENGINE_RESTORED, {
          engineId: this.engineId,
          nodeCount: this.defs.size,
          previousState: currentState,
          currentState: this.state,
        });
      }
    } catch (error) {
      // On error restore previous state
      this.state = currentState;

      this.logger.logEvent('engine', 'state-import-failed', {
        error: error instanceof Error ? error.message : String(error),
      });

      throw error;
    }
  }

  /**
   * Clears all engine data, optionally preserving settings
   */
  private clearAllData(preserveOptions = true): void {
    const savedOptions = preserveOptions ? { ...this.options } : undefined;

    // Cancel all subscriptions
    this.cancelAllSubscriptions();

    // Cancel active tasks
    this.cancelAllTasks();

    // Cleanup nodes
    for (const nodeId of this.defs.keys()) {
      this.cleanupNode(nodeId, false);
    }

    // Clear all collections
    this.defs.clear();
    this.wrappers.clear();
    this.subjects.clear();
    this.subscriptions.clear();
    this.pausedSubscriptions.clear();
    this.nodeDestructors.clear();
    this.nodesToUpdateOnResume.clear();
    // Routing subs were dropped per-node by the cleanupNode loop above (their keys
    // are always a subset of defs). Slots/pending CAN outlive defs — __setControl
    // and requestConfigUpdate accept dynamic ids — so these sweeps are load-bearing.
    this.controlSlots.clear();
    this.pendingConfigUpdates.forEach(p => clearTimeout(p.timer));
    this.pendingConfigUpdates.clear();
    this.lastTriggeringUpdateAt.clear();

    // Reset counters
    this.computeCount = 0;
    this.errorCount = 0;
    this.errorHistoryLastExecution = [];

    // Restore settings if needed
    if (preserveOptions && savedOptions) {
      (this as unknown as { options: IEngineOptions }).options = savedOptions;
    }
  }

  /**
   * Creates node without starting computations
   * @param def Node definition
   */
  private addNodeWithoutCompute(def: INodeDefinition): void {
    const sanitizedDef = this.validateAndSanitizeNode(def);

    if (this.defs.has(sanitizedDef.id)) {
      this.logger.logEvent('engine', 'node-already-exists', { nodeId: sanitizedDef.id });
      throw new Error(`Node with id '${sanitizedDef.id}' already exists.`);
    }

    this.defs.set(sanitizedDef.id, sanitizedDef);

    const plugin = this.registry.get(sanitizedDef.type);

    // Create wrapper with execution context
    const wrapper = createNodeWrapper(
      plugin,
      sanitizedDef.config ?? {},
      this.options.executionMode === EngineExecutionMode.PARALLEL
        ? this.executionContext
        : undefined,
      () => this.controlSlots.get(sanitizedDef.id)
    );

    const subject = new BehaviorSubject<unknown>(INIT_NODE_EXEC);
    this.logger.logEvent('engine', 'subject-created', {
      nodeId: sanitizedDef.id,
      initialValue: 'INIT_NODE_EXEC',
    });

    // 🔧 ADD subject to config wrapper for data nodes
    // Category comes from plugin, fallback to config for backward compatibility
    const category: NodeCategory | undefined =
      plugin.category ?? (sanitizedDef.config?.category as NodeCategory | undefined);
    if (category === 'data' && wrapper && 'config' in wrapper) {
      const wrapperWithConfig = wrapper as unknown as { config: Record<string, unknown> };
      wrapperWithConfig.config.__subject = subject;
      this.logger.logEvent('engine', 'wrapper-config-initialized', {
        nodeId: sanitizedDef.id,
        type: sanitizedDef.type,
        category,
        hasSubject: !!wrapperWithConfig.config.__subject,
      });
    }

    // Control-channel: imperative writer + broadcast routing for controllers
    this.injectControlRuntime(sanitizedDef, wrapper);
    this.setupControlRouting(sanitizedDef, subject);

    // Set cache options for node if specified
    if (sanitizedDef.cacheOptions) {
      this.cacheProvider.setNodeOptions(sanitizedDef.id, sanitizedDef.cacheOptions);
    }

    // Store wrapper and subject
    this.wrappers.set(sanitizedDef.id, wrapper);
    this.subjects.set(sanitizedDef.id, subject);

    // Create destructor
    const destroy$ = new Subject<void>();
    this.nodeDestructors.set(sanitizedDef.id, destroy$);

    this.logger.logEvent('engine', 'node-added-without-compute', {
      nodeId: sanitizedDef.id,
      type: sanitizedDef.type,
      inputsCount: (sanitizedDef.inputs ?? []).length,
    });
  }

  /**
   * Emits NODE_SKIP_COMPUTATION hook if there are no active observable tasks
   * Otherwise saves hook for deferred emission
   */
  private emitSkipComputationHookIfReady(nodeId: string): void {
    if (this.activeObservableNodes.size === 0) {
      this.hookManager.emit(EngineEventType.NODE_SKIP_COMPUTATION, nodeId);
      this.logger.logEvent('engine', 'node-skip-computation', {
        nodeId,
        engineState: this.state,
        activeTasks: 0,
      });
    } else {
      this.pendingSkipComputationHooks.add(nodeId);
      this.logger.logEvent('engine', 'node-skip-computation-deferred', {
        nodeId,
        engineState: this.state,
        activeTasks: this.activeObservableNodes.size,
      });
    }
  }

  /**
   * Checks and emits deferred NODE_SKIP_COMPUTATION hooks when observables complete
   */
  private checkAndEmitPendingSkipComputationHooks(): void {
    if (this.activeObservableNodes.size === 0 && this.pendingSkipComputationHooks.size > 0) {
      // All Promises completed - emit deferred hooks
      const nodeIds = Array.from(this.pendingSkipComputationHooks);
      this.pendingSkipComputationHooks.clear();

      // Emit hook for each node
      nodeIds.forEach(nodeId => {
        this.hookManager.emit(EngineEventType.NODE_SKIP_COMPUTATION, nodeId);
        this.logger.logEvent('engine', 'node-skip-computation', {
          nodeId,
          engineState: this.state,
          activeTasks: 0,
          wasDeferred: true,
        });
      });
    }
  }
}

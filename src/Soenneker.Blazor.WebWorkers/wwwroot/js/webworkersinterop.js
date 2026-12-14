function parseJson(value) {
    return typeof value === "string" ? JSON.parse(value) : value;
}

function nowIso() {
    return new Date().toISOString();
}

function resolveBrowserUrl(path) {
    return new URL(path, document.baseURI).toString();
}

function normalizeWorkerType(workerType) {
    if (typeof workerType === "string") {
        return workerType.toLowerCase() === "module" ? "module" : "classic";
    }

    return workerType === 1 ? "module" : "classic";
}

const DEFAULT_POOL_NAME = "default";
const DEFAULT_RUNTIME_SCRIPT_PATH = "_framework/dotnet.js";
const DEFAULT_BOOT_CONFIG_PATH = "_framework/blazor.boot.json";
const DEFAULT_DOTNET_WORKER_SCRIPT_PATH = new URL("./workers/dotnetwebworker.min.js", import.meta.url).toString();

function normalizePoolName(poolName) {
    return typeof poolName === "string" && poolName.trim().length > 0 ? poolName : DEFAULT_POOL_NAME;
}

class WorkQueue {
    constructor() {
        this.items = [];
        this.head = 0;
    }

    get length() {
        return this.items.length - this.head;
    }

    push(item) {
        this.items.push(item);
    }

    shift() {
        const item = this.items[this.head];
        this.items[this.head++] = undefined;

        if (this.head === this.items.length) {
            this.items.length = 0;
            this.head = 0;
        } else if (this.head >= 256 && this.head * 2 >= this.items.length) {
            this.items.copyWithin(0, this.head);
            this.items.length -= this.head;
            this.head = 0;
        }

        return item;
    }

    remove(id) {
        for (let i = this.head; i < this.items.length; i++) {
            const item = this.items[i];
            if ((item.jobId ?? item.invocationId) === id) {
                if (i === this.head) return this.shift();

                this.items.splice(i, 1);
                return item;
            }
        }

        return null;
    }

    *[Symbol.iterator]() {
        for (let i = this.head; i < this.items.length; i++) {
            yield this.items[i];
        }
    }
}

function coordinatorSnapshot(backend, pools) {
    const snapshot = {
        backend,
        poolCount: pools.length,
        totalWorkers: 0,
        busyWorkers: 0,
        queuedCount: 0,
        runningCount: 0,
        completedCount: 0,
        cancelledCount: 0,
        faultedCount: 0,
        pools
    };

    for (const pool of pools) {
        snapshot.totalWorkers += pool.workerCount;
        snapshot.busyWorkers += pool.busyWorkerCount;
        snapshot.queuedCount += pool.queuedCount;
        snapshot.runningCount += pool.runningCount;
        snapshot.completedCount += pool.completedCount;
        snapshot.cancelledCount += pool.cancelledCount;
        snapshot.faultedCount += pool.faultedCount;
    }

    return JSON.stringify(snapshot);
}

const webWorkersInterop = {
    dotNetReference: null,
    pools: new Map(),
    dotNetPools: new Map(),

    initialize(dotNetReference) {
        this.dotNetReference = dotNetReference;
    },

    createPool(optionsJson) {
        const options = parseJson(optionsJson);

        if (options?.backend === "DotNet" || options?.backend === 1) {
            return this.createDotNetPool(options);
        }

        const poolName = normalizePoolName(options?.name);

        if (!options?.scriptPath) {
            throw new Error("Worker script path is required.");
        }

        const workerCount = Math.max(1, options.workerCount ?? 1);

        if (this.pools.has(poolName)) {
            this.destroyPool(poolName);
        }

        const pool = {
            name: poolName,
            scriptPath: options.scriptPath,
            workerType: normalizeWorkerType(options.workerType),
            restartFaultedWorkers: options.restartFaultedWorkers !== false,
            queue: new WorkQueue(),
            runningJobs: new Map(),
            workers: [],
            stats: {
                completedJobs: 0,
                cancelledJobs: 0,
                faultedJobs: 0
            }
        };

        this.pools.set(pool.name, pool);

        for (let i = 0; i < workerCount; i++) {
            pool.workers.push(this.createJsWorkerSlot(pool, i));
        }

        this.drainJsPool(pool);
    },

    poolExists(poolName, backend = "JavaScript") {
        if (backend === "DotNet" || backend === 1) {
            return this.dotNetPoolExists(poolName);
        }

        return this.pools.has(poolName);
    },

    runJob(requestJson) {
        const request = parseJson(requestJson);
        const pool = this.getRequiredJsPool(request?.poolName);
        const jobId = request?.jobId ?? request?.requestId;

        if (!jobId) {
            throw new Error("Job id is required.");
        }

        if (!request?.workloadName) {
            throw new Error("Workload name is required.");
        }

        const job = {
            jobId,
            poolName: pool.name,
            workloadName: request.workloadName,
            payload: request.payload ?? null,
            timeoutMs: request.timeoutMs ?? null,
            enqueuedAtUtc: nowIso()
        };

        pool.queue.push(job);
        this.drainJsPool(pool);
    },

    runRequest(requestJson) {
        const request = parseJson(requestJson);

        if (request?.backend === "DotNet" || request?.backend === 1) {
            return this.runDotNetJob(request);
        }

        return this.runJob(request);
    },

    cancelJob(poolName, jobId) {
        const pool = this.getRequiredJsPool(poolName);

        const job = pool.queue.remove(jobId);

        if (job) {
            this.emitJsEvent({
                eventType: "cancelled",
                poolName: pool.name,
                requestId: job.jobId,
                jobId: job.jobId,
                workloadName: job.workloadName,
                durationMs: 0,
                errorMessage: "Cancelled before dispatch.",
                timestampUtc: nowIso()
            });
            return;
        }

        const running = pool.runningJobs.get(jobId);

        if (running) {
            running.job.cancellationRequested = true;
            running.slot.worker.postMessage({
                type: "cancel",
                jobId
            });
        }
    },

    cancelRequest(poolName, requestId, backend = "JavaScript") {
        if (backend === "DotNet" || backend === 1) {
            return this.cancelDotNetJob(poolName, requestId);
        }

        return this.cancelJob(poolName, requestId);
    },

    destroyPool(poolName, backend = "JavaScript") {
        if (backend === "DotNet" || backend === 1) {
            return this.destroyDotNetPool(poolName);
        }

        const pool = this.pools.get(poolName);

        if (!pool) {
            return;
        }

        for (const job of pool.queue) {
            this.emitJsEvent({
                eventType: "cancelled",
                poolName: pool.name,
                requestId: job.jobId,
                jobId: job.jobId,
                workloadName: job.workloadName,
                durationMs: 0,
                errorMessage: "Cancelled when the pool was disposed.",
                timestampUtc: nowIso()
            });
        }

        pool.queue = new WorkQueue();

        for (const running of pool.runningJobs.values()) {
            this.emitJsEvent({
                eventType: "cancelled",
                poolName: pool.name,
                requestId: running.job.jobId,
                jobId: running.job.jobId,
                workloadName: running.job.workloadName,
                workerId: running.slot.workerId,
                durationMs: performance.now() - running.startedAt,
                errorMessage: "Cancelled when the pool was disposed.",
                timestampUtc: nowIso()
            });

            if (running.timeoutHandle) {
                clearTimeout(running.timeoutHandle);
            }

            running.slot.worker.terminate();
        }

        pool.runningJobs.clear();

        for (const slot of pool.workers) {
            try {
                slot.worker.terminate();
            } catch {
            }
        }

        this.pools.delete(poolName);
    },

    getPoolSnapshot(poolName, backend = "JavaScript") {
        if (backend === "DotNet" || backend === 1) {
            return this.getDotNetPoolSnapshot(poolName);
        }

        const pool = this.pools.get(poolName);
        return pool ? JSON.stringify(this.buildJsPoolSnapshot(pool)) : null;
    },

    getPoolSnapshots(backend = "JavaScript") {
        if (backend === "DotNet" || backend === 1) {
            return this.getDotNetPoolSnapshots();
        }

        return JSON.stringify(Array.from(this.pools.values(), pool => this.buildJsPoolSnapshot(pool)));
    },

    getCoordinatorSnapshot(backend = "JavaScript") {
        if (backend === "DotNet" || backend === 1) {
            return this.getDotNetCoordinatorSnapshot();
        }

        const pools = Array.from(this.pools.values(), pool => this.buildJsPoolSnapshot(pool));

        return coordinatorSnapshot("JavaScript", pools);
    },

    async createDotNetPool(optionsJson) {
        const options = parseJson(optionsJson);
        const poolName = normalizePoolName(options?.name);
        const scriptPath = typeof options?.scriptPath === "string" && options.scriptPath.trim().length > 0
            ? options.scriptPath
            : DEFAULT_DOTNET_WORKER_SCRIPT_PATH;
        const workerUrl = resolveBrowserUrl(scriptPath);

        const workerCount = Math.max(1, options.workerCount ?? 1);

        if (this.dotNetPools.has(poolName)) {
            this.destroyDotNetPool(poolName);
        }

        const pool = {
            name: poolName,
            scriptPath,
            workerUrl,
            workerType: normalizeWorkerType(options.workerType),
            runtimeScriptUrl: resolveBrowserUrl(options?.runtimeScriptPath ?? DEFAULT_RUNTIME_SCRIPT_PATH),
            bootConfigUrl: resolveBrowserUrl(options?.bootConfigPath ?? DEFAULT_BOOT_CONFIG_PATH),
            restartFaultedWorkers: options.restartFaultedWorkers !== false,
            queue: new WorkQueue(),
            runningInvocations: new Map(),
            workers: [],
            stats: {
                completedInvocations: 0,
                cancelledInvocations: 0,
                faultedInvocations: 0
            }
        };

        this.dotNetPools.set(pool.name, pool);

        for (let i = 0; i < workerCount; i++) {
            pool.workers.push(this.createDotNetWorkerSlot(pool, i));
        }

        try {
            await Promise.all(pool.workers.map(slot => slot.readyPromise));
        } catch (error) {
            this.destroyDotNetPool(pool.name);
            throw error;
        }
    },

    dotNetPoolExists(poolName) {
        return this.dotNetPools.has(poolName);
    },

    runDotNetJob(requestJson) {
        const request = parseJson(requestJson);
        const pool = this.getRequiredDotNetPool(request?.poolName);
        const requestId = request?.requestId ?? request?.invocationId;

        if (!requestId) {
            throw new Error("Request id is required.");
        }

        if (!request?.methodName) {
            throw new Error("Method name is required.");
        }

        const invocation = {
            invocationId: requestId,
            poolName: pool.name,
            methodName: request.methodName,
            arguments: Array.isArray(request.arguments) ? request.arguments : [],
            timeoutMs: request.timeoutMs ?? null,
            enqueuedAtUtc: nowIso()
        };

        pool.queue.push(invocation);
        this.drainDotNetPool(pool);
    },

    cancelDotNetJob(poolName, invocationId) {
        const pool = this.getRequiredDotNetPool(poolName);

        const invocation = pool.queue.remove(invocationId);

        if (invocation) {
            pool.stats.cancelledInvocations++;
            this.emitDotNetEvent({
                eventType: "cancelled",
                poolName: pool.name,
                requestId: invocation.invocationId,
                invocationId: invocation.invocationId,
                methodName: invocation.methodName,
                durationMs: 0,
                errorMessage: "Cancelled before dispatch.",
                timestampUtc: nowIso()
            });
            return;
        }

        const running = pool.runningInvocations.get(invocationId);

        if (!running) {
            return;
        }

        pool.runningInvocations.delete(invocationId);

        if (running.timeoutHandle) {
            clearTimeout(running.timeoutHandle);
        }

        const slot = running.slot;
        slot.isBusy = false;
        slot.activeInvocationId = null;
        slot.activeMethodName = null;
        slot.activeInvocationState = null;
        slot.lastCompletedAtUtc = nowIso();
        slot.lastDurationMs = performance.now() - running.startedAt;

        pool.stats.cancelledInvocations++;

        this.emitDotNetEvent({
            eventType: "cancelled",
            poolName: pool.name,
            requestId: running.invocation.invocationId,
            invocationId: running.invocation.invocationId,
            methodName: running.invocation.methodName,
            workerId: slot.workerId,
            durationMs: slot.lastDurationMs ?? 0,
            errorMessage: "Cancelled while running by terminating the worker.",
            timestampUtc: slot.lastCompletedAtUtc
        });

        this.replaceDotNetWorkerSlot(pool, slot);
        this.drainDotNetPool(pool);
    },

    destroyDotNetPool(poolName) {
        const pool = this.dotNetPools.get(poolName);

        if (!pool) {
            return;
        }

        for (const invocation of pool.queue) {
            pool.stats.cancelledInvocations++;
            this.emitDotNetEvent({
                eventType: "cancelled",
                poolName: pool.name,
                requestId: invocation.invocationId,
                invocationId: invocation.invocationId,
                methodName: invocation.methodName,
                durationMs: 0,
                errorMessage: "Cancelled when the pool was disposed.",
                timestampUtc: nowIso()
            });
        }

        pool.queue = new WorkQueue();

        for (const running of pool.runningInvocations.values()) {
            pool.stats.cancelledInvocations++;
            this.emitDotNetEvent({
                eventType: "cancelled",
                poolName: pool.name,
                requestId: running.invocation.invocationId,
                invocationId: running.invocation.invocationId,
                methodName: running.invocation.methodName,
                workerId: running.slot.workerId,
                durationMs: performance.now() - running.startedAt,
                errorMessage: "Cancelled when the pool was disposed.",
                timestampUtc: nowIso()
            });

            if (running.timeoutHandle) {
                clearTimeout(running.timeoutHandle);
            }
        }

        pool.runningInvocations.clear();

        for (const slot of pool.workers) {
            try {
                slot.worker.terminate();
            } catch {
            }
        }

        this.dotNetPools.delete(poolName);
    },

    getDotNetPoolSnapshot(poolName) {
        const pool = this.dotNetPools.get(poolName);
        return pool ? JSON.stringify(this.buildDotNetPoolSnapshot(pool)) : null;
    },

    getDotNetPoolSnapshots() {
        return JSON.stringify(Array.from(this.dotNetPools.values(), pool => this.buildDotNetPoolSnapshot(pool)));
    },

    getDotNetCoordinatorSnapshot() {
        const pools = Array.from(this.dotNetPools.values(), pool => this.buildDotNetPoolSnapshot(pool));

        return coordinatorSnapshot("DotNet", pools);
    },

    dispose() {
        for (const poolName of Array.from(this.pools.keys())) {
            this.destroyPool(poolName);
        }

        for (const poolName of Array.from(this.dotNetPools.keys())) {
            this.destroyDotNetPool(poolName);
        }

        this.dotNetReference = null;
    },

    getRequiredJsPool(poolName) {
        const normalizedPoolName = normalizePoolName(poolName);
        const pool = this.pools.get(normalizedPoolName);

        if (!pool) {
            throw new Error(`Worker pool '${normalizedPoolName}' does not exist.`);
        }

        return pool;
    },

    getRequiredDotNetPool(poolName) {
        const normalizedPoolName = normalizePoolName(poolName);
        const pool = this.dotNetPools.get(normalizedPoolName);

        if (!pool) {
            throw new Error(`.NET worker pool '${normalizedPoolName}' does not exist.`);
        }

        return pool;
    },

    createJsWorkerSlot(pool, index) {
        const worker = new Worker(resolveBrowserUrl(pool.scriptPath), {
            name: `${pool.name}-worker-${index + 1}`,
            type: pool.workerType
        });

        const slot = {
            workerId: `${pool.name}-worker-${index + 1}`,
            worker,
            isBusy: false,
            activeJobId: null,
            activeWorkloadName: null,
            activeJobState: null,
            startedAtUtc: null,
            lastCompletedAtUtc: null,
            lastDurationMs: null
        };

        worker.onmessage = event => {
            this.handleJsWorkerMessage(pool, slot, event.data);
        };

        worker.onerror = error => {
            this.handleJsWorkerError(pool, slot, error);
        };

        return slot;
    },

    handleJsWorkerMessage(pool, slot, message) {
        if (!message?.type) {
            return;
        }

        if (message.type === "ready") {
            this.drainJsPool(pool);
            return;
        }

        const running = message.jobId ? pool.runningJobs.get(message.jobId) : null;

        if (!running) {
            return;
        }

        switch (message.type) {
            case "progress":
                this.emitJsEvent({
                    eventType: "progress",
                    poolName: pool.name,
                    requestId: running.job.jobId,
                    jobId: running.job.jobId,
                    workloadName: running.job.workloadName,
                    workerId: slot.workerId,
                    percent: message.percent ?? 0,
                    completedUnits: message.completedUnits ?? 0,
                    totalUnits: message.totalUnits ?? 0,
                    stage: message.stage ?? null,
                    message: message.message ?? null,
                    timestampUtc: nowIso()
                });
                break;
            case "completed":
                this.completeRunningJsJob(pool, slot, running, {
                    eventType: "completed",
                    result: message.result ?? null,
                    errorMessage: null
                });
                break;
            case "cancelled":
                this.completeRunningJsJob(pool, slot, running, {
                    eventType: "cancelled",
                    result: null,
                    errorMessage: message.errorMessage ?? "Cancelled."
                });
                break;
            case "faulted":
                this.completeRunningJsJob(pool, slot, running, {
                    eventType: "faulted",
                    result: null,
                    errorMessage: message.errorMessage ?? "Worker execution failed."
                });
                break;
        }
    },

    handleJsWorkerError(pool, slot, error) {
        const activeJobId = slot.activeJobId;
        const running = activeJobId ? pool.runningJobs.get(activeJobId) : null;

        if (running) {
            this.completeRunningJsJob(pool, slot, running, {
                eventType: "faulted",
                result: null,
                errorMessage: error?.message ?? "Worker crashed unexpectedly."
            });
            return;
        }

        this.retireJsWorkerSlot(pool, slot, error?.message ?? "Worker crashed unexpectedly.");
        this.drainJsPool(pool);
    },

    completeRunningJsJob(pool, slot, running, completion) {
        pool.runningJobs.delete(running.job.jobId);

        if (running.timeoutHandle) {
            clearTimeout(running.timeoutHandle);
        }

        slot.isBusy = false;
        slot.activeJobId = null;
        slot.activeWorkloadName = null;
        slot.activeJobState = null;
        slot.lastCompletedAtUtc = nowIso();
        slot.lastDurationMs = performance.now() - running.startedAt;

        if (completion.eventType === "completed") {
            pool.stats.completedJobs++;
        } else if (completion.eventType === "cancelled") {
            pool.stats.cancelledJobs++;
        } else if (completion.eventType === "faulted") {
            pool.stats.faultedJobs++;
        }

        this.emitJsEvent({
            eventType: completion.eventType,
            poolName: pool.name,
            requestId: running.job.jobId,
            jobId: running.job.jobId,
            workloadName: running.job.workloadName,
            workerId: slot.workerId,
            durationMs: slot.lastDurationMs ?? 0,
            result: completion.result,
            errorMessage: completion.errorMessage,
            timestampUtc: slot.lastCompletedAtUtc
        });

        if (completion.eventType === "faulted") {
            this.retireJsWorkerSlot(pool, slot, completion.errorMessage ?? "Worker execution failed.");
        }

        this.drainJsPool(pool);
    },

    retireJsWorkerSlot(pool, slot, errorMessage) {
        const slotIndex = pool.workers.indexOf(slot);

        if (slotIndex < 0) {
            return;
        }

        try {
            slot.worker.terminate();
        } catch {
        }

        if (pool.restartFaultedWorkers) {
            pool.workers.splice(slotIndex, 1, this.createJsWorkerSlot(pool, slotIndex));
            return;
        }

        pool.workers.splice(slotIndex, 1);

        if (pool.workers.length > 0) {
            return;
        }

        for (const job of pool.queue) {
            pool.stats.faultedJobs++;
            this.emitJsEvent({
                eventType: "faulted",
                poolName: pool.name,
                requestId: job.jobId,
                jobId: job.jobId,
                workloadName: job.workloadName,
                durationMs: 0,
                errorMessage: `No workers remain in pool '${pool.name}': ${errorMessage}`,
                timestampUtc: nowIso()
            });
        }

        pool.queue = new WorkQueue();
    },

    drainJsPool(pool) {
        for (const slot of pool.workers) {
            if (pool.queue.length === 0) break;
            if (slot.isBusy) {
                continue;
            }

            const job = pool.queue.shift();
            const startedAt = performance.now();

            slot.isBusy = true;
            slot.activeJobId = job.jobId;
            slot.activeWorkloadName = job.workloadName;
            slot.activeJobState = "Running";
            slot.startedAtUtc = nowIso();

            const running = {
                job,
                slot,
                startedAt,
                timeoutHandle: null
            };

            if (job.timeoutMs && job.timeoutMs > 0) {
                running.timeoutHandle = setTimeout(() => {
                    const active = pool.runningJobs.get(job.jobId);

                    if (!active) {
                        return;
                    }

                    this.completeRunningJsJob(pool, slot, active, {
                        eventType: "faulted",
                        result: null,
                        errorMessage: `Timed out after ${job.timeoutMs} ms.`
                    });
                }, job.timeoutMs);
            }

            pool.runningJobs.set(job.jobId, running);

            slot.worker.postMessage({
                type: "run",
                jobId: job.jobId,
                workloadName: job.workloadName,
                payload: job.payload
            });
        }
    },

    buildJsPoolSnapshot(pool) {
        return {
            backend: "JavaScript",
            name: pool.name,
            scriptPath: pool.scriptPath,
            workerType: pool.workerType === "module" ? "Module" : "Classic",
            workerCount: pool.workers.length,
            busyWorkerCount: pool.workers.reduce((count, worker) => count + (worker.isBusy ? 1 : 0), 0),
            queuedCount: pool.queue.length,
            runningCount: pool.runningJobs.size,
            completedCount: pool.stats.completedJobs,
            cancelledCount: pool.stats.cancelledJobs,
            faultedCount: pool.stats.faultedJobs,
            restartFaultedWorkers: pool.restartFaultedWorkers,
            workers: pool.workers.map(worker => ({
                backend: "JavaScript",
                workerId: worker.workerId,
                isBusy: worker.isBusy,
                isReady: true,
                activeRequestId: worker.activeJobId,
                activeName: worker.activeWorkloadName,
                activeState: worker.activeJobState,
                startedAtUtc: worker.startedAtUtc,
                lastCompletedAtUtc: worker.lastCompletedAtUtc,
                lastDurationMs: worker.lastDurationMs
            }))
        };
    },

    createDotNetWorkerSlot(pool, index) {
        const worker = new Worker(pool.workerUrl, {
            name: `${pool.name}-dotnet-worker-${index + 1}`,
            type: pool.workerType
        });

        let readyResolve;
        let readyReject;

        const readyPromise = new Promise((resolve, reject) => {
            readyResolve = resolve;
            readyReject = reject;
        });

        const slot = {
            workerId: `${pool.name}-dotnet-worker-${index + 1}`,
            worker,
            isBusy: false,
            isReady: false,
            activeInvocationId: null,
            activeMethodName: null,
            activeInvocationState: null,
            startedAtUtc: null,
            lastCompletedAtUtc: null,
            lastDurationMs: null,
            readyPromise,
            readyResolve,
            readyReject
        };

        worker.onmessage = event => {
            this.handleDotNetWorkerMessage(pool, slot, event.data);
        };

        worker.onerror = error => {
            this.handleDotNetWorkerError(pool, slot, error);
        };

        worker.postMessage({
            type: "initialize",
            runtimeScriptUrl: pool.runtimeScriptUrl,
            bootConfigUrl: pool.bootConfigUrl
        });

        return slot;
    },

    handleDotNetWorkerMessage(pool, slot, message) {
        if (!message?.type) {
            return;
        }

        if (message.type === "ready") {
            slot.isReady = true;
            slot.readyResolve();
            this.drainDotNetPool(pool);
            return;
        }

        if (message.type === "initialization-faulted") {
            slot.readyReject(new Error(message.errorMessage ?? "Worker runtime failed to initialize."));
            return;
        }

        const running = message.invocationId ? pool.runningInvocations.get(message.invocationId) : null;

        if (!running) {
            return;
        }

        switch (message.type) {
            case "completed":
                this.completeRunningDotNetInvocation(pool, slot, running, {
                    eventType: "completed",
                    result: message.result ?? null,
                    errorMessage: null
                });
                break;
            case "faulted":
                this.completeRunningDotNetInvocation(pool, slot, running, {
                    eventType: "faulted",
                    result: null,
                    errorMessage: message.errorMessage ?? "Worker execution failed."
                });
                break;
        }
    },

    handleDotNetWorkerError(pool, slot, error) {
        if (!slot.isReady) {
            slot.readyReject(new Error(error?.message ?? "Worker runtime failed to initialize."));
            return;
        }

        const activeInvocationId = slot.activeInvocationId;
        const running = activeInvocationId ? pool.runningInvocations.get(activeInvocationId) : null;

        if (running) {
            this.completeRunningDotNetInvocation(pool, slot, running, {
                eventType: "faulted",
                result: null,
                errorMessage: error?.message ?? "Worker crashed unexpectedly."
            });
        }
    },

    completeRunningDotNetInvocation(pool, slot, running, completion) {
        pool.runningInvocations.delete(running.invocation.invocationId);

        if (running.timeoutHandle) {
            clearTimeout(running.timeoutHandle);
        }

        slot.isBusy = false;
        slot.activeInvocationId = null;
        slot.activeMethodName = null;
        slot.activeInvocationState = null;
        slot.lastCompletedAtUtc = nowIso();
        slot.lastDurationMs = performance.now() - running.startedAt;

        if (completion.eventType === "completed") {
            pool.stats.completedInvocations++;
        } else if (completion.eventType === "faulted") {
            pool.stats.faultedInvocations++;
        }

        this.emitDotNetEvent({
            eventType: completion.eventType,
            poolName: pool.name,
            requestId: running.invocation.invocationId,
            invocationId: running.invocation.invocationId,
            methodName: running.invocation.methodName,
            workerId: slot.workerId,
            durationMs: slot.lastDurationMs ?? 0,
            result: completion.result,
            errorMessage: completion.errorMessage,
            timestampUtc: slot.lastCompletedAtUtc
        });

        if (completion.eventType === "faulted" && pool.restartFaultedWorkers) {
            this.replaceDotNetWorkerSlot(pool, slot);
        }

        this.drainDotNetPool(pool);
    },

    replaceDotNetWorkerSlot(pool, slot) {
        const slotIndex = pool.workers.indexOf(slot);

        try {
            slot.worker.terminate();
        } catch {
        }

        const replacement = this.createDotNetWorkerSlot(pool, slotIndex);
        pool.workers.splice(slotIndex, 1, replacement);

        replacement.readyPromise
            .then(() => this.drainDotNetPool(pool))
            .catch(error => this.removeFailedDotNetReplacement(pool, replacement, error));
    },

    removeFailedDotNetReplacement(pool, slot, error) {
        const slotIndex = pool.workers.indexOf(slot);

        if (slotIndex < 0) {
            return;
        }

        try {
            slot.worker.terminate();
        } catch {
        }

        pool.workers.splice(slotIndex, 1);

        if (pool.workers.some(worker => worker.isReady)) {
            this.drainDotNetPool(pool);
            return;
        }

        const errorMessage = error instanceof Error ? error.message : "Replacement .NET worker failed to initialize.";

        for (const invocation of pool.queue) {
            pool.stats.faultedInvocations++;
            this.emitDotNetEvent({
                eventType: "faulted",
                poolName: pool.name,
                requestId: invocation.invocationId,
                invocationId: invocation.invocationId,
                methodName: invocation.methodName,
                durationMs: 0,
                errorMessage,
                timestampUtc: nowIso()
            });
        }

        pool.queue = new WorkQueue();
    },

    drainDotNetPool(pool) {
        for (const slot of pool.workers) {
            if (pool.queue.length === 0) break;
            if (!slot.isReady || slot.isBusy) {
                continue;
            }

            const invocation = pool.queue.shift();
            const startedAt = performance.now();

            slot.isBusy = true;
            slot.activeInvocationId = invocation.invocationId;
            slot.activeMethodName = invocation.methodName;
            slot.activeInvocationState = "Running";
            slot.startedAtUtc = nowIso();

            const running = {
                invocation,
                slot,
                startedAt,
                timeoutHandle: null
            };

            if (invocation.timeoutMs && invocation.timeoutMs > 0) {
                running.timeoutHandle = setTimeout(() => {
                    this.cancelDotNetJob(pool.name, invocation.invocationId);
                }, invocation.timeoutMs);
            }

            pool.runningInvocations.set(invocation.invocationId, running);

            slot.worker.postMessage({
                type: "invoke",
                invocationId: invocation.invocationId,
                methodName: invocation.methodName,
                arguments: invocation.arguments
            });
        }
    },

    buildDotNetPoolSnapshot(pool) {
        return {
            backend: "DotNet",
            name: pool.name,
            scriptPath: pool.scriptPath,
            workerType: pool.workerType === "module" ? "Module" : "Classic",
            runtimeScriptPath: pool.runtimeScriptUrl,
            bootConfigPath: pool.bootConfigUrl,
            workerCount: pool.workers.length,
            busyWorkerCount: pool.workers.reduce((count, worker) => count + (worker.isBusy ? 1 : 0), 0),
            queuedCount: pool.queue.length,
            runningCount: pool.runningInvocations.size,
            completedCount: pool.stats.completedInvocations,
            cancelledCount: pool.stats.cancelledInvocations,
            faultedCount: pool.stats.faultedInvocations,
            restartFaultedWorkers: pool.restartFaultedWorkers,
            workers: pool.workers.map(worker => ({
                backend: "DotNet",
                workerId: worker.workerId,
                isBusy: worker.isBusy,
                isReady: worker.isReady,
                activeRequestId: worker.activeInvocationId,
                activeName: worker.activeMethodName,
                activeState: worker.activeInvocationState,
                startedAtUtc: worker.startedAtUtc,
                lastCompletedAtUtc: worker.lastCompletedAtUtc,
                lastDurationMs: worker.lastDurationMs
            }))
        };
    },

    emitJsEvent(event) {
        if (!this.dotNetReference) {
            return;
        }

        event.backend = "JavaScript";
        this.dotNetReference.invokeMethodAsync("HandleCoordinatorEvent", JSON.stringify(event)).catch(() => { });
    },

    emitDotNetEvent(event) {
        if (!this.dotNetReference) {
            return;
        }

        event.backend = "DotNet";
        this.dotNetReference.invokeMethodAsync("HandleDotNetCoordinatorEvent", JSON.stringify(event)).catch(() => { });
    }
};

export function initialize(dotNetReference) {
    webWorkersInterop.initialize(dotNetReference);
}

export function createPool(optionsJson) {
    return webWorkersInterop.createPool(optionsJson);
}

export function poolExists(poolName, backend) {
    return webWorkersInterop.poolExists(poolName, backend);
}

export function runRequest(requestJson) {
    return webWorkersInterop.runRequest(requestJson);
}

export function cancelRequest(poolName, requestId, backend) {
    return webWorkersInterop.cancelRequest(poolName, requestId, backend);
}

export function destroyPool(poolName, backend) {
    return webWorkersInterop.destroyPool(poolName, backend);
}

export function getPoolSnapshot(poolName, backend) {
    return webWorkersInterop.getPoolSnapshot(poolName, backend);
}

export function getPoolSnapshots(backend) {
    return webWorkersInterop.getPoolSnapshots(backend);
}

export function getCoordinatorSnapshot(backend) {
    return webWorkersInterop.getCoordinatorSnapshot(backend);
}

export function dispose() {
    webWorkersInterop.dispose();
}

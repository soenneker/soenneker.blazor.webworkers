using System.Text.Json.Serialization;
using System.Text.Json.Serialization.Metadata;
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.JSInterop;
using Soenneker.Blazor.Utils.Ids;
using Soenneker.Blazor.Utils.ModuleImport.Abstract;
using Soenneker.Blazor.WebWorkers.Abstract;
using Soenneker.Blazor.WebWorkers.Constants;
using Soenneker.Blazor.WebWorkers.Dtos;
using Soenneker.Blazor.WebWorkers.Dtos.Abstract;
using Soenneker.Blazor.WebWorkers.Enums;
using Soenneker.Blazor.WebWorkers.Options;
using Soenneker.Extensions.CancellationTokens;
using Soenneker.Utils.CancellationScopes;
using Soenneker.Utils.Json;

namespace Soenneker.Blazor.WebWorkers;

public sealed class WebWorkersInterop : IWebWorkersInterop
{
    private readonly JsonSerializerContext _jsonContext;

    private JsonTypeInfo<TJson> GetJsonTypeInfo<TJson>() =>
        (JsonTypeInfo<TJson>)(_jsonContext.GetTypeInfo(typeof(TJson)) ?? throw new System.NotSupportedException($"No generated JSON metadata for {typeof(TJson)}."));

    private const string _modulePath = WebWorkerAssetPaths.InteropScript;

    private readonly IModuleImportUtil _moduleImportUtil;
    private readonly CancellationScope _cancellationScope = new();
    private readonly ConcurrentDictionary<string, IPendingJob> _pendingJobs = new(concurrencyLevel: 4, capacity: 17);
    private readonly ConcurrentDictionary<string, IDotNetPendingInvocation> _pendingInvocations = new(concurrencyLevel: 4, capacity: 17);

    private DotNetObjectReference<WebWorkersInterop>? _dotNetReference;
    private bool _disposed;
    private bool _initialized;

    public WebWorkersInterop(JsonSerializerContext jsonContext, IModuleImportUtil moduleImportUtil)
    {
        _jsonContext = jsonContext ?? throw new System.ArgumentNullException(nameof(jsonContext));
        _moduleImportUtil = moduleImportUtil;
    }

    private static string BackendName(WebWorkerBackend backend) => backend switch
    {
        WebWorkerBackend.JavaScript => nameof(WebWorkerBackend.JavaScript),
        WebWorkerBackend.DotNet => nameof(WebWorkerBackend.DotNet),
        _ => backend.ToString()
    };

    private DotNetObjectReference<WebWorkersInterop> GetOrCreateDotNetReference()
    {
        _dotNetReference ??= DotNetObjectReference.Create(this);
        return _dotNetReference;
    }

    private async ValueTask EnsureInitialized(CancellationToken cancellationToken)
    {
        ThrowIfDisposed();

        CancellationToken linked = _cancellationScope.CancellationToken.Link(cancellationToken, out CancellationTokenSource? source);

        using (source)
        {
            IJSObjectReference module = await _moduleImportUtil.GetContentModuleReference(_modulePath, linked);

            if (!_initialized)
            {
                await module.InvokeVoidAsync("initialize", linked, GetOrCreateDotNetReference());
                _initialized = true;
            }
        }
    }

    public ValueTask Initialize(CancellationToken cancellationToken = default)
    {
        return EnsureInitialized(cancellationToken);
    }

    public async ValueTask CreatePool(WebWorkerPoolOptions options, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(options);

        if (options.Backend == WebWorkerBackend.JavaScript && string.IsNullOrWhiteSpace(options.ScriptPath))
            throw new ArgumentException("Worker script path cannot be null or whitespace.", nameof(options));

        if (options.WorkerCount <= 0)
            throw new ArgumentOutOfRangeException(nameof(options), "Worker count must be greater than zero.");

        options.Name = options.Backend == WebWorkerBackend.DotNet ? NormalizeDotNetPoolName(options.Name) : NormalizePoolName(options.Name);

        CancellationToken linked = _cancellationScope.CancellationToken.Link(cancellationToken, out CancellationTokenSource? source);

        using (source)
        {
            await EnsureInitialized(linked);
            IJSObjectReference module = await _moduleImportUtil.GetContentModuleReference(_modulePath, linked);
            await module.InvokeVoidAsync("createPool", linked, JsonUtil.Serialize(options, LibraryJsonContext.Get<WebWorkerPoolOptions>()));
        }
    }

    public async ValueTask<bool> PoolExists(string poolName, WebWorkerBackend backend = WebWorkerBackend.JavaScript,
        CancellationToken cancellationToken = default)
    {
        if (string.IsNullOrWhiteSpace(poolName))
            throw new ArgumentException("Pool name cannot be null or whitespace.", nameof(poolName));

        CancellationToken linked = _cancellationScope.CancellationToken.Link(cancellationToken, out CancellationTokenSource? source);

        using (source)
        {
            await EnsureInitialized(linked);
            IJSObjectReference module = await _moduleImportUtil.GetContentModuleReference(_modulePath, linked);
            return await module.InvokeAsync<bool>("poolExists", linked, poolName, BackendName(backend));
        }
    }

    public ValueTask<WebWorkerResult<TResult>> Run<TResult>(string poolName, string workloadName, object? payload = null,
        Func<WebWorkerJobProgress, ValueTask>? progressCallback = null, CancellationToken cancellationToken = default)
    {
        return Run<TResult>(new WebWorkerRequest
        {
            PoolName = poolName,
            WorkloadName = workloadName,
            Payload = payload
        }, progressCallback, cancellationToken);
    }

    public ValueTask<WebWorkerResult<TResult>> Run<TResult>(string workloadName, object? payload = null,
        Func<WebWorkerJobProgress, ValueTask>? progressCallback = null, CancellationToken cancellationToken = default)
    {
        return Run<TResult>(new WebWorkerRequest
        {
            WorkloadName = workloadName,
            Payload = payload
        }, progressCallback, cancellationToken);
    }

    public async ValueTask<WebWorkerResult<TResult>> Run<TResult>(WebWorkerRequest request, Func<WebWorkerJobProgress, ValueTask>? progressCallback = null,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(request);

        cancellationToken.ThrowIfCancellationRequested();
        bool isDotNet = request.Backend == WebWorkerBackend.DotNet;

        if (isDotNet)
        {
            if (string.IsNullOrWhiteSpace(request.MethodName))
                throw new ArgumentException("Method name cannot be null or whitespace.", nameof(request));

            bool useDefaultPool = string.IsNullOrWhiteSpace(request.PoolName);
            request.PoolName = NormalizeDotNetPoolName(request.PoolName);
            request.RequestId ??= BlazorIdGenerator.New("ww-req");
            request.Arguments ??= [];

            if (useDefaultPool)
                await EnsureDotNetPoolExistsForRun(request.PoolName, cancellationToken);

            CancellationToken linkedDotNet = _cancellationScope.CancellationToken.Link(cancellationToken, out CancellationTokenSource? dotNetSource);
            var pendingInvocation = new DotNetPendingInvocation<TResult>(request.RequestId, GetJsonTypeInfo<TResult>());

            if (!_pendingInvocations.TryAdd(request.RequestId, pendingInvocation))
                throw new InvalidOperationException($"A request with id '{request.RequestId}' is already pending.");

            using CancellationTokenRegistration dotNetRegistration = cancellationToken.CanBeCanceled
                ? cancellationToken.Register(static state =>
                {
                    var registrationState = (DotNetCancellationRegistrationState)state!;
                    _ = registrationState.Interop.TryCancelDotNetFromTokenAsync(registrationState.PoolName, registrationState.InvocationId);
                }, new DotNetCancellationRegistrationState(this, request.PoolName, request.RequestId))
                : default;

            try
            {
                using (dotNetSource)
                {
                    await EnsureInitialized(linkedDotNet);
                    IJSObjectReference module = await _moduleImportUtil.GetContentModuleReference(_modulePath, linkedDotNet);
                    await module.InvokeVoidAsync("runRequest", linkedDotNet, JsonUtil.Serialize(request, GetJsonTypeInfo<WebWorkerRequest>()));
                    return await pendingInvocation.Task.WaitAsync(linkedDotNet);
                }
            }
            catch
            {
                _pendingInvocations.TryRemove(request.RequestId, out _);
                throw;
            }
        }

        if (string.IsNullOrWhiteSpace(request.WorkloadName))
            throw new ArgumentException("Workload name cannot be null or whitespace.", nameof(request));

        bool useDefaultJsPool = string.IsNullOrWhiteSpace(request.PoolName);
        request.PoolName = NormalizePoolName(request.PoolName);
        request.RequestId ??= BlazorIdGenerator.New("ww-req");

        if (useDefaultJsPool)
            await EnsurePoolExistsForRun(request.PoolName, cancellationToken);

        CancellationToken linked = _cancellationScope.CancellationToken.Link(cancellationToken, out CancellationTokenSource? source);
        var pendingJob = new PendingJob<TResult>(request.RequestId, progressCallback, GetJsonTypeInfo<TResult>());

        if (!_pendingJobs.TryAdd(request.RequestId, pendingJob))
            throw new InvalidOperationException($"A request with id '{request.RequestId}' is already pending.");

        using CancellationTokenRegistration registration = cancellationToken.CanBeCanceled
            ? cancellationToken.Register(static state =>
            {
                var registrationState = (CancellationRegistrationState)state!;
                _ = registrationState.Interop.TryCancelFromTokenAsync(registrationState.PoolName, registrationState.JobId);
            }, new CancellationRegistrationState(this, request.PoolName, request.RequestId))
            : default;

        try
        {
            using (source)
            {
                await EnsureInitialized(linked);
                IJSObjectReference module = await _moduleImportUtil.GetContentModuleReference(_modulePath, linked);
                await module.InvokeVoidAsync("runRequest", linked, JsonUtil.Serialize(request, GetJsonTypeInfo<WebWorkerRequest>()));
                return await pendingJob.Task.WaitAsync(linked);
            }
        }
        catch
        {
            _pendingJobs.TryRemove(request.RequestId, out _);
            throw;
        }
    }

    public async ValueTask CancelRequest(string poolName, string requestId, WebWorkerBackend backend = WebWorkerBackend.JavaScript,
        CancellationToken cancellationToken = default)
    {
        if (string.IsNullOrWhiteSpace(poolName))
            throw new ArgumentException("Pool name cannot be null or whitespace.", nameof(poolName));

        if (string.IsNullOrWhiteSpace(requestId))
            throw new ArgumentException("Request id cannot be null or whitespace.", nameof(requestId));

        CancellationToken linked = _cancellationScope.CancellationToken.Link(cancellationToken, out CancellationTokenSource? source);

        using (source)
        {
            await EnsureInitialized(linked);
            IJSObjectReference module = await _moduleImportUtil.GetContentModuleReference(_modulePath, linked);
            await module.InvokeVoidAsync("cancelRequest", linked, poolName, requestId, BackendName(backend));
        }
    }

    public async ValueTask DestroyPool(string poolName, WebWorkerBackend backend = WebWorkerBackend.JavaScript, CancellationToken cancellationToken = default)
    {
        if (string.IsNullOrWhiteSpace(poolName))
            throw new ArgumentException("Pool name cannot be null or whitespace.", nameof(poolName));

        CancellationToken linked = _cancellationScope.CancellationToken.Link(cancellationToken, out CancellationTokenSource? source);

        using (source)
        {
            await EnsureInitialized(linked);
            IJSObjectReference module = await _moduleImportUtil.GetContentModuleReference(_modulePath, linked);
            await module.InvokeVoidAsync("destroyPool", linked, poolName, BackendName(backend));
        }
    }

    public async ValueTask<WebWorkerPoolSnapshot?> GetPoolSnapshot(string poolName, WebWorkerBackend backend = WebWorkerBackend.JavaScript,
        CancellationToken cancellationToken = default)
    {
        if (string.IsNullOrWhiteSpace(poolName))
            throw new ArgumentException("Pool name cannot be null or whitespace.", nameof(poolName));

        CancellationToken linked = _cancellationScope.CancellationToken.Link(cancellationToken, out CancellationTokenSource? source);

        using (source)
        {
            await EnsureInitialized(linked);
            IJSObjectReference module = await _moduleImportUtil.GetContentModuleReference(_modulePath, linked);
            string? json = await module.InvokeAsync<string?>("getPoolSnapshot", linked, poolName, BackendName(backend));

            return string.IsNullOrWhiteSpace(json) || string.Equals(json, "null", StringComparison.OrdinalIgnoreCase)
                ? null
                : JsonUtil.Deserialize<WebWorkerPoolSnapshot>(json, LibraryJsonContext.Get<WebWorkerPoolSnapshot>());
        }
    }

    public async ValueTask<IReadOnlyList<WebWorkerPoolSnapshot>> GetPoolSnapshots(WebWorkerBackend backend = WebWorkerBackend.JavaScript,
        CancellationToken cancellationToken = default)
    {
        CancellationToken linked = _cancellationScope.CancellationToken.Link(cancellationToken, out CancellationTokenSource? source);

        using (source)
        {
            await EnsureInitialized(linked);
            IJSObjectReference module = await _moduleImportUtil.GetContentModuleReference(_modulePath, linked);
            string json = await module.InvokeAsync<string>("getPoolSnapshots", linked, BackendName(backend));

            return JsonUtil.Deserialize<List<WebWorkerPoolSnapshot>>(json, LibraryJsonContext.Get<List<WebWorkerPoolSnapshot>>()) ?? [];
        }
    }

    public async ValueTask<WebWorkerCoordinatorSnapshot> GetCoordinatorSnapshot(WebWorkerBackend backend = WebWorkerBackend.JavaScript,
        CancellationToken cancellationToken = default)
    {
        CancellationToken linked = _cancellationScope.CancellationToken.Link(cancellationToken, out CancellationTokenSource? source);

        using (source)
        {
            await EnsureInitialized(linked);
            IJSObjectReference module = await _moduleImportUtil.GetContentModuleReference(_modulePath, linked);
            string json = await module.InvokeAsync<string>("getCoordinatorSnapshot", linked, BackendName(backend));

            return JsonUtil.Deserialize<WebWorkerCoordinatorSnapshot>(json, LibraryJsonContext.Get<WebWorkerCoordinatorSnapshot>()) ?? new WebWorkerCoordinatorSnapshot();
        }
    }

    /// <summary>
    /// Handles the coordinator event callback.
    /// </summary>
    /// <param name="eventJson">Event JSON for the handle coordinator event operation.</param>
    /// <returns>A task that completes when the handle coordinator event operation is complete.</returns>
    [JSInvokable]
    public async Task HandleCoordinatorEvent(string eventJson)
    {
        if (string.IsNullOrWhiteSpace(eventJson))
            return;

        var coordinatorEvent = JsonUtil.Deserialize<CoordinatorEvent>(eventJson, LibraryJsonContext.Get<CoordinatorEvent>());

        if (coordinatorEvent == null || string.IsNullOrWhiteSpace(coordinatorEvent.RequestId))
            return;

        if (!_pendingJobs.TryGetValue(coordinatorEvent.RequestId, out IPendingJob? pendingJob))
            return;

        switch (coordinatorEvent.EventType)
        {
            case "progress":
                await pendingJob.ReportProgressAsync(coordinatorEvent.ToProgress());
                break;
            case "completed":
                pendingJob.SetCompleted(coordinatorEvent);
                _pendingJobs.TryRemove(coordinatorEvent.RequestId, out _);
                break;
            case "cancelled":
                pendingJob.SetCancelled(coordinatorEvent);
                _pendingJobs.TryRemove(coordinatorEvent.RequestId, out _);
                break;
            case "faulted":
                pendingJob.SetFaulted(coordinatorEvent);
                _pendingJobs.TryRemove(coordinatorEvent.RequestId, out _);
                break;
        }
    }

    /// <summary>
    /// Handles the dot net coordinator event callback.
    /// </summary>
    /// <param name="eventJson">Event JSON for the handle dot net coordinator event operation.</param>
    /// <returns>A task that completes when the handle dot net coordinator event operation is complete.</returns>
    [JSInvokable]
    public async Task HandleDotNetCoordinatorEvent(string eventJson)
    {
        if (string.IsNullOrWhiteSpace(eventJson))
            return;

        var coordinatorEvent = JsonUtil.Deserialize<CoordinatorEvent>(eventJson, LibraryJsonContext.Get<CoordinatorEvent>());

        if (coordinatorEvent == null || string.IsNullOrWhiteSpace(coordinatorEvent.RequestId))
            return;

        if (!_pendingInvocations.TryGetValue(coordinatorEvent.RequestId, out IDotNetPendingInvocation? pendingInvocation))
            return;

        switch (coordinatorEvent.EventType)
        {
            case "completed":
                await pendingInvocation.SetCompletedAsync(coordinatorEvent);
                _pendingInvocations.TryRemove(coordinatorEvent.RequestId, out _);
                break;
            case "cancelled":
                pendingInvocation.SetCancelled(coordinatorEvent);
                _pendingInvocations.TryRemove(coordinatorEvent.RequestId, out _);
                break;
            case "faulted":
                pendingInvocation.SetFaulted(coordinatorEvent);
                _pendingInvocations.TryRemove(coordinatorEvent.RequestId, out _);
                break;
        }
    }

    /// <summary>
    /// Asynchronously releases resources used by the current instance.
    /// </summary>
    /// <returns>A task that represents the asynchronous operation.</returns>
    public async ValueTask DisposeAsync()
    {
        if (_disposed)
            return;

        _disposed = true;
        _cancellationScope.Cancel();

        foreach (KeyValuePair<string, IPendingJob> pair in _pendingJobs)
        {
            pair.Value.SetDisposed();
        }

        foreach (KeyValuePair<string, IDotNetPendingInvocation> pair in _pendingInvocations)
        {
            pair.Value.SetDisposed();
        }

        _pendingJobs.Clear();
        _pendingInvocations.Clear();

        if (_initialized)
        {
            try
            {
                IJSObjectReference module = await _moduleImportUtil.GetContentModuleReference(_modulePath, CancellationToken.None);
                await module.InvokeVoidAsync("dispose", CancellationToken.None);
            }
            catch
            {
                // Best-effort cleanup when the JS runtime may already be torn down.
            }
        }

        _dotNetReference?.Dispose();
        _dotNetReference = null;

        await _moduleImportUtil.DisposeContentModule(_modulePath);
        await _cancellationScope.DisposeAsync();
    }

    internal async Task TryCancelFromTokenAsync(string poolName, string jobId)
    {
        try
        {
            await CancelRequest(poolName, jobId);
        }
        catch
        {
        }
    }

    internal async Task TryCancelDotNetFromTokenAsync(string poolName, string invocationId)
    {
        try
        {
            await CancelRequest(poolName, invocationId, WebWorkerBackend.DotNet);
        }
        catch
        {
        }
    }

    private void ThrowIfDisposed()
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
    }

    private static string NormalizePoolName(string? poolName)
    {
        return string.IsNullOrWhiteSpace(poolName) ? WebWorkersDefaults.DefaultPoolName : poolName;
    }

    private static string NormalizeDotNetPoolName(string? poolName)
    {
        return string.IsNullOrWhiteSpace(poolName) ? DotNetWebWorkersDefaults.DefaultPoolName : poolName;
    }

    private async ValueTask EnsurePoolExistsForRun(string poolName, CancellationToken linkedCancellationToken)
    {
        if (await PoolExists(poolName, cancellationToken: linkedCancellationToken))
            return;

        throw new InvalidOperationException($"Worker pool '{poolName}' does not exist. Create the pool first and supply a worker ScriptPath.");
    }

    private async ValueTask EnsureDotNetPoolExistsForRun(string poolName, CancellationToken linkedCancellationToken)
    {
        if (await PoolExists(poolName, WebWorkerBackend.DotNet, linkedCancellationToken))
            return;

        await CreatePool(new WebWorkerPoolOptions
        {
            Backend = WebWorkerBackend.DotNet,
            Name = poolName
        }, linkedCancellationToken);
    }
}

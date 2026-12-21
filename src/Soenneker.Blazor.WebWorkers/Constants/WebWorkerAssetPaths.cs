using System;
using Soenneker.Extensions.String;

namespace Soenneker.Blazor.WebWorkers.Constants;

/// <summary>
/// Well-known static web asset paths used by the package.
/// </summary>
public static class WebWorkerAssetPaths
{
    /// <summary>
    /// Root static web asset path for this package (no leading slash; for conventional worker URL helpers).
    /// </summary>
    public const string PackageRoot = "_content/Soenneker.Blazor.WebWorkers";

    /// <summary>
    /// Absolute static web asset path to the package JavaScript interop module for <c>IModuleImportUtil.GetContentModuleReference()</c>.
    /// </summary>
    public const string InteropScript = "_content/Soenneker.Blazor.WebWorkers/js/webworkersinterop.min.js";

    /// <summary>
    /// Path to the package-owned generic .NET worker bootstrap script.
    /// </summary>
    public const string DotNetWorkerScript = $"{PackageRoot}/js/workers/dotnetwebworker.min.js";

    /// <summary>
    /// Builds a static web asset path for another Razor class library package.
    /// </summary>
    /// <param name="packageId">Identifier of the package to target.</param>
    /// <param name="relativeAssetPath">Path of the relative asset to use.</param>
    /// <returns>The text produced by from Package.</returns>
    public static string FromPackage(string packageId, string relativeAssetPath)
    {
        if (packageId.IsNullOrWhiteSpace())
            throw new ArgumentException("Package id cannot be null or whitespace.", nameof(packageId));

        if (relativeAssetPath.IsNullOrWhiteSpace())
            throw new ArgumentException("Relative asset path cannot be null or whitespace.", nameof(relativeAssetPath));

        return BuildPath(packageId, relativeAssetPath, "/");
    }

    /// <summary>
    /// Builds a conventional worker asset path under <c>js/workers</c> for another package.
    /// </summary>
    /// <param name="packageId">Identifier of the package to target.</param>
    /// <param name="workerFileName">Name of the worker file to target.</param>
    /// <returns>The text produced by worker From Package.</returns>
    public static string WorkerFromPackage(string packageId, string workerFileName)
    {
        if (workerFileName.IsNullOrWhiteSpace())
            throw new ArgumentException("Worker file name cannot be null or whitespace.", nameof(workerFileName));

        if (packageId.IsNullOrWhiteSpace())
            throw new ArgumentException("Package id cannot be null or whitespace.", nameof(packageId));

        return BuildPath(packageId, workerFileName, "/js/workers/");
    }

    private static string BuildPath(string packageId, string path, string prefix)
    {
        ReadOnlySpan<char> normalized = path.AsSpan().Trim().TrimStart("/\\");
        if (!normalized.Contains('\\'))
            return string.Concat("_content/", packageId, prefix, normalized);

        return string.Create("_content/".Length + packageId.Length + prefix.Length + normalized.Length,
            (packageId, prefix, path), static (destination, state) =>
            {
                const string root = "_content/";
                root.AsSpan().CopyTo(destination);
                destination = destination[root.Length..];
                state.packageId.AsSpan().CopyTo(destination);
                destination = destination[state.packageId.Length..];
                state.prefix.AsSpan().CopyTo(destination);
                state.path.AsSpan().Trim().TrimStart("/\\").Replace(destination[state.prefix.Length..], '\\', '/');
            });
    }
}

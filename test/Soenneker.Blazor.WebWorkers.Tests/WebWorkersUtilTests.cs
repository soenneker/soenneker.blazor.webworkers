using Soenneker.Blazor.WebWorkers.Abstract;
using Soenneker.Tests.HostedUnit;
using Soenneker.Blazor.WebWorkers.Constants;
using System.Threading.Tasks;

namespace Soenneker.Blazor.WebWorkers.Tests;

[ClassDataSource<Host>(Shared = SharedType.PerTestSession)]
public sealed class WebWorkersUtilTests : HostedUnitTest
{
    private readonly IWebWorkersUtil _blazorlibrary;

    public WebWorkersUtilTests(Host host) : base(host)
    {
        _blazorlibrary = Resolve<IWebWorkersUtil>(true);
    }

    [Test]
    public async Task Asset_paths_normalize_whitespace_and_mixed_separators()
    {
        const string file = @"  \/sub\worker.js  ";
        await Assert.That(WebWorkerAssetPaths.FromPackage("Example", file)).IsEqualTo("_content/Example/sub/worker.js");
        await Assert.That(WebWorkerAssetPaths.WorkerFromPackage("Example", file)).IsEqualTo("_content/Example/js/workers/sub/worker.js");
        await Assert.That(WebWorkerAssetPaths.WorkerFromPackage("Example", "worker.js")).IsEqualTo("_content/Example/js/workers/worker.js");
    }
}

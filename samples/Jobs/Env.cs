namespace Jobs;

/// <summary>The environment of the Jobs Worker: a KV namespace, an R2 bucket and the producer of the <c>jobs</c> queue.</summary>
[WorkerEnv]
public partial class Env
{
    /// <summary>Small values: job results, the last cron run.</summary>
    [KvNamespace("cache")]
    public partial KvNamespace Cache { get; }

    /// <summary>Uploaded files.</summary>
    [R2Bucket("uploads")]
    public partial R2Bucket Uploads { get; }

    /// <summary>The <c>jobs</c> queue (this Worker also consumes it).</summary>
    [QueueProducer("jobs")]
    public partial QueueProducer<Job> Jobs { get; }

    /// <summary>The <c>mails</c> queue (consumed one message at a time).</summary>
    [QueueProducer("mails")]
    public partial QueueProducer<Mail> Mails { get; }
}

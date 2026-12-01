# KubeAI — Project and Scientific Poster Companion

**Adaptive Routing and Replica Management for Efficient LLM Inference**

Authors: Y. Najmi, S. Baba, N. Elmarzouqy, A. Ezzhar  
Project snapshot: 30 November 2026

This document explains the research vision, current implementation, experimental methodology, preliminary results and next steps. It supports the poster and oral presentation; installation commands remain in the [main README](README.md).

## Recommended printed poster

**KubeAI — Telemetry-Aware Routing for LLM Inference**

*When does adding an inference replica help?*

1. **Opening.** Explain that inference demand changes and that the service must respond on time with limited GPU resources.
2. **Architecture.** Draw requests entering the KubeAI router and going to one of two vLLM Pods. Show both Pods on the same physical GPU. Label the return arrows with vLLM queue and KV-cache telemetry.
3. **Main figure.** Plot the share of on-time requests against offered requests/s. Show the three configurations, the 95% target line and individual repeats. Identify the model, RTX 4070 Laptop GPU, Minikube and service deadlines in the caption. Give the two-Pod result at 140 requests/s as the main callout.
4. **Conclusion and next work.** State what the shared-GPU comparison measured. Mark the comparison of the three cluster routing policies under steady and burst traffic as the next experiment. Present the 15 November routing figures as exploratory if they are included.
5. **QR.** Publish a public companion page with the architecture, results, demo video and repository link. The intended URL is `https://kubeai.salmanebaba.page`, using Cloudflare Pages and a custom subdomain. Deployment and a 4G/5G phone test come before generating the printed QR. Demonstrate the live benchmark dashboard on the stand laptop. [Cloudflare Pages domain setup](https://developers.cloudflare.com/pages/configuration/custom-domains/) · [Live demo](docs/DEMO.md#real-gpu-demonstration-on-minikube)

**Suggested main callout**

> At 140 requests/s, one replica with a 0.80 VRAM budget delivered 99.6% of requests on time. Two replicas with 0.40 each on the same GPU delivered 79.4%.

Both configurations had zero drops and zero failures at that load. Their mean per-run end-to-end P95 values were **0.68 s** and **1.41 s** respectively. [Capacity protocol and all repeats](docs/PROGRESS.md#shared-gpu-capacity-results)

## 1. Introduction and motivation

Serving a large language model requires balancing variable user demand against limited GPU resources. Requests differ in input length, output budget and execution time. A deployment must handle these differences while keeping response times acceptable and using resources efficiently.

Adding model replicas or GPUs does not automatically improve throughput. Poor traffic distribution, shared-resource contention, insufficient demand and communication overhead can limit the benefit. Conversely, keeping too many replicas active can consume resources without delivering useful additional work.

KubeAI studies how to serve changing inference demand within latency and reliability targets while using GPU resources efficiently. vLLM executes the language model. KubeAI selects a serving endpoint for each request and records evidence to support future decisions about adding, removing and placing replicas.

## 2. Research question and objectives

**Research question:** Can telemetry-informed routing and replica management improve delivered performance and energy efficiency while respecting latency, reliability and GPU-capacity constraints?

The objectives are to:

- Compare Round robin, Capacity and the proposed KubeAI routing policy under controlled workloads.
- Measure latency, throughput, failures, GPU utilization, VRAM usage and GPU energy per unit of delivered work.
- Identify the operating frontier: how much demand a configuration can serve before response times, queues or failures become unacceptable.
- Start with a small serving configuration and determine when a second replica helps on a shared GPU.
- Evaluate when placing a second replica on an independent GPU improves service enough to justify the additional energy or cost.
- Build reproducible experiments that explain where a policy helps and where it does not.

The desired long-term outcome is to meet an agreed service target with the GPU capacity required by the workload. The current prototype implements routing and measurement. The lab uses a manual replica count, and automatic capacity decisions remain a research goal.

## 3. Main concepts

| Concept | Meaning in this project |
| --- | --- |
| Model | The language model being served, currently `Qwen/Qwen3-0.6B` in the hardware campaign |
| Replica | A separate model-serving instance with its own endpoint and runtime state |
| GPU | The physical device executing inference; multiple replicas can share it |
| Routing | Selecting an existing eligible replica for a request |
| Placement | Selecting a compatible location for a requested allocation |
| Replica management | Deciding when to add, remove or maintain serving instances; planned |
| Benchmark | A controlled workload with saved settings, requests and measurements |

Two replicas on one GPU share device compute and VRAM. A vLLM `gpu_memory_utilization` value of `0.40` configures the per-instance VRAM budget. Board watts and joules are measured separately to evaluate energy use.

## 4. Current architecture

```mermaid
flowchart LR
    H[Host benchmark and saved results] -->|Port-forward| R
    subgraph K[Minikube]
        R[KubeAI router] --> A[vLLM Pod A]
        R --> B[vLLM Pod B]
        A -.->|Queue and KV cache| R
        B -.->|Queue and KV cache| R
    end
    A --> G[One physical NVIDIA GPU]
    B --> G
    G -.->|Utilization, VRAM and board power| H
```

The router exposes an OpenAI-compatible inference interface and forwards JSON or streaming responses. Before selection, it checks endpoint health, model compatibility and the requested output budget. The serving backend remains responsible for full prompt/context validation.

The cluster dashboard shows ready Pods discovered through EndpointSlices. The host dashboard runs benchmark jobs, forwards traffic to the cluster and saves results alongside physical GPU samples. The CLI can send traffic straight to the forwarded cluster router to record the Pod selected for each request. [Minikube architecture and setup](deploy/kubernetes/GUIDE.md)

The current router polls vLLM directly for routing signals. Prometheus is optional observation infrastructure, not a required intermediary in the decision path. Physical-memory routing signals require a separately configured exporter.

### Target architecture: future replica management

```mermaid
flowchart LR
    T[Fresh telemetry and workload measurements] --> M[Replica manager — planned]
    Q[Latency, reliability and capacity objectives] --> M
    M --> X[Maintain / add / remove recommendation]
    X --> L[Placement and capacity checks]
    L -. Future validated actuation .-> F[vLLM fleet on GPU nodes]
    F --> T
```

The planned manager should consider sustained demand, available capacity, startup time and service targets. A representative test starts with one replica on GPU A, adds a replica on GPU B when demand warrants it, and measures the transition until the new replica is ready. It can then evaluate when to remove the second replica as demand falls. A stabilization interval would help avoid repeated changes during short bursts.

## 5. Routing algorithms

All three policies use the same eligibility checks and local reservation mechanism. Failed endpoints temporarily enter cooldown, and stale observations are not treated as fresh measurements.

### Round robin

Rotate across eligible replicas. This is a simple baseline that does not adapt selection to observed queue or cache pressure.

### Capacity

Select the replica minimizing:

```text
(local inflight requests + 1) / configured capacity
```

Configured capacity is a relative serving estimate, not a GPU percentage. This policy responds to local outstanding work but does not use KubeAI's additional telemetry terms.

### KubeAI

Select the replica with the lowest weighted score:

```text
load = max(local inflight, observed waiting + running) / configured capacity
service = configured prefill_seconds + requested max_tokens × token_seconds

score = queue_weight × load × service
      + service_weight × service
      + kv_weight × KV-cache pressure
      + memory_weight × physical-memory pressure
```

The maximum avoids adding local and observed counts that may describe overlapping work. Ties rotate so equal estimates do not starve a replica.

The service coefficients and weights are manually configured research parameters. They are not learned automatically. Physical-memory pressure participates only with a fresh, correctly mapped exporter; that mapping is empty in the current shared-GPU setup.

**GPU utilization, power and energy are currently evaluation measurements, not inputs to the routing score.** Better observed energy efficiency therefore does not establish that the policy explicitly optimizes energy.

Implementation: [kubeai/policy.py](kubeai/policy.py).

## 6. Experimental methodology

The experimental approach combines CPU emulators for functional verification with real vLLM workloads for hardware observations.

1. Keep endpoints, model settings, input pool and benchmark controls fixed within a comparison.
2. Run each routing policy separately with the same controls.
3. Repeat measurements and rotate policy order to reduce systematic order effects.
4. Save exact inputs, request outcomes, configuration snapshots and raw telemetry.
5. Compare performance and energy alongside failures, drops and output truncation.

Two workload modes answer different questions:

- **Closed-loop workers:** each worker sends another request after its previous request finishes. This measures throughput at a selected concurrency; faster policies can complete more requests.
- **Fixed-arrival traces:** requests have predefined arrival times. This supports comparisons under the same external demand, including queue growth and overload behavior.

The 15 November routing campaign used closed-loop workloads. The completed 29–30 November replica experiment used fixed-arrival traces to hold offered traffic constant. The next in-cluster routing campaign also uses fixed arrivals.

| Comparison | Question | Status |
| --- | --- | --- |
| `1 × 0.40` versus `2 × 0.40` on one GPU | Does adding an instance help at the same per-instance setting? | Measured |
| `1 × 0.80` versus `2 × 0.40` on one GPU | How do the two configurations behave at the same nominal total VRAM budget? | Measured |
| Three routing policies with two fixed replicas | Do queue and KV-cache signals improve service over Round Robin and Capacity? | Next |
| One active physical GPU versus two | When does a second physical GPU improve service? | Deferred |

### Recorded hardware protocol

| Parameter | Campaign configuration |
| --- | --- |
| Model | `Qwen/Qwen3-0.6B` |
| Physical hardware | One NVIDIA GeForce RTX 4070 Laptop GPU, 8,188 MiB VRAM |
| Serving | Two local vLLM replicas sharing the GPU |
| Working-session serving settings | 2,048-token context; `0.40` VRAM budget per replica |
| Workers | 6 concurrent closed-loop workers |
| Duration | 30-second request-issuance target; final request drain included in measurement |
| Input pool | Same saved varied inputs, seed 42 |
| Requested output budgets | 8, 16, 32 or 64 tokens |
| Warm-up | 2 requests per requested model through the router; excluded from measurement |
| Responses | Streaming enabled |
| Repetitions | 3 runs per policy; 9 runs total |
| GPU measurements | Local utilization, VRAM and board-power samples |
| Provenance limitation | Model revision and serving-image digest unrecorded in all nine manifests |

Policy order was Round robin → Capacity → KubeAI, then Capacity → KubeAI → Round robin, then KubeAI → Round robin → Capacity.

The missing deployment provenance makes this an **exploratory comparison**. Later setup pins cannot retrospectively fill those missing records.

## 7. Measurements and energy calculation

| Metric | Interpretation |
| --- | --- |
| Completed requests/s | Delivered protocol completions divided by measured duration, including drain |
| Goodput | Successful requests that meet the chosen per-request latency targets divided by measured duration. Fixed-arrival sweeps record it in `summary.json`. |
| P50 / P95 latency | Median / 95th percentile of completed-request latency |
| TTFT P95 | 95th percentile of time until the first generated streaming content |
| Failures and drops | Request failures and requests rejected by client dispatch limits |
| Token-limited responses | Completed responses that reached their output-token limit |
| GPU utilization / VRAM | Observed physical-device activity and memory usage |
| Mean GPU power | Estimated average board power over the covered measurement window |
| J/completed request | Estimated gross GPU energy divided by completed requests |
| J/1000 output tokens | Estimated gross GPU energy normalized by recorded output tokens |

Energy is estimated by trapezoidal integration of timestamped board-power samples. Boundary samples cover the measurement window; the calculation does not extrapolate beyond samples. Missing readings or excessive gaps break integration coverage. Full-window normalization requires complete coverage and valid denominators.

Physical GPUs are counted once per UUID even when multiple replicas share them. These are gross GPU-board estimates: they include idle and unrelated GPU activity, exclude CPU/RAM energy and do not assign energy to individual replicas. Complete integration coverage does not imply continuous exact metering.

Dashboard bars show means of per-run values; dots show individual runs. A mean P95 is not a percentile calculated by pooling all requests. Missing values remain unavailable rather than becoming zero.

## 8. Preliminary results

### Shared-GPU capacity in Minikube

The capacity campaign ran **60 instrumented trials** across four jobs using Qwen3-0.6B and the same physical RTX 4070 Laptop GPU. It kept the KubeAI policy fixed, replayed the same trace per offered rate and measured deadlines of **300 ms for the first token** and **1,000 ms for the full response**. At 140 requests/s, `1 × 0.40` passed **5/6** trials, `1 × 0.80` passed **3/3**, and `2 × 0.40` passed **0/3**. A trial passed when at least 95% of requests were on time and at most 1% failed or dropped. These measurements describe the tested workload and GPU. [Full table and evidence](docs/PROGRESS.md#shared-gpu-capacity-results)

### Exploratory routing outside Minikube

The following values are means across three runs per policy from the exploratory 15 November shared-GPU routing campaign outside Minikube.

| Policy | Throughput (req/s) | P95 latency (ms) | TTFT P95 (ms) | Mean GPU power (W) | Energy/request (J) | J/1000 output tokens |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Round robin | 18.23 | 814.3 | 42.5 | 71.25 | 3.91 | 158.76 |
| Capacity | 18.26 | 813.6 | 37.7 | 71.18 | 3.90 | 158.29 |
| KubeAI | 24.76 | 738.2 | 40.6 | 72.87 | 2.95 | 120.51 |

Relative to Round robin, using the underlying unrounded means, KubeAI showed:

- **35.8% higher throughput**, approximately **+36%** on the poster.
- **24.6% lower GPU energy per completed request**, approximately **−25%** on the poster.
- **9.3% lower mean per-run P95 latency**.

Capacity had the lowest mean TTFT P95 in this campaign. KubeAI did not improve every measured metric.

Across the nine runs, **5,589 of 5,589 recorded requests completed**, with **zero request failures and zero client drops**. However, **4,960 responses reached their output-token limit**. Protocol completion is not evidence of adequate answer quality.

Mean total energy per run was approximately **2,176 J** for Round robin, **2,167 J** for Capacity and **2,209 J** for KubeAI. KubeAI used about **1.5% more total energy than Round robin**, while delivering more completed requests. The efficiency improvement concerns energy per unit of work; it does not mean lower absolute GPU power or total energy.

### Wording for an optional exploratory routing callout

> In exploratory tests, KubeAI achieved approximately 36% higher throughput and 25% lower GPU energy per completed request than Round robin.

Suggested figure caption:

> Qwen3-0.6B · 1 GPU · 2 replicas · 6 workers · 30 s · 3 runs per policy. Exploratory results; model revision and image digest unrecorded.

For this optional callout, show throughput with energy per completed request. Label the units, repetition count and Round Robin baseline. These figures apply to the exploratory configuration above.

### Evidence and reproducibility

The [progress report](docs/PROGRESS.md#evidence-locations) links all nine raw summaries and records the source/input hashes. Each run directory contains the manifest, exact inputs, request CSV and raw telemetry. The dashboard comparison group begins `6d82d7fc`.

Three earlier Minikube `1 × 0.75` closed-loop runs completed 2,165 requests with zero errors or drops. Those runs establish a single-replica baseline for the earlier host-relay measurement path. [Earlier baseline](docs/PROGRESS.md#single-replica-baseline)

Raw results are local and ignored by version control by default. Share complete run directories with the report when reproducible evidence is needed; a fresh checkout may not include them.

## 9. Interpretation and limitations

The campaign shows that routing choice was associated with different delivered performance and energy efficiency in this local configuration. It does not isolate which KubeAI score term caused the difference.

The main limits are:

- One model, one physical GPU, one input seed/pool and one concurrency profile.
- Only three repeats per policy; observed variation is not a statistical confidence interval.
- Missing model revision/image digest and no independent attestation of serving flags.
- Shared GPU compute, batching, cache behavior, temperatures and clocks can affect measurements.
- Router warm-up does not guarantee equal warm-up of each physical replica.
- High output truncation and no semantic answer-quality evaluation.
- The fixed-arrival capacity experiment covers one shared GPU. Independent-GPU scaling and cloud cost remain unmeasured.
- No automatic replica lifecycle, production service target or overall algorithm ranking score.

## 10. What has been implemented

| Component | Current capability |
| --- | --- |
| Router | OpenAI-compatible JSON/streaming proxy, three policies, eligibility checks and local reservations |
| Telemetry | vLLM queue/running/KV observations; optional physical-memory exporter; local GPU sampling |
| Benchmark engine | Closed-loop workers, saved arrival traces, warm-up, per-request outcomes and manifests |
| Endpoint administration | Configure local/cloud serving URLs, probe model availability and persist valid settings |
| Dashboard | Saved comparisons, individual-run inspection, capacity curves and manual one- or two-Pod controls |
| Energy analysis | Coverage-aware integration, per-device accounting and normalized metrics |
| Placement | First-fit/best-fit recommendations and optional Kubernetes Pod generation |
| Deployment support | Local Python, Docker/Compose and live Minikube with EndpointSlice discovery and two vLLM Pods on a shared GPU |

Placement recommendations are advisory. The existing code verification checkpoint is 128 unit/integration tests plus JavaScript syntax validation using CPU emulators and mocked NVIDIA readings. The live Minikube GPU rollout provides deployment evidence on one physical RTX 4070.

## 11. Next steps and expected deliverables

| Priority | Next step | Expected evidence or deliverable |
| --- | --- | --- |
| 1 | Compare the three cluster routing policies with the fleet fixed | Repeated runs across 60, 80, 100 and 120 requests/s, pinned provenance and per-Pod request data |
| 2 | Replay burst traffic with each policy | Goodput, latency, drops and energy under the same arrival trace |
| 3 | Finish the printed poster and public companion page | Capacity figure and architecture artwork, with a tested HTTPS QR destination |
| Later | Scale across two physical GPUs and validate placement recommendations | Service outcomes, readiness delay and board energy when adding an independent replica |

Success means a reproducible evaluation and defensible decisions about performance, energy and resource allocation. It does not require every workload to favor KubeAI.

## 12. Documentation and technical map

| Resource | Purpose |
| --- | --- |
| [README.md](README.md) | Single setup and usage entry point: CPU emulators, real vLLM, dashboard, CLI and checks |
| [docs/PROGRESS.md](docs/PROGRESS.md) | Completed milestones, detailed protocol, results, raw evidence and remaining work |
| [docs/DEMO.md](docs/DEMO.md) | Demonstration workflow |
| [deploy/kubernetes/GUIDE.md](deploy/kubernetes/GUIDE.md) | Kubernetes discovery and deployment instructions |
| [docs/TECHNICAL_REPORT.md](docs/TECHNICAL_REPORT.md) | Historical emulator report; separate from the hardware campaign |
| [kubeai/policy.py](kubeai/policy.py) | Routing decisions and reservations |
| [kubeai/experiments.py](kubeai/experiments.py) | Dashboard benchmark-job execution |
| [kubeai/energy.py](kubeai/energy.py) | GPU energy integration |
| [kubeai/results.py](kubeai/results.py) | Saved-run catalog and comparison grouping |
| [kubeai/placement.py](kubeai/placement.py) | Placement recommendations |
| [config/vllm-shared.json](config/vllm-shared.json) | Current shared-GPU router configuration |

The main implementation uses Python 3.11+ with standard-library runtime dependencies. The dashboard uses HTML, CSS and JavaScript. vLLM serves the model; NVIDIA tooling supplies local GPU samples. Prometheus can collect exposed metrics. Grafana is not part of the current dashboard implementation.

## 13. Conclusion

KubeAI routes real vLLM inference in Kubernetes and measures latency, request outcomes and GPU energy. In the fixed-arrival experiment, two vLLM Pods sharing one physical GPU had a lower on-time share than either single-Pod configuration at every tested rate.

The next stage measures the routing contribution with both Pods and the offered traffic held fixed. Those results will show whether any of the three policies delivers more requests on time for the workloads in this lab.

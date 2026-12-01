# Run KubeAI and vLLM on Minikube

This lab runs KubeAI, vLLM and Prometheus in Minikube. Two vLLM Pods serve `Qwen/Qwen3-0.6B` on one NVIDIA RTX 4070 Laptop GPU. NVIDIA time-slicing exposes two schedulable slots. The two Pods share the physical device and its VRAM. Each vLLM instance targets a `0.40` GPU memory budget. [NVIDIA device plugin time-slicing](https://github.com/NVIDIA/k8s-device-plugin/blob/v0.20.0/README.md#with-cuda-time-slicing)

```text
Host benchmark dashboard :18081
  → benchmark target via port-forward :18080 → KubeAI router Pod → chosen vLLM Pod → physical GPU
  → nvidia-smi on the host samples utilization, VRAM and board power
```

The cluster router discovers the ready addresses behind `kubeai-backends` using EndpointSlices, then probes `/v1/models` and `/metrics` on each individual Pod. The host router has one configured destination, the forwarded cluster router. The live cluster view on port `18080` lists the vLLM Pods. The benchmark view on port `18081` runs jobs and displays the saved host results. [Experiment evidence](../../docs/PROGRESS.md#live-minikube-gpu-checkpoint)

## First setup

Run the commands from the project root on a Linux host with Docker, Minikube, Python 3.11+, an NVIDIA driver and a working [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html). Use a GPU with enough free VRAM for both instances and allow disk space for the vLLM image, model and cache. On this lab machine, the unpacked image occupied about 32 GB in Docker. Check `nvidia-smi` for existing workloads, including any standalone Compose vLLM instance, before starting the GPU Pods.

### 1. Start the GPU-enabled profile

```bash
nvidia-smi
minikube start -p kubeai-lab --driver=docker --container-runtime=docker --gpus=all

labctl() { minikube -p kubeai-lab kubectl -- "$@"; }
labctl get nodes
labctl get node kubeai-lab -o jsonpath='{.status.allocatable.nvidia\.com/gpu}{"\n"}'
```

A fresh cluster with one GPU should show a `Ready` node and `1` GPU before sharing. If the GPU field is empty, check the Docker runtime and the NVIDIA device plugin before deploying vLLM. Use `-p kubeai-lab` to select this profile. [Minikube GPU setup](https://minikube.sigs.k8s.io/docs/tutorials/nvidia/)

### 2. Load the router and pinned serving image

```bash
VLLM_IMAGE='vllm/vllm-openai@sha256:c1c9f6fd5c109ba7f0546a59f5b2f15fb87f64c77782e90a27b648b42a8e67c3'
MODEL_REVISION='c1899de289a04d12100db370d81485cdf75e47ca'

docker build -t kubeai:local .
docker image inspect "$VLLM_IMAGE" >/dev/null 2>&1 || docker pull "$VLLM_IMAGE"
docker tag "$VLLM_IMAGE" vllm-local:pinned-c1c9f6fd
minikube -p kubeai-lab image load --daemon kubeai:local
minikube -p kubeai-lab image load --daemon vllm-local:pinned-c1c9f6fd
minikube -p kubeai-lab image ls | grep -E 'kubeai:local|vllm-local:pinned-c1c9f6fd'
```

The vLLM manifest uses the loaded tag with `imagePullPolicy: Never`. The pinned Qwen revision comes from Hugging Face on first start. The `kubeai-model-cache` PVC stores it across Pod restarts and `minikube stop`. Model download and CUDA initialization can take several minutes on an empty cache. [Minikube image loading](https://minikube.sigs.k8s.io/docs/commands/image/#minikube-image-load) · [Serving manifest](replicas.yaml)

### 3. Configure two shared GPU slots

Apply this configuration when the allocatable GPU count is `1`. The plugin configuration is a cluster object scoped to `kubeai-lab`. On an existing deployment, release the previous GPU allocation before changing the plugin. For a fresh cluster, proceed directly to the ConfigMap block.

```bash
labctl() { minikube -p kubeai-lab kubectl -- "$@"; }
labctl -n kubeai scale deployment/kubeai-emulator --replicas=0
labctl -n kubeai wait --for=delete pod -l app=kubeai-backend --timeout=90s
```

```bash
labctl() { minikube -p kubeai-lab kubectl -- "$@"; }

labctl apply -f - <<'YAML'
apiVersion: v1
kind: ConfigMap
metadata:
  name: kubeai-gpu-sharing
  namespace: kube-system
data:
  config.yaml: |
    version: v1
    sharing:
      timeSlicing:
        failRequestsGreaterThanOne: true
        resources:
          - name: nvidia.com/gpu
            replicas: 2
YAML

PLUGIN_CONTAINER=$(labctl -n kube-system get daemonset nvidia-device-plugin-daemonset \
  -o jsonpath='{.spec.template.spec.containers[0].name}')

labctl -n kube-system patch daemonset nvidia-device-plugin-daemonset \
  --type=strategic --patch "$(cat <<YAML
spec:
  template:
    spec:
      containers:
        - name: ${PLUGIN_CONTAINER}
          env:
            - name: CONFIG_FILE
              value: /etc/kubeai-gpu/config.yaml
          volumeMounts:
            - name: kubeai-gpu-sharing
              mountPath: /etc/kubeai-gpu
              readOnly: true
      volumes:
        - name: kubeai-gpu-sharing
          configMap:
            name: kubeai-gpu-sharing
YAML
)"

labctl -n kube-system rollout status daemonset/nvidia-device-plugin-daemonset --timeout=2m
labctl get node kubeai-lab -o jsonpath='{.status.allocatable.nvidia\.com/gpu}{"\n"}'
```

Wait for the allocatable count to show `2` before starting both vLLM Pods. Each Pod requests `nvidia.com/gpu: 1`. [NVIDIA configuration-file options](https://github.com/NVIDIA/k8s-device-plugin/blob/v0.20.0/README.md#as-a-configuration-file)

### 4. Deploy the stack and check readiness

For the first start on an empty model cache, set `spec.replicas: 1` temporarily in [replicas.yaml](replicas.yaml). Apply the manifests and wait for the first vLLM Pod to be ready. Then set `spec.replicas: 2` and repeat the block. This stages the model download and GPU startup. The Deployment name `kubeai-emulator` is historical. Its container and image identify the vLLM server.

```bash
labctl apply -k deploy/kubernetes
labctl -n kubeai rollout status deployment/kubeai-emulator --timeout=10m
labctl -n kubeai rollout status deployment/kubeai-router --timeout=2m
labctl -n kubeai get pods -o wide
labctl -n kubeai get endpointslices -l kubernetes.io/service-name=kubeai-backends
```

Once both vLLM Pods show `1/1 Running`, open the dashboards. Prometheus scrapes replica metrics through the headless `kubeai-metrics` Service and persists its database in a PVC. [Prometheus scrape config](prometheus.yml)

## Open the dashboards

**Terminal 1** forwards the cluster router. Leave this terminal open throughout a run.

```bash
minikube -p kubeai-lab kubectl -- -n kubeai \
  port-forward service/kubeai-router 18080:8080
```

Open the [cluster dashboard](http://127.0.0.1:18080/) and check that both vLLM Pods appear as healthy. Pod IPs can change on restart. From another terminal, verify the available model.

```bash
curl -fsS http://127.0.0.1:18080/v1/models
```

**Terminal 2** runs the benchmark dashboard on the GPU host. Create its config once from the supplied single-vLLM config.

```bash
python3 - <<'PY'
import json
from pathlib import Path

config_path = Path('results/k8s-vllm/router.json')
if not config_path.exists():
    config = json.loads(Path('config/vllm.json').read_text())
    config['replicas'][0].update(name='minikube-router', url='http://127.0.0.1:18080')
    config_path.parent.mkdir(parents=True, exist_ok=True)
    config_path.write_text(json.dumps(config, indent=2) + '\n')
PY

python3 -m kubeai router --config results/k8s-vllm/router.json \
  --results results/k8s-vllm --host 127.0.0.1 --port 18081 \
  --benchmark-target http://127.0.0.1:18080 --scale-minikube-profile kubeai-lab
```

Open the [benchmark dashboard](http://127.0.0.1:18081/). The replica fleet and benchmark form show the measured cluster backends when `--benchmark-target` is configured. Jobs send traffic directly to `18080` and record the selected vLLM Pod. If the cluster router requires a key, supply it through `KUBEAI_BENCHMARK_TARGET_API_KEY` on the benchmark host. [Dashboard job eligibility](../../kubeai/experiments.py)

### Manage replicas from the dashboard

Under **Replica fleet**, use **− Replica** or **+ Replica** to request one or two Pods. The host dashboard sends a `kubectl scale` request for `deployment/kubeai-emulator` in namespace `kubeai` on the selected Minikube profile. Keep the panel open to see the ready and requested counts. A benchmark can begin when the requested rollout is ready and the cluster router has discovered that count. Replica controls are locked while a benchmark runs. [Kubernetes `kubectl scale`](https://kubernetes.io/docs/reference/kubectl/generated/kubectl_scale/)

The buttons change the live Deployment count. The manifest controls model settings and the declared replica count used by a later `apply -k`. To target a renamed vLLM Deployment in the namespace, pass `--scale-deployment DEPLOYMENT_NAME` when starting the host dashboard.

## Run a hardware benchmark

1. Confirm the expected number of healthy backends on `18080`.
2. On `18081`, choose **Hardware**, `Qwen/Qwen3-0.6B`, and **Closed-loop workers**. The existing Minikube baseline used **4 workers, 30 seconds, seed 42 and 2 warm-up requests**.
3. Open **Provenance and local GPU samples**. Enter the model revision and image digest from the [image setup](#2-load-the-router-and-pinned-serving-image) and enable **Sample NVIDIA GPU utilization, VRAM and power on this router host**.
4. Click **Run benchmark**. Open **Recorded runs → Inspect** for throughput, latency and GPU energy. Artifacts are saved on the host under `results/k8s-vllm/dashboard-benchmarks/`.

Board-power and energy figures cover the whole physical GPU. Benchmarks with `--benchmark-target` include the port-forward in the latency path. Earlier host-dashboard runs used the extra local relay and recorded `minikube-router` as their endpoint. To inspect new per-Pod activity, open **Recorded runs → Inspect → Requests by replica**.

### Measure shared GPU capacity

The completed campaign used **Capacity sweep** with KubeAI fixed and three serving configurations on one GPU. It measured 120–200 offered requests/s and retained the on-time share, latency, failures, drops and board energy. [Recorded results and protocol](../../docs/PROGRESS.md#shared-gpu-capacity-results)

The capacity experiment asks when a second replica helps on the GPU already available. Use one cluster policy throughout. The example uses `kubeai`. The lab manifest uses `--gpu-memory-utilization "0.40"` per Pod. Select **− Replica** if two Pods are active, then wait for one ready and discovered Pod. The recorded `1 × 0.75` dashboard baseline used closed-loop traffic. This experiment starts at `1 × 0.40` and uses fixed arrival times.

In the benchmark dashboard, choose **Capacity sweep**. Enter ascending offered rates such as `5, 10, 15, 20`, seconds per rate, the number of repeats and your service targets. Declare `0.40` as the per-replica VRAM fraction for this configuration. A point meets its targets when every repeat achieves the required share of on-time completions and stays within the error limit. On-time completion requires both the first token and the full response before their deadlines, measured from the scheduled arrival. Failures, drops and late completions count against the on-time share. Open **Capacity and scale-out** to see the highest tested pass and the first tested miss. After the benchmark finishes, use **+ Replica**, wait for two ready Pods and repeat with the same settings.

```bash
minikube -p kubeai-lab kubectl -- -n kubeai scale deployment/kubeai-emulator --replicas=1
minikube -p kubeai-lab kubectl -- -n kubeai \
  rollout status deployment/kubeai-emulator --timeout=5m
curl -fsS http://127.0.0.1:18080/api/state | python3 -m json.tool
```

For a CLI replay or a burst experiment, use a saved trace so both configurations receive the same requests at the same scheduled times. This command creates a pilot trace. Use new filenames for other offered rates, `burst` traces or seeds. Replay every chosen file in every configuration.

```bash
CAPACITY_TRACE=results/k8s-vllm/workloads/steady-r20-seed42.jsonl
python3 -m kubeai trace --output "$CAPACITY_TRACE" \
  --requests 600 --rate 20 --scenario steady --seed 42

CAPACITY_VARIANT=1x040
python3 -m kubeai benchmark --url http://127.0.0.1:18080 \
  --trace "$CAPACITY_TRACE" --environment hardware --policy kubeai --gpu --warmup 2 \
  --model-revision c1899de289a04d12100db370d81485cdf75e47ca \
  --image-digest vllm/vllm-openai@sha256:c1c9f6fd5c109ba7f0546a59f5b2f15fb87f64c77782e90a27b648b42a8e67c3 \
  --output "results/k8s-vllm/capacity/$CAPACITY_VARIANT"
```

Set `spec.replicas: 2`, reapply, and confirm two healthy vLLM Pods. Replay the same trace with `CAPACITY_VARIANT=2x040`. Match the model, request path, client limits and per-replica warm-up. If `1 × 0.80` is stable, run a third configuration to compare one instance with two at the same nominal total VRAM budget. Return to one ready Pod before rolling out a different memory budget. `0.40` and `0.80` are vLLM VRAM settings. Both Pod setups measure power on the same physical board.

Set latency and reliability targets before the comparison. Repeat runs and inspect `requests.csv` and `summary.json`. Use scheduled TTFT and scheduled end-to-end latency to calculate requests completed within target per second. Report P95, errors, drops, token-limited outputs and energy per unit of work. Record the live vLLM flags and Pod count with each set of runs. [Acceptance criteria](../../docs/PROGRESS.md#next-steps-and-acceptance-criteria)

After the steady-configuration runs, use a separate rising-load replay to measure manual scale-out. Record the time when the second Pod is requested and when it becomes ready, then inspect delays and failures during that interval. Treat this run as a transition experiment with a changing Pod set.

### Compare policies inside the cluster

This is the next experiment after the replica configuration campaign. Keep two ready vLLM Pods at `0.40` each and use the same offered traffic for every policy. **Capacity sweep** is the workload mode that controls offered traffic. **Capacity** is the policy that ranks backends by in-flight work relative to their configured capacity. Closed-loop workers instead hold client concurrency fixed, with each worker sending again after it receives a response.

The repository declares two Pods and starts with `kubeai`. Set the top-level `policy` in [router.json](router.json) to `kubeai`, `round_robin` or `capacity` before each benchmark job. Apply the Kustomization and check the cluster API for the intended policy and two healthy replicas. ConfigMap projection may take time.

```bash
minikube -p kubeai-lab kubectl -- apply -k deploy/kubernetes
curl -fsS http://127.0.0.1:18080/api/state \
  | python3 -c 'import json, sys; s=json.load(sys.stdin); print(s["policy"], sum(r["healthy"] for r in s["replicas"]), "healthy replicas")'
```

On the host dashboard at `18081`, use the following settings for all jobs. With `--benchmark-target`, the policy shown in the form follows the active cluster policy.

| Setting | Value |
| --- | --- |
| Workload mode, environment, model | **Capacity sweep**, **Hardware**, `Qwen/Qwen3-0.6B` |
| Offered rates | `60,80,100,120` requests/s |
| Duration and repetitions | 30 seconds per rate, one repeat per job |
| Seed, warm-up, client limit | 42, two warm-up requests per model, 128 in-flight requests |
| Service targets | First token within 300 ms, full response within 1,000 ms, at least 95% on time and at most 1% failures and drops combined |
| GPU and provenance | GPU sampling enabled, declared VRAM `0.40`, model and image values from the [pinned setup](#2-load-the-router-and-pinned-serving-image) |

The first job is KubeAI and yields four runs. Rotate policy order across three rounds to give each policy one turn in each position. The full campaign yields 36 runs.

| Round | Policy order |
| --- | --- |
| 1 | KubeAI → Round Robin → Capacity |
| 2 | Round Robin → Capacity → KubeAI |
| 3 | Capacity → KubeAI → Round Robin |

Compare the three policy curves under **Capacity and scale-out** for the matching workload. Use goodput in on-time requests/s, end-to-end and first-token P95, errors and drops. Retain per-Pod request counts to help explain the results. For energy per on-time response, divide the summed board joules by the summed count of on-time requests for the same policy and offered rate.

Use the saved-trace mode or the CLI for the follow-up burst. Replay the same saved trace and preserve the selected Pod in the request CSV. The command below shows a replay with KubeAI. Set `--policy` to match the active cluster policy for each job.

```bash
CAPACITY_TRACE=results/k8s-vllm/workloads/steady-r20-seed42.jsonl
python3 -m kubeai benchmark --url http://127.0.0.1:18080 \
  --trace "$CAPACITY_TRACE" --environment hardware --policy kubeai --gpu --warmup 2 \
  --model-revision c1899de289a04d12100db370d81485cdf75e47ca \
  --image-digest vllm/vllm-openai@sha256:c1c9f6fd5c109ba7f0546a59f5b2f15fb87f64c77782e90a27b648b42a8e67c3 \
  --output results/k8s-vllm/routing
```

For controlled comparisons, record the actual cluster policy, Pod set, vLLM flags and workload each time. Keep the same request path across runs. The dashboard checks target snapshots before, during and after each run and excludes sweeps with detected routing or fleet changes from grouped results. The CLI artifacts remain available for analysis. [Measurement rules](../../README.md#measurement-rules-and-limits)

## Stop and restart

Wait for a benchmark to finish, then press **Ctrl+C** in the host benchmark-router and port-forward terminals. Stop this profile with the following command. The cluster data and volumes stay on disk, and the benchmark artifacts stay under `results/k8s-vllm/`. [Minikube stop](https://minikube.sigs.k8s.io/docs/commands/stop/)

```bash
minikube stop -p kubeai-lab
```

After a shutdown, start the same profile and check its GPU slots and Pods.

```bash
minikube start -p kubeai-lab
minikube -p kubeai-lab kubectl -- get node kubeai-lab \
  -o jsonpath='{.status.allocatable.nvidia\.com/gpu}{"\n"}'
minikube -p kubeai-lab kubectl -- -n kubeai get pods -o wide
```

For the two-replica lab, the expected result is `2` allocatable slots and two ready vLLM Pods. If the count has returned to `1`, restore [GPU sharing](#3-configure-two-shared-gpu-slots) and reapply the manifests. If the profile was deleted or recreated, use [first setup](#first-setup) to build and deploy the lab again.

When the Pods are ready, reopen the port-forward in **terminal 1**.

```bash
minikube -p kubeai-lab kubectl -- -n kubeai \
  port-forward service/kubeai-router 18080:8080
```

From the project root in **terminal 2**, reopen the benchmark dashboard with the existing config and results.

```bash
python3 -m kubeai router --config results/k8s-vllm/router.json \
  --results results/k8s-vllm --host 127.0.0.1 --port 18081 \
  --benchmark-target http://127.0.0.1:18080 --scale-minikube-profile kubeai-lab
```

## Troubleshooting

| Symptom | Check |
| --- | --- |
| `failed to download openapi` or `no route to host` | Verify `minikube status -p kubeai-lab` and use `-p kubeai-lab` on the Kubernetes commands. |
| `ErrImageNeverPull` | Load the local vLLM tag into `kubeai-lab` and confirm it appears in `minikube -p kubeai-lab image ls`. |
| Second Pod is `Pending` | Run `labctl -n kubeai describe pod POD_NAME` and check for `Insufficient nvidia.com/gpu`. Verify two allocatable slots. |
| vLLM is in `CrashLoopBackOff` | Run `labctl -n kubeai logs POD_NAME -c vllm --previous --tail=100`. Check the model cache mount, available GPU memory and the first startup error. |
| `18081` shows a single endpoint | Check the live Pod entries on `18080` and verify `/api/state` on that port. |

The placement CLI can separately generate a Pod from a fresh node/GPU inventory. That workflow recommends a location and leaves deployment to the operator. [Placement examples](../../README.md#placement-and-kubernetes)

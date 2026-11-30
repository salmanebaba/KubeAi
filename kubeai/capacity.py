"""Service targets and verified replica snapshots for capacity experiments."""

import math
import statistics

def fleet(state):
    if not state or state.get("control_error") or not state.get("configuration"):
        raise ValueError("The benchmark target has no verified routing configuration")
    replicas = [{key: replica[key] for key in ("name", "url", "models", "capacity", "healthy")}
                for replica in state.get("replicas", [])]
    if not replicas or any(not replica["healthy"] or not replica["models"] for replica in replicas):
        raise ValueError("All benchmark replicas must be healthy and serve a verified model")
    return {"configuration": state["configuration"], "replicas": sorted(replicas, key=lambda replica: replica["name"])}


def _mean(values):
    if all(type(value) in (int, float) and math.isfinite(value) for value in values):
        return statistics.mean(values)
    return None


def sweeps(runs):
    """Aggregate repeat observations at each offered rate in comparable protocols."""
    groups = {}
    for run in runs:
        context = run["context"]
        point = context.get("capacity")
        if not point:
            continue
        group = groups.setdefault(point["id"], {"id": point["id"], "protocol": point["protocol"],
                                                "exploratory": point["exploratory"], "series": {}})
        series = group["series"].setdefault((run["policy"], context["endpoint_count"], point["vram_budget"]), {})
        series.setdefault(point["rate"], []).append(run)

    for group in groups.values():
        series = []
        for (policy, replicas, budget), rates in group["series"].items():
            points = []
            for rate, observations in sorted(rates.items()):
                services = [run["service"] for run in observations]
                estimates = [run["context"]["gpu"]["energy"] for run in observations]
                complete = len(observations) >= max(run["context"]["capacity"]["repeats"] for run in observations)
                point = {key: _mean([service.get(key) for service in services]) for key in
                         ("goodput_rps", "latency_p95_seconds", "ttft_p95_seconds", "on_time_percent", "error_percent")}
                point.update(rate=rate, repeats=len(observations),
                             meets_targets=all(service["meets_targets"] for service in services) if complete else None,
                             queue=_mean([run.get("largest_sampled_signals", {}).get("waiting") for run in observations]),
                             joules_per_request=_mean([estimate.get("joules_per_completed_request") for estimate in estimates]),
                             run_ids=[run["run_id"] for run in observations])
                points.append(point)
            series.append({"policy": policy, "replicas": replicas, "vram_budget": budget, "points": points,
                           "highest_passing": max((point["rate"] for point in points if point["meets_targets"] is True), default=None),
                           "first_miss": min((point["rate"] for point in points if point["meets_targets"] is False), default=None)})
        group["series"] = sorted(series, key=lambda item: (item["replicas"], item["policy"], item["vram_budget"] or 0))
    return list(groups.values())

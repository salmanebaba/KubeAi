"""Manual replica changes for the local Minikube vLLM Deployment."""

import json
import re
import subprocess

from .endpoints import Conflict


class Unavailable(RuntimeError):
    pass


class MinikubeScaler:
    minimum = 1
    maximum = 2

    def __init__(self, profile, deployment="kubeai-emulator"):
        if any(not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", name) for name in (profile, deployment)):
            raise ValueError("Use valid Minikube profile and Deployment names")
        self.profile = profile
        self.deployment = deployment
        self.namespace = "kubeai"

    def _kubectl(self, *args):
        command = ["minikube", "-p", self.profile, "kubectl", "--", f"--context={self.profile}",
                   f"--namespace={self.namespace}", "--request-timeout=4s", *args]
        try:
            return subprocess.run(command, check=True, capture_output=True, text=True, timeout=8).stdout
        except FileNotFoundError as error:
            raise Unavailable("Install Minikube on the dashboard host to manage replicas.") from error
        except subprocess.TimeoutExpired as error:
            raise Unavailable("Kubernetes did not confirm the request in time. Refresh the replica state.") from error
        except subprocess.CalledProcessError as error:
            details = (error.stderr or "").lower()
            if any(message in details for message in ("precondition", "expected replicas", "object has been modified", "actual replicas")):
                raise Conflict("The Deployment changed. Refresh the replica state and try again.") from error
            raise Unavailable(f"Kubernetes could not complete the {args[0]} request for {self.namespace}/{self.deployment}.") from error
        except OSError as error:
            raise Unavailable("Could not run Minikube on the dashboard host.") from error

    def status(self):
        document = self._kubectl("get", f"deployment/{self.deployment}", "-o", "json")
        try:
            deployment = json.loads(document)
            meta = deployment["metadata"]
            desired = deployment["spec"].get("replicas", 1)
            state = deployment.get("status", {})
            ready = state.get("readyReplicas", 0)
            available = state.get("availableReplicas", 0)
            settled = (state.get("observedGeneration", 0) >= meta["generation"]
                       and state.get("replicas", 0) == state.get("updatedReplicas", 0) == ready == available == desired)
            return {"profile": self.profile, "namespace": self.namespace, "deployment": self.deployment,
                    "uid": meta["uid"], "version": meta["resourceVersion"], "desired": desired, "ready": ready,
                    "settled": settled, "minimum": self.minimum, "maximum": self.maximum}
        except (ValueError, TypeError, KeyError, AttributeError) as error:
            raise Unavailable("The Kubernetes Deployment status could not be read.") from error

    def change(self, requested, current, uid):
        if (type(requested) is not int or type(current) is not int or not isinstance(uid, str)
                or not self.minimum <= requested <= self.maximum or abs(requested - current) != 1):
            raise ValueError("Choose one step between one and two replicas")
        state = self.status()
        if current != state["desired"] or uid != state["uid"]:
            raise Conflict("The Deployment changed. Refresh the replica state and try again.")
        self._kubectl("scale", f"deployment/{self.deployment}", f"--replicas={requested}",
                      f"--current-replicas={current}", f"--resource-version={state['version']}")
        return {"requested": requested}

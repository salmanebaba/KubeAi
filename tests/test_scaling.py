"""Replica management uses a fixed Kubernetes target and optimistic concurrency."""

import json
import subprocess
import unittest
from unittest.mock import patch

from kubeai import endpoints, scaling


class MinikubeScalerTests(unittest.TestCase):
    def setUp(self):
        self.scaler = scaling.MinikubeScaler("kubeai-lab")
        self.document = {"metadata": {"uid": "deployment-uid", "generation": 3, "resourceVersion": "12"},
                         "spec": {"replicas": 1}, "status": {"observedGeneration": 3, "replicas": 1,
                         "updatedReplicas": 1, "readyReplicas": 1, "availableReplicas": 1}}

    def test_command_is_scoped_and_requires_unchanged_state(self):
        result = subprocess.CompletedProcess([], 0, stdout=json.dumps(self.document))
        with patch("kubeai.scaling.subprocess.run", return_value=result) as run:
            self.assertEqual(self.scaler.change(2, 1, "deployment-uid"), {"requested": 2})
        command = run.call_args.args[0]
        self.assertEqual(command, ["minikube", "-p", "kubeai-lab", "kubectl", "--", "--context=kubeai-lab",
                                   "--namespace=kubeai", "--request-timeout=4s", "scale", "deployment/kubeai-emulator",
                                   "--replicas=2", "--current-replicas=1", "--resource-version=12"])

    def test_stale_and_out_of_range_requests_cannot_scale(self):
        result = subprocess.CompletedProcess([], 0, stdout=json.dumps(self.document))
        with patch("kubeai.scaling.subprocess.run", return_value=result) as run:
            with self.assertRaises(ValueError):
                self.scaler.change(3, 2, "deployment-uid")
            with self.assertRaises(ValueError):
                self.scaler.change(True, 2, "deployment-uid")
            run.assert_not_called()
            with self.assertRaises(endpoints.Conflict):
                self.scaler.change(2, 1, "replaced-deployment")
            self.assertEqual(run.call_count, 1)

    def test_ready_requires_the_current_generation_and_no_old_pods(self):
        with patch.object(self.scaler, "_kubectl", side_effect=lambda *args: json.dumps(self.document)):
            self.assertTrue(self.scaler.status()["settled"])
            self.document["metadata"]["generation"] = 4
            self.assertFalse(self.scaler.status()["settled"])
            self.document["status"].update(observedGeneration=4, replicas=2)
            self.assertFalse(self.scaler.status()["settled"])
